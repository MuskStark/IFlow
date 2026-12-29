package fan.summer.fengyu.fleet;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedDeque;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Command validation negatives and the fleet-protocol.md §5.4 signed-install / app-update
 * paths, against real (ephemeral, loopback) fakes for the package server AND the Electron
 * browser bridge — no fixed ports, no Docker, no Electron. Publisher keys are generated in
 * the test and injected through the operator overlay trust file, exactly the shape the
 * production {@code fengyu sign} pipeline produces: {@code base64(Ed25519(privateKey,
 * exact package bytes))} with a PEM SPKI public key in the trust document.
 */
class FleetCommandExecutorTest {

    @TempDir
    Path temp;

    private static final ObjectMapper JSON = new ObjectMapper();

    private HttpServer server;
    private HttpServer bridgeServer;
    private FleetConfig config;
    private FleetClient client;
    private PluginPackageService packages;
    private FleetCommandExecutor executor;
    private FleetStateStore state;
    private FleetDefaults defaults;
    private Map<String, String> settings;

    private final AtomicReference<byte[]> packageBytes = new AtomicReference<>(new byte[0]);
    private final AtomicReference<String> packageHeaderSha = new AtomicReference<>("");

    // ── fake Electron browser bridge (POST /invoke, X-Browser-Token) ────────────
    private static final String BRIDGE_TOKEN = "bridge-token";
    private final ConcurrentLinkedDeque<RecordedInvocation> bridgeInvocations =
            new ConcurrentLinkedDeque<>();
    private final AtomicReference<Map<String, Object>> bridgeEnvelope =
            new AtomicReference<>(Map.of("success", true, "summary", "job armed"));
    private final AtomicReference<Integer> bridgeStatus = new AtomicReference<>(200);

    /** One captured bridge call: the op name and its params. */
    record RecordedInvocation(String method, Map<String, Object> params) {}

