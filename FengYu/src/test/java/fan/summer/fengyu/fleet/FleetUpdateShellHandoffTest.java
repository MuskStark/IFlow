package fan.summer.fengyu.fleet;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.core.type.TypeReference;
import com.sun.net.httpserver.HttpServer;
import fan.summer.fengyu.ai.tools.BrowserBridgeClient;
import fan.summer.fengyu.plugin.kiosk.PluginKioskService;
import fan.summer.fengyu.plugin.market.PluginPackageService;
import fan.summer.fengyu.plugin.market.PluginTrustStore;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.Signature;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedDeque;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * §5.4/§5.5 terminal→shell handoff, exercised with the REAL {@link FleetCommandExecutor}
 * (Windows-portable runtime, so the macOS host cannot gate it) against a loopback FAKE
 * Electron bridge that replicates {@code desktop/electron/src/browser/shell-ops.ts} EXACTLY
 * as implemented: the {@code POST /invoke} + {@code X-Browser-Token} contract, the
 * {@code {success, summary}} envelope, the install-type gate ("unsupported install type"),
 * the busy latch summaries ("shell busy: an update job is armed or in progress; …"), the
 * {@code <runtimeRoot>/fleet/downloads/} containment gate, the expected archive names,
 * the not-newer refusal, and the sha256 re-verification. No Electron, no window.
 */
class FleetUpdateShellHandoffTest {

    @TempDir
    Path temp;

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String BRIDGE_TOKEN = "bridge-token";
    private static final String RUNNING_VERSION = "4.0.8";

    private HttpServer packageServer;
    private FakeShellBridge fakeBridge;
    private HttpServer bridgeServer;
    private FleetClient client;
    private FleetCommandExecutor executor;
    private FleetStateStore state;
    private PluginTrustStore trustStore;
    private PrivateKey publisherPrivate;

    private final AtomicReference<byte[]> packageBytes = new AtomicReference<>(new byte[0]);

    /** Invocations the fake bridge saw: {method, params}. */
    private final ConcurrentLinkedDeque<RecordedInvocation> invocations =
            new ConcurrentLinkedDeque<>();

    record RecordedInvocation(String method, Map<String, Object> params) {}

