package fan.summer.fengyu.fleet;

import fan.summer.fengyu.plugin.kiosk.PluginKioskService;
import fan.summer.fengyu.plugin.market.ManifestI18n;
import fan.summer.fengyu.plugin.market.PluginManifest;
import fan.summer.fengyu.plugin.market.PluginPackageService;
import fan.summer.fengyu.plugin.runtime.PluginProcessManager;
import fan.summer.fengyu.plugin.runtime.PluginRuntimeStatus;
import fan.summer.fengyu.runtime.RuntimePaths;
import org.springframework.core.env.Environment;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Builds the {@code status} block of a check-in (fleet-protocol.md §2.2) on demand, under a
 * 5 s overall budget. Every block has its own collector; a failing collector yields
 * {@code null} for its block and never fails the check-in.
 *
 * <p>{@code plugins[]} comes from the plugin registry (manifests + worker runtime states);
 * {@code kiosk} is reported ONLY when {@code fan.summer.webkiosk} is installed and enabled
 * AND the kiosk broker answers with a live/known kiosk (the existing
 * {@link PluginKioskService} path the plugin itself uses — no new broker surface). The
 * backend health value is the round-trip latency of the loopback {@code /api/health}
 * probe, which the {@code TokenAuthFilter} whitelists.
 */
final class FleetStatusCollector {

    /** The plugin whose kiosk activation is reported (fleet-protocol.md §1). */
    static final String KIOSK_PLUGIN_ID = "fan.summer.webkiosk";

    /** Overall collection budget. */
    private static final Duration BUDGET = Duration.ofSeconds(5);

    /** Daemon helper pool so a slow kiosk broker call cannot block the collector thread. */
    private static final java.util.concurrent.ExecutorService KIOSK_EXECUTOR =
            java.util.concurrent.Executors.newCachedThreadPool(r -> {
                Thread thread = new Thread(r, "fleet-kiosk-status");
                thread.setDaemon(true);
                return thread;
            });

    private final PluginPackageService packages;
    private final PluginProcessManager processes;
    private final PluginKioskService kiosk;
    private final Environment environment;
    private final FleetErrorRecorder errors;
    private final Instant bootTime;
    private final Instant now;

    FleetStatusCollector(PluginPackageService packages, PluginProcessManager processes,
            PluginKioskService kiosk, Environment environment, FleetErrorRecorder errors,
            Instant bootTime, Instant now) {
        this.packages = packages;
        this.processes = processes;
        this.kiosk = kiosk;
        this.environment = environment;
        this.errors = errors;
        this.bootTime = bootTime;
        this.now = now;
    }

    /** The whole {@code status} object; individual sub-blocks may be {@code null}. */
    Map<String, Object> collect(Map<String, String> settingsStates, Map<String, String> settingsValues) {
        Map<String, Object> status = new LinkedHashMap<>();
        long deadline = System.nanoTime() + BUDGET.toNanos();
        status.put("app", collectApp(deadline));
        status.put("plugins", collectPlugins(deadline));
        status.put("kiosk", collectKiosk(deadline));
        status.put("settings", settingsStates);
        status.put("settingsValues", settingsValues);
        return status;
    }

    // ── app ─────────────────────────────────────────────────────────────────────

    private Map<String, Object> collectApp(long deadlineNanos) {
        try {
            HealthProbe probe = probeHealth(deadlineNanos);
            Map<String, Object> app = new LinkedHashMap<>();
            app.put("state", probe.ok() ? "running" : "degraded");
            app.put("backendHealth", probe.ok() ? "ok" : (probe.error() ? "error" : "unknown"));
            app.put("backendHealthMs", probe.ok() ? probe.latencyMs() : null);
            app.put("uptimeSeconds", uptimeSeconds());
            Runtime rt = Runtime.getRuntime();
            app.put("memoryUsedMb", mb(rt.totalMemory() - rt.freeMemory()));
            app.put("memoryLimitMb", mb(rt.maxMemory()));
            DiskUsage disk = diskUsage(RuntimePaths.root());
            app.put("diskUsedMb", disk == null ? null : disk.usedMb());
            app.put("diskTotalMb", disk == null ? null : disk.totalMb());
            app.put("dbSizeMb", mb(databaseBytes()));
            app.put("errors24h", errors == null ? 0L : errors.errors24h(now));
            return app;
        } catch (RuntimeException failure) {
            return null;
        }
    }