    @BeforeEach
    void setUp() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        // One package store for EVERY package id: whatever serveFyp() staged last.
        server.createContext("/v1/packages/", exchange -> {
            byte[] body = packageBytes.get();
            exchange.getResponseHeaders().add("X-Package-Sha256", packageHeaderSha.get());
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.start();
        bridgeServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        bridgeServer.createContext("/invoke", exchange -> {
            Map<String, String> headers = new HashMap<>();
            exchange.getRequestHeaders().forEach((name, values) ->
                    headers.put(name.toLowerCase(java.util.Locale.ROOT),
                            String.join(",", values)));
            JsonNode body = JSON.readTree(
                    new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            bridgeInvocations.add(new RecordedInvocation(body.path("method").asText(""),
                    JSON.convertValue(body.path("params"),
                            new com.fasterxml.jackson.core.type.TypeReference<Map<String, Object>>() {})));
            byte[] reply = JSON.writeValueAsBytes(bridgeEnvelope.get());
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(bridgeStatus.get(), reply.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(reply);
            }
        });
        bridgeServer.start();
        config = FleetConfig.of("", null, "device-1", "mc-1",
                "http://127.0.0.1:" + server.getAddress().getPort(), "aabb", "", 3600, 10, null);
        client = new FleetClient(config, () -> 1734000000000L);
        state = new FleetStateStore(temp.resolve("state"));
        settings = new HashMap<>();
        defaults = new FleetDefaults(mapSettings(settings), temp.resolve("plugin-data"));
    }

    @AfterEach
    void tearDown() {
        server.stop(0);
        bridgeServer.stop(0);
    }

    private static FleetDefaults.PlatformSettings mapSettings(Map<String, String> backing) {
        return new FleetDefaults.PlatformSettings() {
            @Override
            public String read(String settingsKey, String defaultValue) {
                return backing.getOrDefault(settingsKey, defaultValue);
            }

            @Override
            public void write(String settingsKey, String value) {
                backing.put(settingsKey, value);
            }
        };
    }

    /**
     * Builds the command executor against a fresh plugin registry whose publisher trust
     * store loads the bundled anchors PLUS this runtime root's operator overlay file
     * ({@code trusted-plugin-publishers.json}). {@code shell} is the desktop-shell bridge
     * (or null for a plain {@code java -jar} deployment).
     */
    private ExecutorFixture fixture(PluginTrustStore trustStore, FleetRuntimeInfo runtime,
            FleetShellBridge shell) {
        Path plugins = temp.resolve("plugins-" + System.nanoTime());
        PluginPackageService service = trustStore == null
                ? new PluginPackageService(plugins.toString())
                : new PluginPackageService(plugins.toString(), null, null, trustStore);
        FleetCommandExecutor built = new FleetCommandExecutor(service, null,
                new PluginKioskService(service), null, defaults, state, client,
                FleetRedactor.fromEnvironment(Map.of()), null, shell, trustStore,
                temp.resolve("pkg"), temp.resolve("downloads"), runtime);
        return new ExecutorFixture(service, built);
    }

    /** The desktop-shell bridge pointing at the fake Electron browser bridge. */
    private BrowserFleetShellBridge fakeShellBridge() {
        return new BrowserFleetShellBridge(new BrowserBridgeClient(
                bridgeServer.getAddress().getPort(), BRIDGE_TOKEN));
    }

    private record ExecutorFixture(PluginPackageService packages, FleetCommandExecutor executor) {}

    /** The runtime root whose overlay trust file a trust store should read. */
    private Path trustRuntime() throws IOException {
        Path runtime = temp.resolve("trust-runtime");
        Files.createDirectories(runtime);
        return runtime;
    }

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

    private static KeyPair newEd25519KeyPair() throws Exception {
        return KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
    }

    /** {@code base64(Ed25519(privateKey, exact bytes))} — the {@code fengyu sign} format. */
    private static String sign(PrivateKey privateKey, byte[] bytes) throws Exception {
        Signature signer = Signature.getInstance("Ed25519");
        signer.initSign(privateKey);
        signer.update(bytes);
        return Base64.getEncoder().encodeToString(signer.sign());
    }

    private void serveFyp(byte[] bytes) throws Exception {
        packageBytes.set(bytes);
        packageHeaderSha.set(FleetMac.sha256Hex(bytes));
    }

    /** A minimal valid plugin package under the given id/version. */
    private static byte[] pluginFyp(String id, String version) throws IOException {
        String manifest = """
                {"schemaVersion":2,"id":"%s","name":"Demo","description":"d",
                 "version":"%s","author":"x","icon":"puzzle-outline","category":"dev",
                 "ui":{"entry":"ui/index.html"},"permissions":["files.read"]}""".formatted(id, version);
        java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(bytes)) {
            zip.putNextEntry(new ZipEntry("manifest.json"));
            zip.write(manifest.getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
            zip.putNextEntry(new ZipEntry("ui/index.html"));
            zip.write("<html>demo</html>".getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
        }
        return bytes.toByteArray();
    }

    /** Installs an initial plugin version directly through the trusted local path. */
    private void seedInstalledPlugin(PluginPackageService service, String id,
            String version) throws IOException {
        Path archive = temp.resolve("seed-" + version + ".fyp");
        Files.write(archive, pluginFyp(id, version));
        try {
            service.installTrusted(archive);
        } finally {
            Files.deleteIfExists(archive);
        }
    }

    // ── vocabulary ──────────────────────────────────────────────────────────────

    @Test
    void unknownTypesAckUnsupported() {
        ExecutorFixture fixture = fixture(null, null, null);
        assertEquals("unsupported", fixture.executor().execute("definitely.not.a.command", Map.of()).error());
        assertEquals("unsupported", fixture.executor().execute("kiosk.retryEnter", Map.of()).error());
    }

    @Test
    void sessionAckIsANoOpSuccess() {
        ExecutorFixture fixture = fixture(null, null, null);
        assertTrue(fixture.executor().execute("session.ack", Map.of()).ok());
    }

    // ── parameter validation ────────────────────────────────────────────────────

    @Test
    void logLevelRejectsValuesOutsideTheContractSet() {
        ExecutorFixture fixture = fixture(null, null, null);
        assertEquals("invalid-params", fixture.executor().execute("logging.setLevel", Map.of("level", "TRACE")).error());
        assertEquals("invalid-params", fixture.executor().execute("logging.setLevel", Map.of("level", "OFF")).error());
        assertEquals("invalid-params", fixture.executor().execute("logging.setLevel", Map.of("level", "pwn")).error());
        assertEquals("invalid-params", fixture.executor().execute("logging.setLevel", Map.of()).error());
    }

    @Test
    void kioskOpenForwardsTheShellRequiredAutoRelaunchAndLimits() {
        // Observed live: the real shell's kiosk_open validation REQUIRES autoRelaunch and
        // the full limits object; a fleet kiosk.open carrying only the §2.3 url param was
        // refused before any window existed.
        Map<String, Object> forwarded = FleetCommandExecutor.shellRequiredOpenParams(
                Map.of("url", "https://kiosk.example/board"));
        assertEquals(Boolean.TRUE, forwarded.get("autoRelaunch"));
        @SuppressWarnings("unchecked")
        Map<String, Object> limits = (Map<String, Object>) forwarded.get("limits");
        assertEquals(1536, ((Number) limits.get("heapLimitMb")).intValue());
        assertEquals(600_000, ((Number) limits.get("nodeLimit")).intValue());
        assertEquals(360, ((Number) limits.get("maxSessionMinutes")).intValue());
        assertEquals(15, ((Number) limits.get("checkIntervalSeconds")).intValue());
        assertEquals(60, ((Number) limits.get("minReloadIntervalSeconds")).intValue());
        // Caller-supplied values win over the defaults.
        Map<String, Object> custom = FleetCommandExecutor.shellRequiredOpenParams(Map.of(
                "url", "https://kiosk.example/board",
                "autoRelaunch", Boolean.FALSE,
                "limits", Map.of("heapLimitMb", 2048, "nodeLimit", 100_000,
                        "maxSessionMinutes", 0, "checkIntervalSeconds", 30,
                        "minReloadIntervalSeconds", 60)));
        assertEquals(Boolean.FALSE, custom.get("autoRelaunch"));
        assertEquals(2048, ((Number) ((Map<?, ?>) custom.get("limits")).get("heapLimitMb")).intValue());
    }

    @Test
    void kioskZoomMustBeWithinPointTwoFiveAndFive() {
        ExecutorFixture fixture = fixture(null, null, null);
        assertEquals("invalid-params", fixture.executor().execute("kiosk.setZoom", Map.of("factor", 0.1)).error());
        assertEquals("invalid-params", fixture.executor().execute("kiosk.setZoom", Map.of("factor", 6.0)).error());
        assertEquals("invalid-params", fixture.executor().execute("kiosk.setZoom", Map.of("factor", "abc")).error());
        assertEquals("invalid-params", fixture.executor().execute("kiosk.setZoom", Map.of()).error());
        // In-range values pass validation and then fail on the missing kiosk module.
        assertEquals("unsupported", fixture.executor().execute("kiosk.setZoom", Map.of("factor", 1.1)).error());
    }

    @Test
    void kioskUrlsMustBeAbsoluteHttp() {
        ExecutorFixture fixture = fixture(null, null, null);
        assertEquals("invalid-params", fixture.executor().execute("kiosk.open", Map.of("url", "file:///etc/passwd")).error());
        assertEquals("invalid-params", fixture.executor().execute("kiosk.open", Map.of("url", "javascript:alert(1)")).error());
        assertEquals("invalid-params", fixture.executor().execute("kiosk.navigate", Map.of("url", "not a url")).error());
        assertEquals("invalid-params", fixture.executor().execute("kiosk.navigate", Map.of("url", 123)).error());
        // Valid URL but the webkiosk plugin is not installed in this temp runtime.
        assertEquals("unsupported", fixture.executor().execute("kiosk.open",
                Map.of("url", "https://dashboard.example")).error());
    }

    @Test
    void settingsApplyValidatesScopeAndValue() {
        ExecutorFixture fixture = fixture(null, null, null);
        assertEquals("invalid-params", fixture.executor().execute("settings.apply",
                Map.of("scope", "galaxy", "key", "logLevel", "value", "WARN")).error());
        assertEquals("invalid-params", fixture.executor().execute("settings.apply",
                Map.of("scope", "platform", "key", "logLevel", "value", List.of())).error());
        assertEquals("unknown-key", fixture.executor().execute("settings.apply",
                Map.of("scope", "platform", "key", "futureKey", "value", "x")).error());
    }

    @Test
    void pluginSetEnabledValidatesParamsAndPresence() {
        ExecutorFixture fixture = fixture(null, null, null);
        assertEquals("invalid-params", fixture.executor().execute("plugin.setEnabled",
                Map.of("pluginId", "com.example.demo")).error());
        assertEquals("invalid-params", fixture.executor().execute("plugin.setEnabled",
                Map.of("pluginId", "com.example.demo", "enabled", "yes")).error());
        assertEquals("not-installed", fixture.executor().execute("plugin.setEnabled",
                Map.of("pluginId", "com.example.demo", "enabled", true)).error());
    }

    @Test
    void updateApplyValidatesEverySectionFivePointFourParam() {
        ExecutorFixture fixture = fixture(null, null, null);
        Map<String, Object> base = appUpdateParams("a".repeat(64), "sig", "k", "4.0.9", "windows", "x64");
        assertEquals("invalid-params", fixture.executor().execute("update.apply",
                paramsWithout(base, "packageId")).error());
        assertEquals("invalid-params", fixture.executor().execute("update.apply",
                swap(base, "sha256", "zz")).error());
        assertEquals("invalid-params", fixture.executor().execute("update.apply",
                paramsWithout(base, "signature")).error());
        assertEquals("invalid-params", fixture.executor().execute("update.apply",
                paramsWithout(base, "keyId")).error());
        assertEquals("invalid-params", fixture.executor().execute("update.apply",
                swap(base, "version", "four")).error());
        assertEquals("invalid-params", fixture.executor().execute("update.apply",
                swap(base, "platform", "mac")).error());
        assertEquals("invalid-params", fixture.executor().execute("update.apply",
                swap(base, "arch", "mips")).error());
    }

    @Test
    void updateApplyAcksManualRequiredOnSystemInstallsBeforeAnyDownload() {
        // No trust store, system install, unserved packageId: eligibility runs first.
        ExecutorFixture fixture = fixture(null, FleetRuntimeInfo.detect(), null);
        assertEquals("manual-required", fixture.executor().execute("update.apply",
                appUpdateParams("a".repeat(64), "sig", "k", "4.0.9", "windows", "x64")).error());
        assertEquals(0, bridgeInvocations.size());
    }

    @Test
    void updateApplyAcksUnsupportedByShellWithoutABridgeBean() {
        ExecutorFixture fixture = fixture(null,
                new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64"), null);
        assertEquals("unsupported-by-shell", fixture.executor().execute("update.apply",
                appUpdateParams("a".repeat(64), "sig", "k", "4.0.9", "windows", "x64")).error());
    }

    @Test
    void updateApplyAcksNotEligibleOnPlatformOrArchMismatch() {
        ExecutorFixture fixture = fixture(null,
                new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64"), null);
        assertEquals("not-eligible", fixture.executor().execute("update.apply",
                appUpdateParams("a".repeat(64), "sig", "k", "4.0.9", "linux", "x64")).error());
        assertEquals("not-eligible", fixture.executor().execute("update.apply",
                appUpdateParams("a".repeat(64), "sig", "k", "4.0.9", "windows", "arm64")).error());
    }

    @Test
    void updateApplyAcksNotNewerForSameOrOlderVersions() {
        ExecutorFixture fixture = fixture(null,
                new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64"), null);
        assertEquals("not-newer", fixture.executor().execute("update.apply",
                appUpdateParams("a".repeat(64), "sig", "k", "4.0.8", "windows", "x64")).error());
        assertEquals("not-newer", fixture.executor().execute("update.apply",
                appUpdateParams("a".repeat(64), "sig", "k", "4.0.7", "windows", "x64")).error());
    }

    @Test
    void restartWithoutShellAcksUnsupportedByShell() {
        ExecutorFixture fixture = fixture(null, null, null);
        assertEquals("unsupported-by-shell", fixture.executor().execute("app.restart", Map.of()).error());
    }

    @Test
    void diagnosticsBundleIsCollectableAndRedacted() {
        ExecutorFixture fixture = fixture(null, null, null);
        FleetCommandExecutor.Outcome outcome = fixture.executor().execute("app.collectDiagnostics", Map.of());
        assertTrue(outcome.ok());
        @SuppressWarnings("unchecked")
        Map<String, Object> bundle = (Map<String, Object>) outcome.result();
        assertTrue(bundle.containsKey("appVersion"));
        assertTrue(bundle.containsKey("os"));
        assertTrue(bundle.containsKey("plugins"));
        assertTrue(bundle.containsKey("recentErrors"));
        @SuppressWarnings("unchecked")
        java.util.List<String> flags = (java.util.List<String>) bundle.get("jvmFlags");
        flags.forEach(flag -> assertFalse(flag.toLowerCase().contains("token")));
    }

    // ── plugin.install trust path ───────────────────────────────────────────────

    @Test
    void unsignedOrUnkeyedInstallsNeverLeaveTheTerminal() {
        ExecutorFixture fixture = fixture(null, null, null);
        assertEquals("no-trusted-publisher", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", "a".repeat(64))).error());
        assertEquals("no-trusted-publisher", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", "a".repeat(64), "signature", "sig")).error());
        assertEquals("no-trusted-publisher", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", "a".repeat(64), "keyId", "k")).error());
    }

    @Test
    void malformedShaRefusesBeforeAnyDownload() {
        ExecutorFixture fixture = fixture(null, null, null);
        assertEquals("invalid-params", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", "zz", "signature", "s", "keyId", "k")).error());
        assertEquals("invalid-params", fixture.executor().execute("plugin.install",
                Map.of("sha256", "a".repeat(64), "signature", "s", "keyId", "k")).error());
    }

    @Test
    void pluginInstallRejectsMissingOrMalformedPluginIdAndVersion() {
        ExecutorFixture fixture = fixture(null, null, null);
        Map<String, Object> base = Map.of("packageId", "pkg_ok", "sha256", "a".repeat(64),
                "signature", "sig", "keyId", "k");
        assertEquals("invalid-params", fixture.executor().execute("plugin.install",
                paramsWithout(base, "pluginId")).error());
        assertEquals("invalid-params", fixture.executor().execute("plugin.install",
                paramsWithout(base, "version")).error());
        assertEquals("invalid-params", fixture.executor().execute("plugin.install",
                swap(base, "pluginId", "../escape")).error());
        assertEquals("invalid-params", fixture.executor().execute("plugin.install",
                swap(base, "version", "not-semver")).error());
    }

    @Test
    void sameOrOlderPluginVersionsAckNotNewerBeforeAnyDownload() throws Exception {
        Path runtime = trustRuntime();
        KeyPair pair = newEd25519KeyPair();
        writeOverlayKey(runtime, "fleet-test-key", pair, List.of("fan.summer."));
        PluginTrustStore trustStore = new PluginTrustStore(runtime);
        ExecutorFixture fixture = fixture(trustStore,
                new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64"), null);;
        seedInstalledPlugin(fixture.packages(), "fan.summer.demo", "2.0.0");

        // packageId "pkg_missing" is NOT served: the refusal must happen pre-network.
        assertEquals("not-newer", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_missing", "sha256", "a".repeat(64),
                        "signature", "sig", "keyId", "fleet-test-key",
                        "pluginId", "fan.summer.demo", "version", "2.0.0")).error());
        assertEquals("not-newer", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_missing", "sha256", "a".repeat(64),
                        "signature", "sig", "keyId", "fleet-test-key",
                        "pluginId", "fan.summer.demo", "version", "1.9.0")).error());
    }

    @Test
    void pluginInstallEndToEndInstallsTheSignedPackage() throws Exception {
        Path runtime = trustRuntime();
        KeyPair pair = newEd25519KeyPair();
        writeOverlayKey(runtime, "fleet-test-key", pair, List.of("fan.summer."));
        PluginTrustStore trustStore = new PluginTrustStore(runtime);
        ExecutorFixture fixture = fixture(trustStore,
                new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64"), null);;
        seedInstalledPlugin(fixture.packages(), "fan.summer.demo", "1.0.0");

        byte[] bytes = pluginFyp("fan.summer.demo", "2.0.0");
        serveFyp(bytes);
        FleetCommandExecutor.Outcome outcome = fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_ok",
                        "sha256", FleetMac.sha256Hex(bytes),
                        "signature", sign(pair.getPrivate(), bytes),
                        "keyId", "fleet-test-key",
                        "pluginId", "fan.summer.demo",
                        "version", "2.0.0"));
        assertTrue(outcome.ok(), "signed install must succeed");
        assertEquals("2.0.0", ((Map<?, ?>) outcome.result()).get("installedVersion"));
        assertEquals("2.0.0", fixture.packages().find("fan.summer.demo").orElseThrow().version());
        // §5.4 result vocabulary is exactly { installedVersion }.
        assertEquals(1, ((Map<?, ?>) outcome.result()).size());
        // No staging file may survive the install.
        try (var files = Files.list(temp.resolve("pkg"))) {
            assertEquals(0, files.count());
        }
    }

    @Test
    void tamperedPackageBytesAckSha256Mismatch() throws Exception {
        Path runtime = trustRuntime();
        KeyPair pair = newEd25519KeyPair();
        writeOverlayKey(runtime, "fleet-test-key", pair, List.of("fan.summer."));
        ExecutorFixture fixture = fixture(new PluginTrustStore(runtime),
                new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64"), null);;

        byte[] bytes = pluginFyp("fan.summer.demo", "2.0.0");
        serveFyp(bytes);
        String wrongSha = FleetMac.sha256Hex("different-bytes".getBytes(StandardCharsets.UTF_8));
        assertEquals("sha256-mismatch", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", wrongSha,
                        "signature", sign(pair.getPrivate(), bytes), "keyId", "fleet-test-key",
                        "pluginId", "fan.summer.demo", "version", "2.0.0")).error());
        assertTrue(fixture.packages().installed().isEmpty());
        try (var files = Files.list(temp.resolve("pkg"))) {
            assertEquals(0, files.count());
        }
    }

    @Test
    void foreignKeyedPackageIsRefusedAsNoTrustedPublisher() throws Exception {
        Path runtime = trustRuntime();
        KeyPair pair = newEd25519KeyPair();
        writeOverlayKey(runtime, "fleet-test-key", pair, List.of("fan.summer."));
        ExecutorFixture fixture = fixture(new PluginTrustStore(runtime),
                new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64"), null);;

        byte[] bytes = pluginFyp("fan.summer.demo", "2.0.0");
        serveFyp(bytes);
        // A real Ed25519 signature from a key that is in NO trust document.
        assertEquals("no-trusted-publisher", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", FleetMac.sha256Hex(bytes),
                        "signature", sign(pair.getPrivate(), bytes), "keyId", "rogue-key",
                        "pluginId", "fan.summer.demo", "version", "2.0.0")).error());
        assertTrue(fixture.packages().installed().isEmpty());
    }

    @Test
    void namespaceMismatchBetweenKeyAndPluginIdIsRefused() throws Exception {
        Path runtime = trustRuntime();
        KeyPair authorized = newEd25519KeyPair();
        writeOverlayKey(runtime, "restricted-key", authorized, List.of("com.other."));
        ExecutorFixture fixture = fixture(new PluginTrustStore(runtime),
                new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64"), null);;

        byte[] bytes = pluginFyp("fan.summer.demo", "2.0.0");
        serveFyp(bytes);
        // The signature is valid, the key is trusted — but only for com.other.*.
        assertEquals("no-trusted-publisher", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", FleetMac.sha256Hex(bytes),
                        "signature", sign(authorized.getPrivate(), bytes),
                        "keyId", "restricted-key",
                        "pluginId", "fan.summer.demo", "version", "2.0.0")).error());
        assertTrue(fixture.packages().installed().isEmpty());
    }

    @Test
    void manifestIdOrVersionMismatchWithTheCommandParamsIsRefused() throws Exception {
        Path runtime = trustRuntime();
        KeyPair pair = newEd25519KeyPair();
        writeOverlayKey(runtime, "fleet-test-key", pair, List.of("fan.summer."));
        ExecutorFixture fixture = fixture(new PluginTrustStore(runtime),
                new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64"), null);;

        byte[] bytes = pluginFyp("fan.summer.demo", "2.0.0");
        serveFyp(bytes);
        String signature = sign(pair.getPrivate(), bytes);
        String sha256 = FleetMac.sha256Hex(bytes);
        // The params drive the version gate, so the archive must match them exactly.
        assertEquals("invalid-params", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", sha256, "signature", signature,
                        "keyId", "fleet-test-key", "pluginId", "fan.summer.other",
                        "version", "2.0.0")).error());
        assertEquals("invalid-params", fixture.executor().execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", sha256, "signature", signature,
                        "keyId", "fleet-test-key", "pluginId", "fan.summer.demo",
                        "version", "9.9.9")).error());
        assertTrue(fixture.packages().installed().isEmpty());
    }