    @BeforeEach
    void setUp() throws Exception {
        // Runtime root mirrors production layout: downloads live at <root>/fleet/downloads
        // and the publisher trust overlay at <root>/trusted-plugin-publishers.json.
        Path runtimeRoot = temp.resolve("runtime");
        Path downloads = runtimeRoot.resolve("fleet").resolve("downloads");
        Files.createDirectories(downloads);

        KeyPair pair = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        publisherPrivate = pair.getPrivate();
        trustStore = new PluginTrustStore(runtimeRoot);
        writeOverlayKey(runtimeRoot, "test-publisher-2026", pair, List.of("app"));

        // Fake fleet package store serving /v1/packages/{id} (§2.6, no MAC auth here —
        // the executor's client signs, the fake ignores headers).
        packageServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        packageServer.createContext("/v1/packages/", exchange -> {
            byte[] body = packageBytes.get();
            exchange.getResponseHeaders().add("X-Package-Sha256", FleetMac.sha256Hex(body));
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        packageServer.start();

        // The fake Electron shell bridge: a faithful port of shell-ops.ts.
        fakeBridge = new FakeShellBridge(runtimeRoot, RUNNING_VERSION, true);
        bridgeServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        bridgeServer.createContext("/invoke", exchange -> {
            Map<String, String> headers = new HashMap<>();
            exchange.getRequestHeaders().forEach((name, values) ->
                    headers.put(name.toLowerCase(Locale.ROOT), String.join(",", values)));
            String token = headers.getOrDefault("x-browser-token", "");
            JsonNode body = JSON.readTree(new String(
                    exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            String method = body.path("method").asText("");
            Map<String, Object> params = JSON.convertValue(body.path("params"),
                    new TypeReference<Map<String, Object>>() {});
            invocations.add(new RecordedInvocation(method, params));
            Map<String, Object> envelope;
            try {
                envelope = token.equals(BRIDGE_TOKEN)
                        ? fakeBridge.dispatch(method, params)
                        : FakeShellBridge.envelope(false, "invalid browser token");
            } catch (IOException failed) {
                envelope = FakeShellBridge.envelope(false, String.valueOf(failed.getMessage()));
            }
            byte[] reply = JSON.writeValueAsBytes(envelope);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, reply.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(reply);
            }
        });
        bridgeServer.start();

        FleetConfig config = FleetConfig.of("", null, "device-1", "mc-1",
                "http://127.0.0.1:" + packageServer.getAddress().getPort(), "aabb", "",
                3600, 10, null);
        client = new FleetClient(config, () -> System.currentTimeMillis());
        state = new FleetStateStore(temp.resolve("state"));
        Path plugins = temp.resolve("plugins");
        PluginPackageService packages = new PluginPackageService(plugins.toString(), null, null, trustStore);

        // Windows portable x64 terminal on app 4.0.8 (§5.4 eligibility inputs).
        FleetRuntimeInfo runtime = new FleetRuntimeInfo(
                FleetRuntimeInfo.USER_DIR, RUNNING_VERSION, "windows", "x64");
        BrowserFleetShellBridge shell = new BrowserFleetShellBridge(
                new BrowserBridgeClient(bridgeServer.getAddress().getPort(), BRIDGE_TOKEN));
        executor = new FleetCommandExecutor(packages, null, new PluginKioskService(packages),
                null, null, state, client, FleetRedactor.fromEnvironment(Map.of()), null,
                shell, trustStore, runtimeRoot.resolve("fleet/packages"), downloads, runtime);
    }

    @AfterEach
    void tearDown() {
        packageServer.stop(0);
        bridgeServer.stop(0);
    }

    // ── the fake shell (port of shell-ops.ts) ───────────────────────────────────

    /**
     * Mimics {@code desktop/electron/src/browser/shell-ops.ts}: same param validation
     * order, same summary strings, same envelope shape, same latch semantics. Only the
     * destructive continuation (extract / pre-copy / quit) is replaced by recording the
     * armed job — this test asserts the ACK contract, not the replace pipeline.
     */
    static final class FakeShellBridge {
        private final Path runtimeRoot;
        private final String runningVersion;
        private volatile boolean portable;
        private final AtomicBoolean busy = new AtomicBoolean(false);
        final AtomicReference<String> armedApply = new AtomicReference<>(null);
        final AtomicReference<String> armedRestart = new AtomicReference<>(null);

        /** Simulates a MANUAL update holding the shell's busy latch. */
        void busyHold() {
            busy.set(true);
        }

        /** Flips the modeled desktop shape (portable vs deb/NSIS/AppImage). */
        void portableOverride(boolean value) {
            this.portable = value;
        }

        FakeShellBridge(Path runtimeRoot, String runningVersion, boolean portable) {
            this.runtimeRoot = runtimeRoot.toAbsolutePath().normalize();
            this.runningVersion = runningVersion;
            this.portable = portable;
        }

        static Map<String, Object> envelope(boolean success, String summary) {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("success", success);
            out.put("summary", summary);
            return out;
        }

        Map<String, Object> dispatch(String method, Map<String, Object> params) throws IOException {
            if ("app_restart".equals(method)) return appRestart(params);
            if ("app_update_apply".equals(method)) return appUpdateApply(params);
            return envelope(false, "unknown shell op: " + method);
        }

        // handleAppRestart: reason required, busy latch, same summary strings.
        private Map<String, Object> appRestart(Map<String, Object> params) {
            Object reason = params.get("reason");
            if (!(reason instanceof String text) || text.trim().isEmpty()) {
                return envelope(false, "invalid params: reason (string) is required");
            }
            if (!busy.compareAndSet(false, true)) {
                return envelope(false,
                        "shell busy: an update job is armed or in progress; restart refused");
            }
            armedRestart.set(text.trim());
            return envelope(true,
                    "restart armed (reason: " + text.trim()
                            + "); the shell quits and relaunches the same executable");
        }

        // handleAppUpdateApply: install-type gate → param shapes → busy latch →
        // containment → archive name → not-newer → sha256 → arm.
        private Map<String, Object> appUpdateApply(Map<String, Object> params) throws IOException {
            if (!portable) {
                return envelope(false, "unsupported install type");
            }
            Object filePath = params.get("filePath");
            Object sha256 = params.get("sha256");
            Object version = params.get("version");
            if (!(filePath instanceof String fp) || fp.isEmpty()) {
                return envelope(false, "invalid params: filePath (string) is required");
            }
            if (!(sha256 instanceof String hash) || !hash.matches("(?i)^[0-9a-f]{64}$")) {
                return envelope(false, "invalid params: sha256 must be a 64-character hex digest");
            }
            if (!(version instanceof String ver) || !ver.matches("(?i)^v?\\d+\\.\\d+\\.\\d+"
                    + "(?:-(?:alpha|beta|rc)\\.\\d+)?$")) {
                return envelope(false,
                        "invalid params: version must be MAJOR.MINOR.PATCH(-alpha|-beta|-rc.N)");
            }
            if (!"portable-zip".equals(params.get("kind"))) {
                return envelope(false, "invalid params: kind must be \"portable-zip\"");
            }
            if (!busy.compareAndSet(false, true)) {
                return envelope(false,
                        "shell busy: an update job is armed or in progress; apply refused");
            }
            try {
                // resolveContainedDownload: absolute, inside <runtimeRoot>/fleet/downloads,
                // existing regular file (realpath containment).
                Path downloads = runtimeRoot.resolve("fleet").resolve("downloads");
                Path target = Path.of(fp).toAbsolutePath().normalize();
                if (java.util.Arrays.asList(fp.split("[\\\\/]")).contains("..")) {
                    return envelope(false, "invalid params: filePath must not contain \"..\" segments");
                }
                if (!target.startsWith(downloads)) {
                    return envelope(false,
                            "invalid params: filePath must be inside <runtimeRoot>/fleet/downloads/");
                }
                if (!Files.isRegularFile(target)) {
                    return envelope(false, "refused: filePath does not exist");
                }
                String clean = stripV(((String) version).trim());
                String archiveName = target.getFileName().toString();
                if (!expectedArchiveNames(clean).contains(archiveName)) {
                    return envelope(false, "refused: archive file name \"" + archiveName
                            + "\" does not match the expected portable package name for version "
                            + clean);
                }
                if (compareVersions(clean, runningVersion) <= 0) {
                    return envelope(false, "refused: version " + clean
                            + " is not newer than the running " + runningVersion
                            + "; downgrades are never applied");
                }
                String actual = FleetMac.sha256Hex(Files.readAllBytes(target));
                if (!actual.equalsIgnoreCase((String) sha256)) {
                    return envelope(false, "sha256 mismatch: archive digest " + actual
                            + " does not match the declared " + ((String) sha256).toLowerCase(Locale.ROOT));
                }
                armedApply.set(clean);
                Map<String, Object> ok = envelope(true, "portable update to " + clean
                        + " armed; the shell quits and the replace script relaunches the new version");
                ok.put("version", clean);
                return ok;
            } finally {
                // shell-ops keeps the latch until the quit completes; the fake releases it so
                // one server instance can serve several scenarios.
                busy.set(false);
            }
        }

        // expectedArchiveNames(version, windowsPortable=true) from shell-ops.ts.
        static List<String> expectedArchiveNames(String version) {
            return List.of("iFlow-" + version + "-win32-x64-portable.zip",
                    "iFlow-" + version + "-win-x64-portable.zip");
        }

        static String stripV(String v) {
            return v.startsWith("v") || v.startsWith("V") ? v.substring(1) : v;
        }

        /** MAJOR.MINOR.PATCH numeric compare, enough for the fake's not-newer gate. */
        static int compareVersions(String a, String b) {
            String[] as = a.split("\\.");
            String[] bs = b.split("\\.");
            for (int i = 0; i < Math.max(as.length, bs.length); i++) {
                int av = i < as.length ? Integer.parseInt(as[i].replaceAll("[^0-9].*$", "")) : 0;
                int bv = i < bs.length ? Integer.parseInt(bs[i].replaceAll("[^0-9].*$", "")) : 0;
                if (av != bv) return Integer.compare(av, bv);
            }
            return 0;
        }
    }

    // ── helpers ─────────────────────────────────────────────────────────────────

    /** Writes the operator overlay trust document into the runtime root (§5.1). */
    private static void writeOverlayKey(Path runtimeRoot, String keyId, KeyPair pair,
            List<String> namespaces) throws IOException {
        Map<String, Object> record = new LinkedHashMap<>();
        record.put("id", keyId);
        record.put("publicKey", "-----BEGIN PUBLIC KEY-----\n"
                + Base64.getEncoder().encodeToString(pair.getPublic().getEncoded())
                + "\n-----END PUBLIC KEY-----\n");
        record.put("namespaces", namespaces);
        Map<String, Object> document = new LinkedHashMap<>();
        document.put("keys", List.of(record));
        document.put("revokedKeys", List.of());
        document.put("revokedPackages", List.of());
        Files.writeString(runtimeRoot.resolve("trusted-plugin-publishers.json"),
                JSON.writeValueAsString(document), StandardCharsets.UTF_8);
    }

    /** {@code base64(Ed25519(privateKey, exact bytes))} — the {@code fengyu sign} format. */
    private String sign(byte[] bytes) throws Exception {
        Signature signer = Signature.getInstance("Ed25519");
        signer.initSign(publisherPrivate);
        signer.update(bytes);
        return Base64.getEncoder().encodeToString(signer.sign());
    }

    /** A fake portable app archive under the §5.2 Windows name. */
    private byte[] windowsPortableZip(String version) throws IOException {
        java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(bytes)) {
            zip.putNextEntry(new ZipEntry("iFlow.exe"));
            zip.write(("fake iflow " + version).getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
        }
        return bytes.toByteArray();
    }

    /** Stages the archive at the fake package store and returns its sha256 hex. */
    private String serveArchive(byte[] bytes) {
        packageBytes.set(bytes);
        return FleetMac.sha256Hex(bytes);
    }

    private Map<String, Object> updateParams(String packageId, String sha, String signature,
            String version) {
        Map<String, Object> params = new LinkedHashMap<>();
        params.put("packageId", packageId);
        params.put("sha256", sha);
        params.put("signature", signature);
        params.put("keyId", "test-publisher-2026");
        params.put("version", version);
        params.put("platform", "windows");
        params.put("arch", "x64");
        return params;
    }

    // ── §5.4 update.apply → §5.5 app_update_apply ───────────────────────────────

    @Test
    void appUpdateHandsTheVerifiedArchiveToTheShellAndArmsApplying() throws Exception {
        byte[] zip = windowsPortableZip("9.9.9");
        String sha = serveArchive(zip);
        String signature = sign(zip);

        FleetCommandExecutor.Outcome outcome = executor.execute("update.apply",
                updateParams("pkg_win999", sha, signature, "9.9.9"));

        assertTrue(outcome.ok(), "expected acceptance, got error: " + outcome.error());
        @SuppressWarnings("unchecked")
        Map<String, Object> result = (Map<String, Object>) outcome.result();
        assertEquals("applying", result.get("state"));
        assertEquals("9.9.9", result.get("targetVersion"));

        // The shell saw exactly one app_update_apply with the §5.5 params, and the
        // handed file carries the §5.2 distribution name (not the <packageId>.pkg
        // staging name) — the name the shell's apply pipeline accepts.
        RecordedInvocation invocation = invocations.poll();
        assertNotNull(invocation);
        assertEquals("app_update_apply", invocation.method());
        Path handed = Path.of((String) invocation.params().get("filePath"));
        assertTrue(handed.toAbsolutePath().normalize().toString()
                        .endsWith("fleet/downloads/iFlow-9.9.9-win-x64-portable.zip"),
                "filePath must be the §5.2-named archive in the downloads dir: " + handed);
        assertEquals(sha, invocation.params().get("sha256"));
        assertEquals("9.9.9", invocation.params().get("version"));
        assertEquals("portable-zip", invocation.params().get("kind"));
        assertEquals("9.9.9", fakeBridge.armedApply.get());

        // The verified archive stays (the shell owns it now) and the update-in-progress
        // flag suppresses further check-ins until the restart (§5.4).
        Path kept = temp.resolve("runtime").resolve("fleet").resolve("downloads")
                .resolve("iFlow-9.9.9-win-x64-portable.zip");
        assertTrue(Files.isRegularFile(kept));
        assertNotNull(state.updateInProgress());
        assertEquals("9.9.9", state.updateInProgress().targetVersion());
    }

    @Test
    void shellBusyLatchAcksShellBusy() throws Exception {
        byte[] zip = windowsPortableZip("9.9.9");
        String sha = serveArchive(zip);
        String signature = sign(zip);
        // A MANUAL update holds the shell latch (invisible to the backend's own flag).
        fakeBridge.busyHold();

        FleetCommandExecutor.Outcome outcome = executor.execute("update.apply",
                updateParams("pkg_busy", sha, signature, "9.9.9"));

        assertEquals("shell-busy", outcome.error());
        assertNull(fakeBridge.armedApply.get());
        assertNull(state.updateInProgress(), "a refused apply must not arm the backend flag");
    }

    @Test
    void unsupportedInstallTypeShellAcksManualRequired() throws Exception {
        // Re-point the executor at a NON-portable fake shell (deb/NSIS/AppImage posture).
        fakeBridge.portableOverride(false);
        byte[] zip = windowsPortableZip("9.9.9");
        String sha = serveArchive(zip);
        String signature = sign(zip);

        FleetCommandExecutor.Outcome outcome = executor.execute("update.apply",
                updateParams("pkg_sys", sha, signature, "9.9.9"));

        assertEquals("manual-required", outcome.error());
        assertNull(fakeBridge.armedApply.get());
    }

    // ── §5.4 app.restart → §5.5 app_restart ─────────────────────────────────────

    @Test
    void appRestartAsksTheShellToRelaunchWithTheFleetReason() {
        FleetCommandExecutor.Outcome outcome = executor.execute("app.restart", Map.of());

        assertTrue(outcome.ok(), "expected acceptance, got error: " + outcome.error());
        @SuppressWarnings("unchecked")
        Map<String, Object> result = (Map<String, Object>) outcome.result();
        assertEquals("restarting", result.get("state"));
        RecordedInvocation invocation = invocations.poll();
        assertNotNull(invocation);
        assertEquals("app_restart", invocation.method());
        assertEquals("fleet", invocation.params().get("reason"));
        assertEquals("fleet", fakeBridge.armedRestart.get());
    }
}
