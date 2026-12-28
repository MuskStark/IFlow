package fan.summer.fengyu.fleet;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import fan.summer.fengyu.ai.tools.BrowserBridgeClient;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The desktop-shell bridge against a fake Electron browser bridge (ephemeral loopback
 * {@code POST /invoke}): §5.5 op names and param shapes, the {@code {success, summary}}
 * envelope mapping, and the unreachable-bridge degradation.
 */
class FleetShellBridgeTest {

    @TempDir
    Path temp;

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TOKEN = "bridge-token";

    private HttpServer bridge;
    private BrowserFleetShellBridge shell;
    private final AtomicReference<Map<String, Object>> envelope =
            new AtomicReference<>(Map.of("success", true, "summary", "armed"));
    private final AtomicReference<JsonNode> lastRequest = new AtomicReference<>();
    private final AtomicReference<String> lastToken = new AtomicReference<>("");

    @BeforeEach
    void setUp() throws Exception {
        bridge = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        bridge.createContext("/invoke", exchange -> {
            lastToken.set(exchange.getRequestHeaders().getFirst("X-Browser-Token"));
            lastRequest.set(JSON.readTree(new String(
                    exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)));
            byte[] reply = JSON.writeValueAsBytes(envelope.get());
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, reply.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(reply);
            }
        });
        bridge.start();
        shell = new BrowserFleetShellBridge(
                new BrowserBridgeClient(bridge.getAddress().getPort(), TOKEN));
    }

    @AfterEach
    void tearDown() {
        bridge.stop(0);
    }

    @Test
    void restartRequestsAppRestartWithTheFleetReason() {
        assertNull(shell.restart(), "acceptance maps to null");
        assertEquals("app_restart", lastRequest.get().path("method").asText());
        assertEquals("fleet", lastRequest.get().path("params").path("reason").asText());
        assertEquals(TOKEN, lastToken.get());
    }

    @Test
    void applyUpdateRequestsAppUpdateApplyWithPortableZipKind() {
        Path archive = temp.resolve("downloads").resolve("pkg_app.pkg");
        assertNull(shell.applyUpdate(archive, "a".repeat(64), "4.0.9"));
        assertEquals("app_update_apply", lastRequest.get().path("method").asText());
        JsonNode params = lastRequest.get().path("params");
        assertEquals(archive.toAbsolutePath().toString(), params.path("filePath").asText());
        assertEquals("a".repeat(64), params.path("sha256").asText());
        assertEquals("4.0.9", params.path("version").asText());
        assertEquals("portable-zip", params.path("kind").asText());
    }

    @Test
    void unsupportedInstallTypeSummaryMapsToManualRequired() {
        envelope.set(Map.of("success", false, "summary", "unsupported install type"));
        assertEquals("manual-required", shell.restart());
        assertEquals("manual-required", shell.applyUpdate(temp.resolve("a.pkg"), "a".repeat(64), "4.0.9"));
    }

    /**
     * The shell's busy latch (a MANUAL update armed in the renderer, invisible to the
     * backend's own flag) answers with the exact shell-ops summary "shell busy: …";
     * update.apply must surface it as the §5.4 ack error "shell-busy". A busy RESTART has
     * no §5.4 error of its own and stays in the generic "failed" band.
     */
    @Test
    void shellBusyApplySummaryMapsToShellBusy() {
        envelope.set(Map.of("success", false, "summary",
                "shell busy: an update job is armed or in progress; apply refused"));
        assertEquals("shell-busy", shell.applyUpdate(temp.resolve("a.pkg"), "a".repeat(64), "4.0.9"));
        envelope.set(Map.of("success", false, "summary",
                "shell busy: an update job is armed or in progress; restart refused"));
        assertEquals("failed", shell.restart());
    }

    @Test
    void otherRefusalsMapToFailed() {
        envelope.set(Map.of("success", false, "summary", "relaunch window is gone"));
        assertEquals("failed", shell.restart());
    }

    @Test
    void malformedEnvelopeFailsClosed() {
        // An empty envelope (no success flag) must not be read as acceptance.
        envelope.set(Map.of("summary", "nonsense"));
        assertEquals("failed", shell.restart());
        envelope.set(Map.of());
        assertEquals("failed", shell.applyUpdate(temp.resolve("a.pkg"), "a".repeat(64), "4.0.9"));
    }

    @Test
    void unreachableBridgeMapsToUnsupportedByShell() throws Exception {
        int deadPort = bridge.getAddress().getPort();
        bridge.stop(0);
        BrowserFleetShellBridge dead = new BrowserFleetShellBridge(
                new BrowserBridgeClient(deadPort, TOKEN));
        assertEquals("unsupported-by-shell", dead.restart());
        assertEquals("unsupported-by-shell",
                dead.applyUpdate(temp.resolve("a.pkg"), "a".repeat(64), "4.0.9"));
        assertTrue(deadPort > 0);
    }
}