    // ── update.apply against the fake bridge ────────────────────────────────────

    private static final FleetRuntimeInfo PORTABLE_WINDOWS =
            new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64");

    /** A valid §5.4 update.apply param set (bytes/digest are caller's concern). */
    private static Map<String, Object> appUpdateParams(String sha256, String signature,
            String keyId, String version, String platform, String arch) {
        Map<String, Object> params = new LinkedHashMap<>();
        params.put("packageId", "pkg_app");
        params.put("sha256", sha256);
        params.put("signature", signature);
        params.put("keyId", keyId);
        params.put("version", version);
        params.put("platform", platform);
        params.put("arch", arch);
        return params;
    }

    private static Map<String, Object> swap(Map<String, Object> params, String key, Object value) {
        Map<String, Object> copy = new LinkedHashMap<>(params);
        copy.put(key, value);
        return copy;
    }

    private static Map<String, Object> paramsWithout(Map<String, Object> params, String key) {
        Map<String, Object> copy = new LinkedHashMap<>(params);
        copy.remove(key);
        return copy;
    }

    /** An app-package signing key ("app" namespace) written into the overlay trust file. */
    private record AppTrust(Path runtime, KeyPair pair) {}

    private AppTrust appTrust() throws Exception {
        Path runtime = trustRuntime();
        KeyPair pair = newEd25519KeyPair();
        writeOverlayKey(runtime, "fleet-app-key", pair, List.of("app"));
        return new AppTrust(runtime, pair);
    }

