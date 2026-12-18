package fan.summer.fengyu.fleet;

import com.sun.net.httpserver.HttpServer;
import fan.summer.fengyu.plugin.kiosk.PluginKioskService;
import fan.summer.fengyu.plugin.market.PluginPackageService;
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
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Command validation negatives and the plugin.install trust refusals, against a real
 * (ephemeral, loopback) fake fleet server — no fixed ports, no Docker, no Electron.
 */
class FleetCommandExecutorTest {

    @TempDir
    Path temp;

    private HttpServer server;
    private FleetConfig config;
    private FleetClient client;
    private PluginPackageService packages;
    private FleetCommandExecutor executor;
    private FleetStateStore state;
    private FleetDefaults defaults;
    private Map<String, String> settings;

    private final AtomicReference<byte[]> packageBytes = new AtomicReference<>(new byte[0]);
    private final AtomicReference<String> packageHeaderSha = new AtomicReference<>("");

    @BeforeEach
    void setUp() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/packages/pkg_ok", exchange -> {
            byte[] body = packageBytes.get();
            exchange.getResponseHeaders().add("X-Package-Sha256", packageHeaderSha.get());
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.start();
        config = FleetConfig.of("", null, "device-1", "mc-1",
                "http://127.0.0.1:" + server.getAddress().getPort(), "aabb", "", 3600, 10, null);
        client = new FleetClient(config, () -> 1734000000000L);
        packages = new PluginPackageService(temp.resolve("plugins").toString());
        state = new FleetStateStore(temp.resolve("state"));
        settings = new HashMap<>();
        defaults = new FleetDefaults(mapSettings(settings), temp.resolve("plugin-data"));
        executor = new FleetCommandExecutor(packages, null,
                new PluginKioskService(packages), null, defaults, state, client,
                FleetRedactor.fromEnvironment(Map.of()), null, null,
                temp.resolve("pkg"));
    }

    @AfterEach
    void tearDown() {
        server.stop(0);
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

    private void serveFyp(byte[] bytes) throws Exception {
        packageBytes.set(bytes);
        packageHeaderSha.set(FleetMac.sha256Hex(bytes));
    }

    private static byte[] demoFyp() throws Exception {
        String manifest = """
                {"schemaVersion":2,"id":"com.example.demo","name":"Demo","description":"d",
                 "version":"1.0.0","author":"x","icon":"puzzle-outline","category":"dev",
                 "ui":{"entry":"ui/index.html"},"permissions":["files.read"]}""";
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

    // ── vocabulary ──────────────────────────────────────────────────────────────

    @Test
    void unknownTypesAckUnsupported() {
        assertEquals("unsupported", executor.execute("definitely.not.a.command", Map.of()).error());
        assertEquals("unsupported", executor.execute("kiosk.retryEnter", Map.of()).error());
    }

    @Test
    void sessionAckIsANoOpSuccess() {
        assertTrue(executor.execute("session.ack", Map.of()).ok());
    }

    // ── parameter validation ────────────────────────────────────────────────────

    @Test
    void logLevelRejectsValuesOutsideTheContractSet() {
        assertEquals("invalid-params", executor.execute("logging.setLevel", Map.of("level", "TRACE")).error());
        assertEquals("invalid-params", executor.execute("logging.setLevel", Map.of("level", "OFF")).error());
        assertEquals("invalid-params", executor.execute("logging.setLevel", Map.of("level", "pwn")).error());
        assertEquals("invalid-params", executor.execute("logging.setLevel", Map.of()).error());
    }

    @Test
    void kioskZoomMustBeWithinPointTwoFiveAndFive() {
        assertEquals("invalid-params", executor.execute("kiosk.setZoom", Map.of("factor", 0.1)).error());
        assertEquals("invalid-params", executor.execute("kiosk.setZoom", Map.of("factor", 6.0)).error());
        assertEquals("invalid-params", executor.execute("kiosk.setZoom", Map.of("factor", "abc")).error());
        assertEquals("invalid-params", executor.execute("kiosk.setZoom", Map.of()).error());
        // In-range values pass validation and then fail on the missing kiosk module.
        assertEquals("unsupported", executor.execute("kiosk.setZoom", Map.of("factor", 1.1)).error());
    }

    @Test
    void kioskUrlsMustBeAbsoluteHttp() {
        assertEquals("invalid-params", executor.execute("kiosk.open", Map.of("url", "file:///etc/passwd")).error());
        assertEquals("invalid-params", executor.execute("kiosk.open", Map.of("url", "javascript:alert(1)")).error());
        assertEquals("invalid-params", executor.execute("kiosk.navigate", Map.of("url", "not a url")).error());
        assertEquals("invalid-params", executor.execute("kiosk.navigate", Map.of("url", 123)).error());
        // Valid URL but the webkiosk plugin is not installed in this temp runtime.
        assertEquals("unsupported", executor.execute("kiosk.open",
                Map.of("url", "https://dashboard.example")).error());
    }

    @Test
    void settingsApplyValidatesScopeAndValue() {
        assertEquals("invalid-params", executor.execute("settings.apply",
                Map.of("scope", "galaxy", "key", "logLevel", "value", "WARN")).error());
        assertEquals("invalid-params", executor.execute("settings.apply",
                Map.of("scope", "platform", "key", "logLevel", "value", List.of())).error());
        assertEquals("unknown-key", executor.execute("settings.apply",
                Map.of("scope", "platform", "key", "futureKey", "value", "x")).error());
    }

    @Test
    void pluginSetEnabledValidatesParamsAndPresence() {
        assertEquals("invalid-params", executor.execute("plugin.setEnabled",
                Map.of("pluginId", "com.example.demo")).error());
        assertEquals("invalid-params", executor.execute("plugin.setEnabled",
                Map.of("pluginId", "com.example.demo", "enabled", "yes")).error());
        assertEquals("not-installed", executor.execute("plugin.setEnabled",
                Map.of("pluginId", "com.example.demo", "enabled", true)).error());
    }

    @Test
    void updateApplyWithoutShellAcksManualRequiredOnSystemInstalls() {
        assertEquals("invalid-params", executor.execute("update.apply",
                Map.of("target", "plugins", "version", "4.0.8")).error());
        assertEquals("invalid-params", executor.execute("update.apply",
                Map.of("target", "app", "version", "not a version")).error());
        // fengyu.update.portable unset → "system" install → shell must do it by hand.
        assertEquals("manual-required", executor.execute("update.apply",
                Map.of("target", "app", "version", "4.0.8")).error());
    }

    @Test
    void restartWithoutShellAcksUnsupportedByShell() {
        assertEquals("unsupported-by-shell", executor.execute("app.restart", Map.of()).error());
    }

    @Test
    void diagnosticsBundleIsCollectableAndRedacted() {
        FleetCommandExecutor.Outcome outcome = executor.execute("app.collectDiagnostics", Map.of());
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
        assertEquals("no-trusted-publisher", executor.execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", "a".repeat(64))).error());
        assertEquals("no-trusted-publisher", executor.execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", "a".repeat(64), "signature", "sig")).error());
        assertEquals("no-trusted-publisher", executor.execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", "a".repeat(64), "keyId", "k")).error());
    }

    @Test
    void malformedShaRefusesBeforeAnyDownload() {
        assertEquals("invalid-params", executor.execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", "zz", "signature", "s", "keyId", "k")).error());
        assertEquals("invalid-params", executor.execute("plugin.install",
                Map.of("sha256", "a".repeat(64), "signature", "s", "keyId", "k")).error());
    }

    @Test
    void shaMismatchBetweenCommandAndDownloadedBytesIsRefused() throws Exception {
        serveFyp(demoFyp());
        String wrongSha = FleetMac.sha256Hex("different-bytes".getBytes(StandardCharsets.UTF_8));
        assertEquals("sha-mismatch", executor.execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", wrongSha,
                        "signature", "sig", "keyId", "key-1")).error());
        // No staging file may survive a refusal.
        try (var files = Files.list(temp.resolve("pkg"))) {
            assertEquals(0, files.count());
        }
    }

    @Test
    void signedPackageWithoutATrustedPublisherKeyIsRefusedUninstalled() throws Exception {
        byte[] bytes = demoFyp();
        serveFyp(bytes);
        assertEquals("no-trusted-publisher", executor.execute("plugin.install",
                Map.of("packageId", "pkg_ok", "sha256", FleetMac.sha256Hex(bytes),
                        "signature", "sig", "keyId", "key-1")).error());
        // ...and nothing was installed into the plugin root either.
        assertTrue(packages.installed().isEmpty());
    }

    @Test
    void applyPlatformSettingWritesThroughTheSettingsSeam() {
        FleetCommandExecutor.Outcome outcome = executor.execute("settings.apply",
                Map.of("scope", "platform", "key", "autoStart", "value", "true"));
        assertTrue(outcome.ok());
        assertEquals("true", settings.get("fleet.auto_start"));
    }
}