    private HealthProbe probeHealth(long deadlineNanos) {
        String port = environment == null ? null : environment.getProperty("local.server.port");
        if (port == null || port.isBlank()) {
            return HealthProbe.unknown();
        }
        long start = System.nanoTime();
        try {
            HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
            HttpRequest request = HttpRequest.newBuilder(
                    URI.create("http://127.0.0.1:" + port + "/api/health"))
                    .timeout(Duration.ofMillis(Math.max(100, Math.min(4000,
                            (deadlineNanos - System.nanoTime()) / 1_000_000))))
                    .GET().build();
            HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
            long latencyMs = (System.nanoTime() - start) / 1_000_000;
            return response.statusCode() == 200
                    ? HealthProbe.ok(latencyMs) : HealthProbe.failed();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return HealthProbe.failed();
        } catch (IOException | RuntimeException e) {
            return HealthProbe.failed();
        }
    }

    private long uptimeSeconds() {
        if (bootTime == null) {
            return 0;
        }
        return Math.max(0, Duration.between(bootTime, now).getSeconds());
    }

    private record DiskUsage(long usedMb, long totalMb) {}

    private DiskUsage diskUsage(Path root) {
        try {
            var store = Files.getFileStore(root);
            long total = store.getTotalSpace();
            long usable = store.getUsableSpace();
            if (total <= 0) {
                return null;
            }
            return new DiskUsage(mb(total - usable), mb(total));
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    /** Sizes of the embedded database file(s) ({@code <root>/database/fengyu*}). */
    private long databaseBytes() {
        try (var files = Files.list(RuntimePaths.root().resolve("database"))) {
            return files
                    .filter(p -> p.getFileName().toString().startsWith("fengyu"))
                    .filter(Files::isRegularFile)
                    .mapToLong(this::safeSize)
                    .sum();
        } catch (IOException | RuntimeException e) {
            return 0;
        }
    }

    private long safeSize(Path file) {
        try {
            return Files.size(file);
        } catch (IOException e) {
            return 0;
        }
    }

    private static long mb(long bytes) {
        return bytes / (1024 * 1024);
    }

    // ── plugins ─────────────────────────────────────────────────────────────────

    private List<Map<String, Object>> collectPlugins(long deadlineNanos) {
        try {
            List<Map<String, Object>> out = new ArrayList<>();
            for (PluginManifest manifest : packages.installed()) {
                if (System.nanoTime() > deadlineNanos) {
                    break; // budget exhausted: report what we have
                }
                Map<String, Object> plugin = new LinkedHashMap<>();
                plugin.put("id", manifest.id());
                plugin.put("name", ManifestI18n.name(manifest));
                plugin.put("version", manifest.version());
                boolean enabled = packages.isEnabled(manifest.id());
                plugin.put("enabled", enabled);
                String lastError = null;
                String state;
                if (!enabled) {
                    state = "disabled";
                } else {
                    PluginRuntimeStatus runtime = processes.status(manifest.id());
                    if (runtime != null && (runtime.state() == PluginRuntimeStatus.State.FAILED
                            || runtime.state() == PluginRuntimeStatus.State.DEGRADED
                            || runtime.state() == PluginRuntimeStatus.State.BACKOFF)) {
                        state = "error";
                        lastError = runtime.message();
                    } else {
                        state = "ok";
                    }
                }
                plugin.put("state", state);
                plugin.put("lastError", lastError);
                out.add(plugin);
            }
            return out;
        } catch (RuntimeException failure) {
            return null;
        }
    }

    // ── kiosk ───────────────────────────────────────────────────────────────────

    /**
     * The {@code kiosk} block, or {@code null} when the webkiosk plugin is absent/disabled
     * or the broker reports no live kiosk ({@code state} {@code stopped}/{@code unknown}).
     * The broker call runs on a helper thread with the remaining budget as its ceiling —
     * a wedged desktop bridge must never stretch a check-in past 5 s (the broker's own
     * timeout is 60 s, far too long here).
     */
    private Map<String, Object> collectKiosk(long deadlineNanos) {
        try {
            PluginManifest manifest = packages.find(KIOSK_PLUGIN_ID).orElse(null);
            if (manifest == null || !packages.isEnabled(KIOSK_PLUGIN_ID)) {
                return null;
            }
            long remainingNanos = deadlineNanos - System.nanoTime();
            if (remainingNanos <= 0) {
                return null;
            }
            java.util.concurrent.CompletableFuture<Map<String, Object>> pending =
                    java.util.concurrent.CompletableFuture.supplyAsync(
                            () -> kiosk.invoke(KIOSK_PLUGIN_ID, "kiosk_status", Map.of()),
                            KIOSK_EXECUTOR);
            Map<String, Object> envelope = pending.get(remainingNanos,
                    java.util.concurrent.TimeUnit.NANOSECONDS);
            if (envelope == null || !Boolean.TRUE.equals(envelope.get("success"))) {
                return null;
            }
            Object state = envelope.get("state");
            if (state == null || "stopped".equals(state) || "unknown".equals(state)) {
                return null;
            }
            Map<String, Object> kioskStatus = new LinkedHashMap<>();
            kioskStatus.put("state", string(state));
            kioskStatus.put("url", string(envelope.get("url")));
            kioskStatus.put("title", string(envelope.get("title")));
            kioskStatus.put("loggedIn", string(envelope.get("loggedIn")));
            kioskStatus.put("heapUsedMb", envelope.get("heapUsedMb"));
            kioskStatus.put("heapLimitMb", envelope.get("heapLimitMb"));
            kioskStatus.put("nodes", envelope.get("nodes"));
            kioskStatus.put("nodeLimit", envelope.get("nodeLimit"));
            kioskStatus.put("reloadCount", envelope.get("reloadCount"));
            kioskStatus.put("lastReloadReason", string(envelope.get("lastReloadReason")));
            kioskStatus.put("zoomFactor", envelope.get("zoomFactor"));
            kioskStatus.put("uptimeSeconds", envelope.get("uptimeSeconds"));
            kioskStatus.put("lastError", string(envelope.get("lastError")));
            return kioskStatus;
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            return null;
        } catch (java.util.concurrent.ExecutionException
                | java.util.concurrent.TimeoutException | RuntimeException failure) {
            return null;
        }
    }

    private static String string(Object value) {
        if (value == null) {
            return null;
        }
        String text = String.valueOf(value);
        return text.isEmpty() ? null : text;
    }

    // ── terminal block (§2.2 {@code terminal}) ──────────────────────────────────

    /**
     * The {@code terminal} identity block: static attributes, computed once per call.
     * {@code name} is {@code null} unless the OPERATOR configured {@code fengyu.fleet.name} —
     * the console owns naming, and a literal empty string would overwrite its assignment on
     * every check-in. Same for {@code tags}: the terminal has no tag concept, so it sends
     * {@code null} (server keeps the console-assigned value).
     */
    Map<String, Object> terminal(FleetConfig config) {
        Map<String, Object> terminal = new LinkedHashMap<>();
        String name = config.name();
        terminal.put("name", name == null || name.isBlank() ? null : name);
        terminal.put("group", null);
        terminal.put("tags", null);
        terminal.put("os", (System.getProperty("os.name", "")
                + " " + System.getProperty("os.version", "")).trim());
        terminal.put("arch", normalizeArch(System.getProperty("os.arch", "")));
        terminal.put("installType", installType());
        terminal.put("appVersion", appVersion());
        return terminal;
    }

    private static String normalizeArch(String arch) {
        return switch (arch.toLowerCase(Locale.ROOT)) {
            case "amd64" -> "x86_64";
            case "aarch64" -> "arm64";
            default -> arch.toLowerCase(Locale.ROOT);
        };
    }

    /**
     * {@code user-dir} for deployments that own their installation tree (portable
     * {@code java -jar} runs via {@code fengyu.update.portable} — the same property
     * {@code UpdateCheckService} uses to decide self-update ownership — and desktop
     * portable extracts), {@code system} for shell-managed installs. The full detection
     * (desktop markers, deb, AppImage) lives in {@link FleetRuntimeInfo#installType()}.
     */
    static String installType() {
        return FleetRuntimeInfo.detectInstallType();
    }

    /** The running build's version ({@code Implementation-Version}); "Dev" in classpath runs. */
    static String appVersion() {
        String version = FleetStatusCollector.class.getPackage() != null
                ? FleetStatusCollector.class.getPackage().getImplementationVersion() : null;
        return version == null || version.isBlank() ? "Dev" : version;
    }

    private record HealthProbe(boolean ok, boolean error, Long latencyMs) {
        static HealthProbe ok(long latencyMs) {
            return new HealthProbe(true, false, latencyMs);
        }

        static HealthProbe failed() {
            return new HealthProbe(false, true, null);
        }

        static HealthProbe unknown() {
            return new HealthProbe(false, false, null);
        }
    }
}