    private byte[] servedAppPackage() throws Exception {
        byte[] bytes = ("iflow-portable-zip-" + System.nanoTime())
                .getBytes(StandardCharsets.UTF_8);
        serveFyp(bytes);
        return bytes;
    }

    @Test
    void updateApplyEndToEndArmsTheShellAndMarksUpdateInProgress() throws Exception {
        AppTrust trust = appTrust();
        PluginTrustStore trustStore = new PluginTrustStore(trust.runtime());
        ExecutorFixture fixture = fixture(trustStore, PORTABLE_WINDOWS, fakeShellBridge());
        byte[] bytes = servedAppPackage();

        FleetCommandExecutor.Outcome outcome = fixture.executor().execute("update.apply",
                appUpdateParams(FleetMac.sha256Hex(bytes),
                        sign(trust.pair().getPrivate(), bytes), "fleet-app-key",
                        "4.0.9", "windows", "x64"));
        assertTrue(outcome.ok(), "a verified portable update must arm the shell");
        assertEquals(Map.of("state", "applying", "targetVersion", "4.0.9"), outcome.result());

        RecordedInvocation invocation = bridgeInvocations.poll();
        assertNotNull(invocation);
        assertEquals("app_update_apply", invocation.method());
        assertEquals("4.0.9", invocation.params().get("version"));
        assertEquals(FleetMac.sha256Hex(bytes), invocation.params().get("sha256"));
        assertEquals("portable-zip", invocation.params().get("kind"));
        String filePath = String.valueOf(invocation.params().get("filePath"));
        Path handedOver = Path.of(filePath);
        assertTrue(handedOver.isAbsolute());
        assertTrue(handedOver.startsWith(temp.resolve("downloads")),
                "the shell must only ever receive paths under fleet/downloads/");
        // §5.2: the verified archive is handed over under its canonical distribution
        // name — shell-ops refuses any other basename for the version.
        assertEquals("iFlow-4.0.9-win-x64-portable.zip", handedOver.getFileName().toString());
        assertTrue(Files.isRegularFile(handedOver),
                "the accepted archive stays on disk for the shell");

        FleetStateStore.UpdateInProgress inProgress = state.updateInProgress();
        assertNotNull(inProgress);
        assertEquals("pkg_app", inProgress.packageId());
        assertEquals("4.0.9", inProgress.targetVersion());
    }

