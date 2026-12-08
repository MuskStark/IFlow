package fan.summer.fengyu.plugin.kiosk;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import fan.summer.fengyu.ai.tools.BrowserBridgeClient;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Broker contract tests, with the Electron bridge faked by a local {@code HttpServer} — no
 * desktop shell involved. Covers routing, id forcing, the method allowlist, the unavailable
 * bridge result, url validation, and the guarantee that {@code login.password} never reaches
 * the response or the log.
 */
class PluginKioskServiceTest {

    private static final String PLUGIN_ID = "fan.summer.webkiosk";

    private com.sun.net.httpserver.HttpServer bridge;
    private String receivedToken;
    private String receivedBody;
    private String bridgeResponse = "{\"success\":true,\"summary\":\"kiosk ready\"}";

    @AfterEach
    void tearDown() {
        if (bridge != null) bridge.stop(0);
    }

    /** Starts a fake Electron bridge capturing exactly one request. */
    private void startBridge() throws IOException {
        bridge = com.sun.net.httpserver.HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        bridge.createContext("/invoke", exchange -> {
            receivedToken = exchange.getRequestHeaders().getFirst("X-Browser-Token");
            receivedBody = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            byte[] out = bridgeResponse.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, out.length);
            try (OutputStream os = exchange.getResponseBody()) { os.write(out); }
        });
        bridge.start();
    }

    private PluginKioskService serviceAgainstBridge() throws IOException {
        startBridge();
        return new PluginKioskService(new BrowserBridgeClient(bridge.getAddress().getPort(), "bridge-secret"));
    }

    @Test
    void forwardsAllowedMethodsToTheBridgeWithTheBridgeToken() throws Exception {
        PluginKioskService service = serviceAgainstBridge();

        Map<String, Object> result = service.invoke(PLUGIN_ID, "kiosk_status", Map.of());

        assertEquals("bridge-secret", receivedToken, "the bridge token stays backend-internal "
                + "but must authenticate to Electron");
        assertTrue(receivedBody.contains("\"method\":\"kiosk_status\""));
        assertTrue(receivedBody.contains("\"id\":\"" + PLUGIN_ID + "\""));
        assertEquals(Boolean.TRUE, result.get("success"));
        assertEquals("kiosk ready", result.get("summary"));
    }

    /** The kiosk identity is ALWAYS the calling plugin's id — any supplied id is overridden. */
    @Test
    void forcesTheKioskIdToTheCallingPluginIgnoringSuppliedId() throws Exception {
        PluginKioskService service = serviceAgainstBridge();

        service.invoke(PLUGIN_ID, "kiosk_reload",
                Map.of("id", "fan.summer.someoneElse", "reason", "stuck"));

        assertTrue(receivedBody.contains("\"id\":\"" + PLUGIN_ID + "\""));
        assertFalse(receivedBody.contains("someoneElse"), "the forged id must not survive");
        assertTrue(receivedBody.contains("\"reason\":\"stuck\""), "other params pass through");
    }

    @Test
    void onlyTheFourBridgeOpsAreForwarded() throws Exception {
        PluginKioskService service = serviceAgainstBridge();

        for (String method : List.of("browser_navigate", "kiosk_exec", "eval_js", "")) {
            Map<String, Object> result = service.invoke(PLUGIN_ID, method, Map.of("url", "https://x"));
            assertEquals(Boolean.FALSE, result.get("success"), method);
            assertEquals("INVALID_METHOD", result.get("code"), method);
        }
        assertNull(receivedBody, "a rejected method must never reach the bridge");
        assertEquals("kiosk_close, kiosk_open, kiosk_reload, kiosk_status",
                String.join(", ", PluginKioskProtocol.METHODS.stream().sorted().toList()));
    }

    @Test
    void desktopUnavailableReturnsAStructuredTypedResultInsteadOfThrowing() {
        // No bridge configured: backend started without the Electron shell.
        PluginKioskService service = new PluginKioskService(null);

        for (String method : PluginKioskProtocol.METHODS) {
            Map<String, Object> result = service.invoke(PLUGIN_ID, method, Map.of());
            assertEquals(Boolean.FALSE, result.get("success"), method);
            assertEquals("DESKTOP_UNAVAILABLE", result.get("code"), method);
            assertTrue(String.valueOf(result.get("summary")).contains("desktop app"), method);
        }
    }

    @Test
    void kioskOpenRequiresAnAbsoluteHttpOrHttpsUrl() throws Exception {
        PluginKioskService service = serviceAgainstBridge();

        for (Object bad : new Object[] {null, "", "//example.com/x", "ftp://example.com",
                "file:///etc/passwd", "https://", 42}) {
            Map<String, Object> params = new LinkedHashMap<>();
            if (bad != null) params.put("url", bad);
            Map<String, Object> result = service.invoke(PLUGIN_ID, "kiosk_open", params);
            assertEquals(Boolean.FALSE, result.get("success"), String.valueOf(bad));
            assertEquals("INVALID_PARAMS", result.get("code"), String.valueOf(bad));
        }
        assertNull(receivedBody, "an invalid url must never reach the bridge");

        for (String good : List.of("https://grafana.example.com/d/dashboard",
                "http://127.0.0.1:8080/panel", "HTTPS://EXAMPLE.COM/DASH")) {
            Map<String, Object> result = service.invoke(PLUGIN_ID, "kiosk_open", Map.of("url", good));
            assertEquals(Boolean.TRUE, result.get("success"), good);
        }
    }

    @Test
    void otherOpsDoNotRequireAUrl() throws Exception {
        PluginKioskService service = serviceAgainstBridge();

        assertEquals(Boolean.TRUE, service.invoke(PLUGIN_ID, "kiosk_close", Map.of()).get("success"));
    }

    @Test
    void unreachableBridgeYieldsAStructuredResultNotAnException() {
        // Port 1 is reserved/unlikely to carry a listener — a configured-but-dead bridge.
        PluginKioskService service = new PluginKioskService(new BrowserBridgeClient(1, "tok"));

        Map<String, Object> result = service.invoke(PLUGIN_ID, "kiosk_open",
                Map.of("url", "https://example.com"));
        assertEquals(Boolean.FALSE, result.get("success"));
        assertEquals("BRIDGE_UNAVAILABLE", result.get("code"));
        assertTrue(result.containsKey("summary"));
    }

    /**
     * The desktop side may echo configuration back; the broker masks any password key so the
     * credential never reaches the worker response channel — and never the log (see next test).
     */
    @Test
    void passwordsAreMaskedInForwardedResponses() throws Exception {
        bridgeResponse = "{\"success\":true,\"summary\":\"opened\","
                + "\"login\":{\"user\":\"kiosk\",\"password\":\"s3cret-value\"},"
                + "\"nested\":{\"list\":[{\"password\":\"deep-secret\"}]}}";
        PluginKioskService service = serviceAgainstBridge();

        Map<String, Object> result = service.invoke(PLUGIN_ID, "kiosk_open",
                Map.of("url", "https://example.com",
                        "login", Map.of("user", "kiosk", "password", "s3cret-value")));

        String rendered = String.valueOf(result);
        assertFalse(rendered.contains("s3cret-value"), "response must not carry the password");
        assertFalse(rendered.contains("deep-secret"), "nested passwords masked too");
        assertEquals(PluginKioskService.PASSWORD_MASK,
                ((Map<?, ?>) result.get("login")).get("password"));
        // The bridge itself still received the real credentials — masking is for the way back.
        assertTrue(receivedBody.contains("s3cret-value"));
    }

    /** THE central secrecy assertion: no log event, at any level, ever carries the password. */
    @Test
    void loginPasswordNeverAppearsInAnyLogEvent() throws Exception {
        PluginKioskService service = serviceAgainstBridge();
        Logger logger = (Logger) LoggerFactory.getLogger(PluginKioskService.class);
        ListAppender<ILoggingEvent> events = new ListAppender<>();
        events.start();
        logger.addAppender(events);
        logger.setLevel(Level.TRACE);
        try {
            service.invoke(PLUGIN_ID, "kiosk_open", Map.of(
                    "url", "https://example.com",
                    "login", Map.of("user", "kiosk", "password", "s3cret-value")));
            // Also exercise the bridge-failure path: error text must stay out of the log too.
            bridge.stop(0);
            bridge = null;
            service.invoke(PLUGIN_ID, "kiosk_reload", Map.of("reason", "crash"));
        } finally {
            logger.detachAppender(events);
            logger.setLevel(null);
        }
        assertTrue(events.list.size() >= 3, "the broker must have logged something to assert on");
        for (ILoggingEvent event : events.list) {
            StringBuilder rendered = new StringBuilder(event.getFormattedMessage());
            for (Object arg : event.getArgumentArray()) rendered.append(' ').append(arg);
            assertFalse(rendered.toString().contains("s3cret-value"),
                    "password leaked via: " + rendered);
        }
    }

    @Test
    void emptyOrNullParamsAreAcceptedForIdOnlyOps() throws Exception {
        PluginKioskService service = serviceAgainstBridge();
        assertEquals(Boolean.TRUE, service.invoke(PLUGIN_ID, "kiosk_close", null).get("success"));
        // The forced id rides inside params (bridge contract: kiosk_* {id, ...}).
        assertTrue(receivedBody.contains("\"params\":{\"id\":\"" + PLUGIN_ID + "\"}"));
    }
}
