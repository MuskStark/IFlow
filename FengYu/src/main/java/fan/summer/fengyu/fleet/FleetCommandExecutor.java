package fan.summer.fengyu.fleet;

import fan.summer.fengyu.log.LoggingLevelService;
import fan.summer.fengyu.plugin.kiosk.PluginKioskService;
import fan.summer.fengyu.plugin.market.PluginLifecycleOrchestrator;
import fan.summer.fengyu.plugin.market.PluginManifest;
import fan.summer.fengyu.plugin.market.PluginPackageService;
import fan.summer.fengyu.plugin.market.PluginTrustStore;
import fan.summer.fengyu.plugin.market.SemanticVersion;
import fan.summer.fengyu.runtime.RuntimePaths;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.lang.management.ManagementFactory;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Executes one cloud command (fleet-protocol.md §2.3/§5.4) and produces the ack body. Hard
 * rules:
 *
 * <ul>
 *   <li>unknown {@code type} → {@code ok:false, error:"unsupported"};</li>
 *   <li>every parameter is validated BEFORE anything executes — and before any network
 *       call (package-id charset, hex sha256, semver versions, platform/arch vocabulary,
 *       log level ∈ DEBUG/INFO/WARN/ERROR, zoom 0.25..5);</li>
 *   <li>{@code plugin.install} (§5.4 params: {@code packageId, sha256, signature, keyId,
 *       pluginId, version}) always goes through the trusted path
 *       ({@link PluginPackageService#installStaged}) with an Ed25519 publisher signature —
 *       an unsigned or untrusted-key package fails with {@code error:"no-trusted-publisher"}
 *       and is never installed unverified; the push must be strictly newer than the
 *       installed plugin version ({@code error:"not-newer"}, §5.3 — the host's bundled
 *       seeder would otherwise revert a same-version cloud install on the next start);</li>
 *   <li>{@code update.apply} (§5.4: app update) checks eligibility first (an update already
 *       in progress → {@code shell-busy}; system installs → {@code manual-required};
 *       platform/arch mismatch → {@code not-eligible}; not strictly newer than the running
 *       app version → {@code not-newer}; no desktop shell → {@code unsupported-by-shell}),
 *       then streams the archive to
 *       {@code <runtimeRoot>/fleet/downloads/<packageId>.pkg} under a 2 GiB size cap and a
 *       wall-clock budget, verifies sha256 + the {@code app}-namespace publisher signature
 *       through {@link PluginTrustStore}, renames the verified archive to its §5.2
 *       distribution name (the shell's apply pipeline only accepts that basename), and only
 *       then hands the local file to the shell bridge; a failed verification never leaves
 *       the file behind;</li>
 *   <li>{@code app.restart} needs the desktop shell; without a {@link FleetShellBridge}
 *       bean it acks {@code error:"unsupported-by-shell"};</li>
 *   <li>{@code kiosk.retryEnter} has no host-side broker op (auto-enter steps live in the
 *       plugin worker) and acks {@code error:"unsupported"} until the plugin-worker
 *       command channel exists;</li>
 *   <li>command parameter values are never logged — only ids, versions, hashes and failure
 *       types; signature bytes and file contents are never logged.</li>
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
    /** App update archive ceiling (§5.4): portable zips stream straight to disk, 2 GiB. */
    static final long MAX_APP_PACKAGE_BYTES = 2L * 1024 * 1024 * 1024;

    private static final Logger log = LoggerFactory.getLogger(FleetCommandExecutor.class);
    private static final Set<String> LOG_LEVELS = Set.of("DEBUG", "INFO", "WARN", "ERROR");
    private static final Set<String> APP_PLATFORMS = Set.of("windows", "linux");
    private static final Set<String> APP_ARCHES = Set.of("x64", "arm64");
    private static final double MIN_ZOOM = 0.25;
    private static final double MAX_ZOOM = 5.0;
    /** Server-side package-id charset (fleet.go terminalIDURLShape), same band. */
    private static final java.util.regex.Pattern PACKAGE_ID_PATTERN =
            java.util.regex.Pattern.compile("[A-Za-z0-9._:-]{1,128}");
    /** Download wall-clock budgets (the HTTP timeouts only cover connect + headers). */
    private static final Duration PLUGIN_DOWNLOAD_BUDGET = Duration.ofMinutes(10);
    private static final Duration APP_DOWNLOAD_BUDGET = Duration.ofMinutes(30);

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
    private final PluginTrustStore trustStore;
    private final Path tempDirectory;
    private final Path downloadDirectory;
    private final FleetRuntimeInfo runtime;

    FleetCommandExecutor(PluginPackageService packages,
            PluginLifecycleOrchestrator lifecycle, PluginKioskService kiosk,
            LoggingLevelService logging, FleetDefaults defaults, FleetStateStore state,
            FleetClient client, FleetRedactor redactor, FleetErrorRecorder errors,
            FleetShellBridge shell, PluginTrustStore trustStore,
            Path tempDirectory, Path downloadDirectory, FleetRuntimeInfo runtime) {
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
        this.trustStore = trustStore;
        this.tempDirectory = tempDirectory != null ? tempDirectory
                : RuntimePaths.root().resolve("fleet").resolve("packages");
        this.downloadDirectory = downloadDirectory != null ? downloadDirectory
                : RuntimePaths.root().resolve("fleet").resolve("downloads");
        this.runtime = runtime != null ? runtime : FleetRuntimeInfo.detect();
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
            // The message is a static code-level reason (validation/trust text), never
            // command parameter data — including it turns an opaque class name into an
            // actionable ops log without leaking signature or package bytes.
            log.warn("Fleet command {} failed ({}: {})", type,
                    failure.getClass().getSimpleName(), failure.getMessage());
            return Outcome.failure("failed");
        }
    }

    // ── shell-dependent commands (§5.4/§5.5) ────────────────────────────────────

    private Outcome restartApp() {
        if (shell == null) {
            return Outcome.failure("unsupported-by-shell");
        }
        String error = shell.restart();
        return error == null
                ? Outcome.success(Map.of("state", "restarting"))
                : Outcome.failure(error);
    }

    /**
     * §5.4 app update. Order matters: structural validation, crash-loop guard
     * ({@code shell-busy}), install-shape eligibility ({@code manual-required}), shell
     * presence, platform/arch ({@code not-eligible}), version monotonicity
     * ({@code not-newer}) — all BEFORE any network traffic. Only then the bounded
     * streaming download, the sha256 + trust verification, and the shell hand-off.
     */
    private Outcome applyUpdate(Map<String, Object> params) {
        String packageId = string(params.get("packageId"));
        String sha256 = string(params.get("sha256"));
        String signature = string(params.get("signature"));
        String keyId = string(params.get("keyId"));
        String version = string(params.get("version"));
        String platform = string(params.get("platform"));
        String arch = string(params.get("arch"));
        // The packageId becomes a URL path segment and part of a local file name:
        // constrain it to the server's id charset (no slashes, no dot-dot segments).
        if (packageId == null || !PACKAGE_ID_PATTERN.matcher(packageId).matches()
                || !isSha256(sha256) || signature == null || keyId == null
                || !SemanticVersion.isValid(version)
                || platform == null || !APP_PLATFORMS.contains(platform)
                || arch == null || !APP_ARCHES.contains(arch)) {
            return Outcome.failure("invalid-params");
        }
        if (state.updateInProgress() != null) {
            // An update is armed and awaiting the restart: re-applying (or a second,
            // different archive) could wedge the shell into a crash-loop.
            return Outcome.failure("shell-busy");
        }
        if (FleetRuntimeInfo.SYSTEM.equals(runtime.installType())) {
            // §5.4: system installs (deb/NSIS/AppImage) must be updated by hand.
            return Outcome.failure("manual-required");
        }
        if (!platform.equals(runtime.platform()) || !arch.equals(runtime.arch())) {
            return Outcome.failure("not-eligible");
        }
        int comparison;
        try {
            comparison = SemanticVersion.compare(version, runtime.appVersion());
        } catch (IllegalArgumentException unparseable) {
            // A dev build ("Dev") has no comparable version: monotonicity is unprovable,
            // so a fleet app update is refused (fail closed).
            log.info("Fleet update.apply refused: the running app version is not comparable");
            return Outcome.failure("not-eligible");
        }
        if (comparison <= 0) {
            return Outcome.failure("not-newer");
        }
        if (shell == null) {
            // Eligibility passed; only the desktop-shell channel is missing. Plain
            // `java -jar` deployments run without a shell bean entirely.
            return Outcome.failure("unsupported-by-shell");
        }
        try {
            Files.createDirectories(downloadDirectory);
        } catch (IOException e) {
            return Outcome.failure("download-failed");
        }
        // §5.4: stream to <runtimeRoot>/fleet/downloads/<packageId>.pkg; FleetClient
        // stages through <packageId>.pkg.part and renames atomically on completion.
        Path target = downloadDirectory.resolve(packageId + ".pkg");
        String declaredOrActual;
        try {
            declaredOrActual = client.downloadPackage(packageId, target,
                    MAX_APP_PACKAGE_BYTES, APP_DOWNLOAD_BUDGET);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Outcome.failure("interrupted");
        } catch (IOException e) {
            deleteQuietly(target);
            return Outcome.failure("download-failed");
        }
        boolean accepted = false;
        boolean shellMayOwnArchive = false;
        Path handoff = null;
        try {
            if (!declaredOrActual.equalsIgnoreCase(sha256)) {
                return Outcome.failure("sha256-mismatch");
            }
            if (!verifyAppSignature(target, declaredOrActual, signature, keyId)) {
                return Outcome.failure("signature-invalid");
            }
            // §5.2: the shell's apply pipeline only accepts the canonical distribution
            // name for the version (shell-ops refuses any other basename), so the
            // verified archive is handed over under its §5.2 name instead of the
            // <packageId>.pkg staging name. Same downloads directory, so the shell's
            // containment gate still passes.
            handoff = downloadDirectory.resolve(appArchiveName(version, platform, arch));
            try {
                Files.move(target, handoff,
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                        java.nio.file.StandardCopyOption.ATOMIC_MOVE);
            } catch (java.nio.file.AtomicMoveNotSupportedException e) {
                Files.move(target, handoff, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            }
            String error = shell.applyUpdate(handoff.toAbsolutePath(), sha256, version);
            if (error != null) {
                log.info("Fleet update.apply refused by the shell ({})", error);
                // shell-busy covers a bridge timeout AFTER the request was sent: the shell
                // may be mid-apply and could go on to update itself. Deleting the archive
                // under it could break the armed job — leave the file, report non-committal.
                shellMayOwnArchive = "shell-busy".equals(error);
                return Outcome.failure(error);
            }
            // Persist BEFORE acking: a crash right after the ack must not re-apply.
            state.setUpdateInProgress(packageId, version, System.currentTimeMillis());
            accepted = true;
            log.info("Fleet update.apply armed by the shell (target version {})", version);
            return Outcome.success(Map.of("state", "applying", "targetVersion", version));
        } catch (IOException e) {
            return Outcome.failure("download-failed");
        } finally {
            if (!accepted && !shellMayOwnArchive) {
                // The shell owns the file only after acceptance; every other refusal path
                // must not leave verified-or-not archive bytes behind.
                deleteQuietly(target);
                if (handoff != null) {
                    deleteQuietly(handoff);
                }
            }
        }
    }

    /**
     * The §5.2 distribution name of a portable app archive: {@code iFlow-<version>-win-
     * <arch>-portable.zip} (Windows) or {@code iFlow-UOS-<version>-linux-<arch>-
     * portable.zip} (Linux/UOS).
     */
    static String appArchiveName(String version, String platform, String arch) {
        return "windows".equals(platform)
                ? "iFlow-" + version + "-win-" + arch + "-portable.zip"
                : "iFlow-UOS-" + version + "-linux-" + arch + "-portable.zip";
    }

    /** Verifies the Ed25519 publisher signature over the archive bytes for the app namespace. */
    private boolean verifyAppSignature(Path archive, String digestHex, String signature,
            String keyId) {
        if (trustStore == null) {
            log.warn("Fleet update.apply refused: no publisher trust store is configured");
            return false;
        }
        try {
            // Namespace "app" (§5.1): only a key whose namespaces include the special
            // "app" entry may sign application update packages.
            return trustStore.verifyBytes(archive, digestHex, "app", signature, keyId).trusted();
        } catch (IllegalArgumentException refusal) {
            log.info("Fleet update.apply refused by publisher verification");
            return false;
        }
    }

    private static void deleteQuietly(Path file) {
        try {
            Files.deleteIfExists(file);
        } catch (IOException ignored) {
            // Best-effort cleanup of a refused archive.
        }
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

    /**
     * §5.4 cloud plugin install: {@code packageId, sha256, signature, keyId, pluginId,
     * version} — all required. The monotonicity gate (§5.3) runs before any network call;
     * after the download the archive manifest must match the {@code pluginId}/{@code
     * version} params exactly (the params drive the version gate, so a mismatched package
     * must never install).
     */
    private Outcome installPlugin(Map<String, Object> params) {
        String packageId = string(params.get("packageId"));
        String sha256 = string(params.get("sha256"));
        String signature = string(params.get("signature"));
        String keyId = string(params.get("keyId"));
        String pluginId = string(params.get("pluginId"));
        String version = string(params.get("version"));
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
        if (pluginId == null || !pluginId.matches("[a-z0-9]+(?:[.-][a-z0-9]+)+")
                || !SemanticVersion.isValid(version)) {
            return Outcome.failure("invalid-params");
        }
        // §5.3: strictly newer than the installed plugin version — checked BEFORE any
        // network call. A same-version push would be reverted by the host's bundled-plugin
        // seeder on the next start, so it is refused outright.
        Optional<PluginManifest> installed = packages.find(pluginId);
        if (installed.isPresent()
                && SemanticVersion.compare(version, installed.get().version()) <= 0) {
            return Outcome.failure("not-newer");
        }
        Path staging = tempDirectory.resolve("fleet-pkg-" + packageId + ".fyp");
        try {
            Files.createDirectories(staging.getParent());
            String declaredOrActual = client.downloadPackage(packageId, staging,
                    MAX_PACKAGE_BYTES, PLUGIN_DOWNLOAD_BUDGET);
            try {
                if (!declaredOrActual.equalsIgnoreCase(sha256)) {
                    return Outcome.failure("sha256-mismatch");
                }
                PluginManifest manifest = packages.readArchiveManifest(staging);
                if (!pluginId.equals(manifest.id()) || !version.equals(manifest.version())) {
                    return Outcome.failure("invalid-params");
                }
                PluginManifest updated;
                if (lifecycle != null && lifecycle.isInstalled(manifest.id())) {
                    updated = lifecycle.installWithUpdateGate(manifest.id(),
                            () -> packages.installStaged(staging, sha256, signature, keyId, false));
                } else {
                    updated = packages.installStaged(staging, sha256, signature, keyId, false);
                }
                log.info("Fleet command plugin.install succeeded for {} ({})", updated.id(),
                        updated.version());
                return Outcome.success(Map.of("installedVersion", String.valueOf(updated.version())));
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
        return kioskEnvelope(brokerMethod,
                "kiosk_open".equals(brokerMethod) ? shellRequiredOpenParams(params) : params);
    }

    /**
     * The shell's {@code kiosk_open} validation REQUIRES {@code autoRelaunch} (boolean) AND
     * a full {@code limits} object — the plugin's own open always sends both; a fleet start
     * without them would be refused by the shell before any window exists. Caller-supplied
     * values win; the defaults mirror {@code KioskSettings.defaults()} of the webkiosk
     * plugin. Package-private for tests.
     */
    static Map<String, Object> shellRequiredOpenParams(Map<String, Object> params) {
        Map<String, Object> forwarded = new LinkedHashMap<>(params);
        forwarded.putIfAbsent("autoRelaunch", Boolean.TRUE);
        forwarded.putIfAbsent("limits", Map.of(
                "heapLimitMb", 1536,
                "nodeLimit", 600_000,
                "maxSessionMinutes", 360,
                "checkIntervalSeconds", 15,
                "minReloadIntervalSeconds", 60));
        return forwarded;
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