    @Test
    void updateApplyIsBusyWhileAnUpdateIsAlreadyInProgress() throws Exception {
        AppTrust trust = appTrust();
        ExecutorFixture fixture = fixture(new PluginTrustStore(trust.runtime()), PORTABLE_WINDOWS, fakeShellBridge());
        byte[] bytes = servedAppPackage();
        fixture.executor().execute("update.apply", appUpdateParams(FleetMac.sha256Hex(bytes),
                sign(trust.pair().getPrivate(), bytes), "fleet-app-key",
                "4.0.9", "windows", "x64"));
        assertNotNull(state.updateInProgress());

        // Any further update command (even an unserved packageId) is refused: no network.
        assertEquals("shell-busy", fixture.executor().execute("update.apply",
                swap(appUpdateParams("a".repeat(64), "sig", "fleet-app-key",
                        "4.1.0", "windows", "x64"), "packageId", "pkg_missing")).error());
    }

    @Test
    void updateApplySha256MismatchDeletesTheDownloadedArchive() throws Exception {
        AppTrust trust = appTrust();
        ExecutorFixture fixture = fixture(new PluginTrustStore(trust.runtime()), PORTABLE_WINDOWS, fakeShellBridge());
        byte[] bytes = servedAppPackage();
        assertEquals("sha256-mismatch", fixture.executor().execute("update.apply",
                appUpdateParams(FleetMac.sha256Hex("wrong".getBytes(StandardCharsets.UTF_8)),
                        sign(trust.pair().getPrivate(), bytes), "fleet-app-key",
                        "4.0.9", "windows", "x64")).error());
        try (var files = Files.list(temp.resolve("downloads"))) {
            assertEquals(0, files.count(), "a refused archive must never stay on disk");
        }
    }

