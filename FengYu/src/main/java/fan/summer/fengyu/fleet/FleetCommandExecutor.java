package fan.summer.fengyu.fleet;

import fan.summer.fengyu.log.LoggingLevelService;
import fan.summer.fengyu.plugin.kiosk.PluginKioskService;
import fan.summer.fengyu.plugin.market.PluginLifecycleOrchestrator;
import fan.summer.fengyu.plugin.market.PluginManifest;
import fan.summer.fengyu.plugin.market.PluginPackageService;
import fan.summer.fengyu.runtime.RuntimePaths;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.lang.management.ManagementFactory;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Executes one cloud command (fleet-protocol.md §2.3) and produces the ack body. Hard
 * rules:
 *
 * <ul>
 *   <li>unknown {@code type} → {@code ok:false, error:"unsupported"};</li>
 *   <li>every parameter is validated BEFORE anything executes (absolute http(s) URLs,
 *       enum members, zoom 0.25..5, log level ∈ DEBUG/INFO/WARN/ERROR);</li>
 *   <li>{@code plugin.install} always goes through the trusted path
 *       ({@link PluginPackageService#installStaged}) with an Ed25519 publisher signature —
 *       an unsigned or untrusted-key package fails with {@code error:"no-trusted-publisher"}
 *       and is never installed unverified;</li>
 *   <li>{@code app.restart} / {@code update.apply} need the desktop shell; without a
 *       {@link FleetShellBridge} they are stubbed acks (see the interface Javadoc);</li>
 *   <li>{@code kiosk.retryEnter} has no host-side broker op (auto-enter steps live in the
 *       plugin worker) and acks {@code error:"unsupported"} until the plugin-worker
 *       command channel exists;</li>
 *   <li>command parameter values are never logged — only failure types.</li>
 * </ul>
 */
final class FleetCommandExecutor {

    record Outcome(boolean ok, Object result, String error) {
        static Outcome success(Object result) {
            return new Outcome(true, result == null ? Map.of() : result, null);
        }

        static Outcome failure(String error) {
            return new Outcome(false, Map.of(), error);
        }
    }

    /** Plugin package download ceiling, mirroring the store's per-package cap. */
    static final long MAX_PACKAGE_BYTES = 100L * 1024 * 1024;

    private static final Logger log = LoggerFactory.getLogger(FleetCommandExecutor.class);
    private static final Set<String> LOG_LEVELS = Set.of("DEBUG", "INFO", "WARN", "ERROR");
    private static final double MIN_ZOOM = 0.25;
    private static final double MAX_ZOOM = 5.0;
    /** Server-side package-id charset (fleet.go terminalIDURLShape), same band. */
    private static final java.util.regex.Pattern PACKAGE_ID_PATTERN =
            java.util.regex.Pattern.compile("[A-Za-z0-9._:-]{1,128}");

    private final PluginPackageService packages;
    private final PluginLifecycleOrchestrator lifecycle;
    private final PluginKioskService kiosk;
    private final LoggingLevelService logging;
    private final FleetDefaults defaults;
    private final FleetStateStore state;
    private final FleetClient client;
    private final FleetRedactor redactor;
    private final FleetErrorRecorder errors;
    private final FleetShellBridge shell;
    private final Path tempDirectory;

    FleetCommandExecutor(PluginPackageService packages,
            PluginLifecycleOrchestrator lifecycle, PluginKioskService kiosk,
            LoggingLevelService logging, FleetDefaults defaults, FleetStateStore state,
            FleetClient client, FleetRedactor redactor, FleetErrorRecorder errors,
            FleetShellBridge shell, Path tempDirectory) {
        this.packages = packages;
        this.lifecycle = lifecycle;
        this.kiosk = kiosk;
        this.logging = logging;
        this.defaults = defaults;
        this.state = state;
        this.client = client;
        this.redactor = redactor;
        this.errors = errors;
        this.shell = shell;
        this.tempDirectory = tempDirectory != null ? tempDirectory
                : RuntimePaths.root().resolve("fleet").resolve("packages");
    }

    /** Dispatches one command; NEVER throws (a throwing executor would wedge the loop). */
    Outcome execute(String type, Map<String, Object> params) {
        Map<String, Object> clean = params == null ? Map.of() : params;
        try {
            return switch (type == null ? "" : type) {
                case "session.ack" -> Outcome.success(Map.of());
                case "app.restart" -> restartApp();
                case "app.collectDiagnostics" -> Outcome.success(diagnosticsBundle());
                case "logging.setLevel" -> setLogLevel(clean);
                case "settings.apply" -> applySetting(clean);
                case "plugin.setEnabled" -> setPluginEnabled(clean);
                case "plugin.install" -> installPlugin(clean);
                case "kiosk.open" -> kioskInvoke("kiosk_open", clean);
                case "kiosk.close" -> kioskInvoke("kiosk_close", clean);
                case "kiosk.reload" -> kioskInvoke("kiosk_reload", clean);
                case "kiosk.navigate" -> kioskInvoke("kiosk_navigate", clean);
                case "kiosk.setZoom" -> kioskSetZoom(clean);
                case "kiosk.retryEnter" -> Outcome.failure("unsupported");
                case "update.apply" -> applyUpdate(clean);
                default -> Outcome.failure("unsupported");
            };
        } catch (RuntimeException failure) {
            log.warn("Fleet command {} failed ({})", type, failure.getClass().getSimpleName());
            return Outcome.failure("failed");
        }
    }

    // ── shell-dependent commands (stubbed without FleetShellBridge) ────────────

    private Outcome restartApp() {
        if (shell != null) {
            String error = shell.restartApp();
            return error == null ? Outcome.success(Map.of()) : Outcome.failure(error);
        }
        return Outcome.failure("unsupported-by-shell");
    }

    private Outcome applyUpdate(Map<String, Object> params) {
        if (!"app".equals(params.get("target")) || !isVersion(string(params.get("version")))) {
            return Outcome.failure("invalid-params");
        }
        if (shell != null) {
            String error = shell.applyUpdate(params);
            return error == null ? Outcome.success(Map.of()) : Outcome.failure(error);
        }
        // No shell channel yet: system installs need the shell anyway (manual), portable
        // installs could self-update but that path stays a coordinator task too.
        return Outcome.failure("system".equals(FleetStatusCollector.installType())
                ? "manual-required" : "unsupported-by-shell");
    }

    // ── diagnostics ─────────────────────────────────────────────────────────────

    private Object diagnosticsBundle() {
        Map<String, Object> bundle = new LinkedHashMap<>();
        bundle.put("appVersion", FleetStatusCollector.appVersion());
        bundle.put("os", System.getProperty("os.name", ""));
        bundle.put("arch", System.getProperty("os.arch", ""));
        bundle.put("installType", FleetStatusCollector.installType());
        bundle.put("uptimeSeconds", ManagementFactory.getRuntimeMXBean().getUptime() / 1000);
        Runtime rt = Runtime.getRuntime();
        bundle.put("memoryUsedMb", (rt.totalMemory() - rt.freeMemory()) / (1024 * 1024));
        bundle.put("memoryLimitMb", rt.maxMemory() / (1024 * 1024));
        bundle.put("jvmFlags", safeJvmFlags());
        List<Map<String, Object>> plugins = new ArrayList<>();
        for (PluginManifest manifest : packages.installed()) {
            Map<String, Object> entry = new LinkedHashMap<>();
            entry.put("id", manifest.id());
            entry.put("version", manifest.version());
            entry.put("enabled", packages.isEnabled(manifest.id()));
            plugins.add(entry);
        }
        bundle.put("plugins", plugins);
        bundle.put("recentErrors", errors == null ? List.of() : errors.recentErrorLines());
        return bundle;
    }

    /** JVM flags with secret-bearing values redacted and secret-named flags dropped. */
    private List<String> safeJvmFlags() {
        List<String> safe = new ArrayList<>();
        for (String flag : ManagementFactory.getRuntimeMXBean().getInputArguments()) {
            String lowered = flag.toLowerCase(Locale.ROOT);
            if (lowered.contains("token") || lowered.contains("secret")
                    || lowered.contains("password") || lowered.contains("apikey")
                    || lowered.contains("api_key") || lowered.contains("license-build")) {
                continue;
            }
            safe.add(redactor.redact(flag));
        }
        return safe;
    }

    // ── logging / settings ──────────────────────────────────────────────────────

    private Outcome setLogLevel(Map<String, Object> params) {
        String level = string(params.get("level"));
        if (level == null || !LOG_LEVELS.contains(level.toUpperCase(Locale.ROOT))) {
            return Outcome.failure("invalid-params");
        }
        String applied = logging.setLevel(level);
        return Outcome.success(Map.of("level", applied));
    }

    private Outcome applySetting(Map<String, Object> params) {
        String scope = string(params.get("scope"));
        String key = string(params.get("key"));
        Object value = params.get("value");
        if (scope == null || key == null || value == null
                || !(value instanceof String || value instanceof Number || value instanceof Boolean)) {
            return Outcome.failure("invalid-params");
        }
        String error;
        if ("platform".equals(scope)) {
            boolean locked = state.locks().contains("platform." + key);
            // FleetDefaults' settings seam applies logLevel live AND persists (see FleetAgent).
            error = defaults.applyOne(locked, key, String.valueOf(value));
        } else if ("plugins".equals(scope)) {
            String pluginId = string(params.get("pluginId"));
            if (pluginId == null) {
                return Outcome.failure("invalid-params");
            }
            defaults.mergePluginDefault(pluginId, key, String.valueOf(value),
                    state.defaultsRevision());
            error = null;
        } else {
            return Outcome.failure("invalid-params");
        }
        return error == null ? Outcome.success(Map.of()) : Outcome.failure(error);
    }

    // ── plugins ─────────────────────────────────────────────────────────────────

    private Outcome setPluginEnabled(Map<String, Object> params) {
        String pluginId = string(params.get("pluginId"));
        Object enabled = params.get("enabled");
        if (pluginId == null || !(enabled instanceof Boolean enabledValue)) {
            return Outcome.failure("invalid-params");
        }
        if (packages.find(pluginId).isEmpty()) {
            return Outcome.failure("not-installed");
        }
        try {
            packages.setEnabled(pluginId, enabledValue);
            return Outcome.success(Map.of("pluginId", pluginId, "enabled", enabledValue));
        } catch (IOException e) {
            return Outcome.failure("failed");
        }
    }

    private Outcome installPlugin(Map<String, Object> params) {
        String packageId = string(params.get("packageId"));
        String sha256 = string(params.get("sha256"));
        String signature = string(params.get("signature"));
        String keyId = string(params.get("keyId"));
        // The packageId becomes a URL path segment and part of a local file name:
        // constrain it to the server's id charset (no slashes, no dot-dot segments).
        if (packageId == null || !PACKAGE_ID_PATTERN.matcher(packageId).matches()) {
            return Outcome.failure("invalid-params");
        }
        if (!isSha256(sha256)) {
            return Outcome.failure("invalid-params");
        }
        // Cloud installs are ALWAYS signed: an unsigned or untrusted-key package never runs.
        if ((signature == null || signature.isBlank()) || (keyId == null || keyId.isBlank())) {
            return Outcome.failure("no-trusted-publisher");
        }
        Path staging = tempDirectory.resolve("fleet-pkg-" + packageId + ".fyp");
        try {
            Files.createDirectories(staging.getParent());
            String declaredOrActual = client.downloadPackage(packageId, staging, MAX_PACKAGE_BYTES);
            try {
                if (!declaredOrActual.equalsIgnoreCase(sha256)) {
                    return Outcome.failure("sha-mismatch");
                }
                PluginManifest manifest = packages.readArchiveManifest(staging);
                PluginManifest installed;
                if (lifecycle != null && lifecycle.isInstalled(manifest.id())) {
                    installed = lifecycle.installWithUpdateGate(manifest.id(),
                            () -> packages.installStaged(staging, sha256, signature, keyId, false));
                } else {
                    installed = packages.installStaged(staging, sha256, signature, keyId, false);
                }
                log.info("Fleet command plugin.install succeeded for {} ({})", installed.id(),
                        installed.version());
                return Outcome.success(Map.of("pluginId", installed.id(),
                        "version", String.valueOf(installed.version())));
            } finally {
                Files.deleteIfExists(staging);
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Outcome.failure("interrupted");
        } catch (IOException e) {
            // download failures, digest mismatches from the store path, install IO errors
            return Outcome.failure("failed");
        } catch (IllegalArgumentException e) {
            // Unknown/revoked publisher key, bad signature, unauthorized namespace,
            // revoked package — every trust refusal lands here.
            return Outcome.failure("no-trusted-publisher");
        }
    }

    // ── kiosk ───────────────────────────────────────────────────────────────────

    private Outcome kioskInvoke(String brokerMethod, Map<String, Object> params) {
        if (brokerMethod.endsWith("open") || brokerMethod.endsWith("navigate")) {
            if (!isHttpUrl(string(params.get("url")))) {
                return Outcome.failure("invalid-params");
            }
        }
        return kioskEnvelope(brokerMethod, params);
    }

    private Outcome kioskSetZoom(Map<String, Object> params) {
        Object factor = params.get("factor");
        double value = -1;
        if (factor instanceof Number number) {
            value = number.doubleValue();
        } else if (factor instanceof String text) {
            try {
                value = Double.parseDouble(text.trim());
            } catch (NumberFormatException ignored) {
                value = -1;
            }
        }
        if (value < MIN_ZOOM || value > MAX_ZOOM) {
            return Outcome.failure("invalid-params");
        }
        Map<String, Object> clean = new LinkedHashMap<>(params);
        clean.put("factor", value);
        return kioskEnvelope("kiosk_set_zoom", clean);
    }

    /** Routes to the broker and maps its envelope to an ack outcome. */
    private Outcome kioskEnvelope(String brokerMethod, Map<String, Object> params) {
        if (packages.find(FleetStatusCollector.KIOSK_PLUGIN_ID).isEmpty()) {
            return Outcome.failure("unsupported");
        }
        Map<String, Object> envelope = kiosk.invoke(FleetStatusCollector.KIOSK_PLUGIN_ID,
                brokerMethod, params);
        if (envelope == null) {
            return Outcome.failure("failed");
        }
        if (Boolean.TRUE.equals(envelope.get("success"))) {
            Map<String, Object> result = new LinkedHashMap<>();
            if (envelope.get("summary") != null) {
                result.put("summary", String.valueOf(envelope.get("summary")));
            }
            return Outcome.success(result);
        }
        Object code = envelope.get("code");
        return Outcome.failure(code == null ? "failed" : String.valueOf(code));
    }

    // ── validation helpers ──────────────────────────────────────────────────────

    private static String string(Object value) {
        if (!(value instanceof String text) || text.isBlank()) {
            return null;
        }
        return text.trim();
    }

    private static boolean isSha256(String value) {
        return value != null && value.matches("(?i)[0-9a-f]{64}");
    }

    /** Loose semver-ish check — enough to reject prose in the {@code version} param. */
    private static boolean isVersion(String value) {
        return value != null && value.matches("[0-9]+\\.[0-9]+(\\.[0-9]+)?([-.].{1,32})?");
    }

    private static boolean isHttpUrl(String value) {
        if (value == null) {
            return false;
        }
        try {
            URI uri = URI.create(value);
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            return uri.isAbsolute() && (scheme.equals("http") || scheme.equals("https"))
                    && uri.getHost() != null;
        } catch (RuntimeException e) {
            return false;
        }
    }
}