    @Test
    void updateApplyRequiresTheAppNamespace() throws Exception {
        Path runtime = trustRuntime();
        KeyPair pluginOnly = newEd25519KeyPair();
        writeOverlayKey(runtime, "plugin-only-key", pluginOnly, List.of("fan.summer."));
        ExecutorFixture fixture = fixture(new PluginTrustStore(runtime), PORTABLE_WINDOWS, fakeShellBridge());
        byte[] bytes = servedAppPackage();

        // A trusted plugin key WITHOUT the "app" entry must not sign app packages.
        assertEquals("signature-invalid", fixture.executor().execute("update.apply",
                appUpdateParams(FleetMac.sha256Hex(bytes),
                        sign(pluginOnly.getPrivate(), bytes), "plugin-only-key",
                        "4.0.9", "windows", "x64")).error());
        try (var files = Files.list(temp.resolve("downloads"))) {
            assertEquals(0, files.count());
        }
    }

    @Test
    void updateApplyForeignKeyOrMissingTrustStoreIsSignatureInvalid() throws Exception {
        AppTrust trust = appTrust();
        ExecutorFixture fixture = fixture(new PluginTrustStore(trust.runtime()), PORTABLE_WINDOWS, fakeShellBridge());
        byte[] bytes = servedAppPackage();
        KeyPair rogue = newEd25519KeyPair();
        assertEquals("signature-invalid", fixture.executor().execute("update.apply",
                appUpdateParams(FleetMac.sha256Hex(bytes),
                        sign(rogue.getPrivate(), bytes), "rogue-key",
                        "4.0.9", "windows", "x64")).error());
        try (var files = Files.list(temp.resolve("downloads"))) {
            assertEquals(0, files.count());
        }

        ExecutorFixture noTrust = fixture(null, PORTABLE_WINDOWS, fakeShellBridge());
        byte[] served = servedAppPackage();
        assertEquals("signature-invalid", noTrust.executor().execute("update.apply",
                appUpdateParams(FleetMac.sha256Hex(served),
                        sign(trust.pair().getPrivate(), served), "fleet-app-key",
                        "4.0.9", "windows", "x64")).error());
    }

    @Test
    void updateApplyShellRefusalMapsTheEnvelopeAndDeletesTheArchive() throws Exception {
        AppTrust trust = appTrust();
        ExecutorFixture fixture = fixture(new PluginTrustStore(trust.runtime()), PORTABLE_WINDOWS, fakeShellBridge());
        byte[] bytes = servedAppPackage();

        // §5.5: the shell answers success:false "unsupported install type" for system shapes.
        bridgeEnvelope.set(Map.of("success", false, "summary", "unsupported install type"));
        assertEquals("manual-required", fixture.executor().execute("update.apply",
                appUpdateParams(FleetMac.sha256Hex(bytes),
                        sign(trust.pair().getPrivate(), bytes), "fleet-app-key",
                        "4.0.9", "windows", "x64")).error());
        try (var files = Files.list(temp.resolve("downloads"))) {
            assertEquals(0, files.count());
        }
        assertNull(state.updateInProgress());

        bridgeEnvelope.set(Map.of("success", false, "summary", "arm failed"));
        byte[] again = servedAppPackage();
        assertEquals("failed", fixture.executor().execute("update.apply",
                appUpdateParams(FleetMac.sha256Hex(again),
                        sign(trust.pair().getPrivate(), again), "fleet-app-key",
                        "4.0.9", "windows", "x64")).error());
    }

    @Test
    void updateApplyWithUnreachableBridgeAcksUnsupportedByShell() throws Exception {
        AppTrust trust = appTrust();
        ExecutorFixture fixture = fixture(new PluginTrustStore(trust.runtime()), PORTABLE_WINDOWS, fakeShellBridge());
        byte[] bytes = servedAppPackage();
        int deadPort = bridgeServer.getAddress().getPort();
        bridgeServer.stop(0);
        ExecutorFixture dead = new ExecutorFixture(fixture.packages(),
                new FleetCommandExecutor(fixture.packages(), null,
                        new PluginKioskService(fixture.packages()), null, defaults, state,
                        client, FleetRedactor.fromEnvironment(Map.of()), null,
                        new BrowserFleetShellBridge(new BrowserBridgeClient(deadPort, BRIDGE_TOKEN)),
                        new PluginTrustStore(trust.runtime()),
                        temp.resolve("pkg"), temp.resolve("downloads"), PORTABLE_WINDOWS));
        assertEquals("unsupported-by-shell", dead.executor().execute("update.apply",
                appUpdateParams(FleetMac.sha256Hex(bytes),
                        sign(trust.pair().getPrivate(), bytes), "fleet-app-key",
                        "4.0.9", "windows", "x64")).error());
        try (var files = Files.list(temp.resolve("downloads"))) {
            assertEquals(0, files.count());
        }
        assertNull(state.updateInProgress());
    }

    @Test
    void appRestartGoesThroughTheBridge() {
        ExecutorFixture bridged = fixture(null,
                new FleetRuntimeInfo(FleetRuntimeInfo.USER_DIR, "4.0.8", "windows", "x64"),
                fakeShellBridge());
        FleetCommandExecutor.Outcome outcome = bridged.executor().execute("app.restart", Map.of());
        assertTrue(outcome.ok());
        assertEquals(Map.of("state", "restarting"), outcome.result());
        RecordedInvocation invocation = bridgeInvocations.poll();
        assertNotNull(invocation);
        assertEquals("app_restart", invocation.method());
        assertEquals(Map.of("reason", "fleet"), invocation.params());
    }

    @Test
    void appRestartWithUnreachableBridgeAcksUnsupportedByShell() {
        ExecutorFixture fixture = fixture(null, null, null);
        int deadPort = bridgeServer.getAddress().getPort();
        bridgeServer.stop(0);
        ExecutorFixture dead = new ExecutorFixture(fixture.packages(),
                new FleetCommandExecutor(fixture.packages(), null,
                        new PluginKioskService(fixture.packages()), null, defaults, state,
                        client, FleetRedactor.fromEnvironment(Map.of()), null,
                        new BrowserFleetShellBridge(new BrowserBridgeClient(deadPort, BRIDGE_TOKEN)),
                        null, temp.resolve("pkg"), temp.resolve("downloads"), null));
        assertEquals("unsupported-by-shell", dead.executor().execute("app.restart", Map.of()).error());
    }

    // ── misc ────────────────────────────────────────────────────────────────────

    @Test
    void applyPlatformSettingWritesThroughTheSettingsSeam() {
        ExecutorFixture fixture = fixture(null, null, null);
        FleetCommandExecutor.Outcome outcome = fixture.executor().execute("settings.apply",
                Map.of("scope", "platform", "key", "autoStart", "value", "true"));
        assertTrue(outcome.ok());
        assertEquals("true", settings.get("fleet.auto_start"));
    }
}
