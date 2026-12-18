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
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Broker contract tests, with the Electron bridge faked by a local {@code HttpServer} — no
 * desktop shell involved. Covers the generic method allowlist routing, id forcing, the
 * official-plugin privilege gate for {@code kiosk_eval}/{@code kiosk_inject} and for a
 * {@code kiosk_open} carrying an {@code inject} array, url validation for open/navigate, the
 * unavailable bridge result, and the guarantee that neither the login password nor
 * injected/eval script content ever reaches the response or the log.
 */
class PluginKioskServiceTest {

    private static final String PLUGIN_ID = "fan.summer.webkiosk";

    /** The ops any installed plugin may use for its own kiosk. */
    private static final Set<String> NON_PRIVILEGED = Set.of(
            "kiosk_open", "kiosk_close", "kiosk_status", "kiosk_reload",
            "kiosk_navigate", "kiosk_remove_inject", "kiosk_set_zoom");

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

    private PluginKioskService serviceAgainstBridge(boolean official) throws IOException {
        startBridge();
        return new PluginKioskService(new BrowserBridgeClient(bridge.getAddress().getPort(), "bridge-secret"),
                id -> official);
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
    void onlyTheGenericBridgeOpsAreForwarded() throws Exception {
        PluginKioskService service = serviceAgainstBridge();

        for (String method : List.of("browser_navigate", "kiosk_exec", "kiosk_monitor", "eval_js", "")) {
            Map<String, Object> result = service.invoke(PLUGIN_ID, method, Map.of("url", "https://x"));
            assertEquals(Boolean.FALSE, result.get("success"), method);
            assertEquals("INVALID_METHOD", result.get("code"), method);
        }
        assertNull(receivedBody, "a rejected method must never reach the bridge");
        assertEquals("kiosk_close, kiosk_eval, kiosk_inject, kiosk_navigate, kiosk_open, "
                        + "kiosk_reload, kiosk_remove_inject, kiosk_set_zoom, kiosk_status",
                String.join(", ", PluginKioskProtocol.METHODS.stream().sorted().toList()));
    }

    /**
     * The privileged ops are official-only: a non-official plugin gets an in-band FORBIDDEN
     * and NOTHING is forwarded — not even when the bridge would be reachable.
     */
    @Test
    void privilegedOpsAreForbiddenForNonOfficialPluginsAndNeverForwarded() throws Exception {
        PluginKioskService service = serviceAgainstBridge(false);

        for (String method : List.of("kiosk_eval", "kiosk_inject")) {
            Map<String, Object> result = service.invoke(PLUGIN_ID, method,
                    Map.of("script", "document.title", "name", "x", "css", ".x{}"));
            assertEquals(Boolean.FALSE, result.get("success"), method);
            assertEquals("FORBIDDEN", result.get("code"), method);
        }
        assertNull(receivedBody, "a FORBIDDEN call must never reach the bridge");

        // Authorization precedes availability: FORBIDDEN even with no desktop shell attached.
        PluginKioskService shellLess = new PluginKioskService(null, id -> false);
        for (String method : List.of("kiosk_eval", "kiosk_inject")) {
            assertEquals("FORBIDDEN", shellLess.invoke(PLUGIN_ID, method, Map.of()).get("code"), method);
        }
    }

    /** The same privileged ops ARE forwarded (with the forced id) for an official plugin. */
    @Test
    void privilegedOpsAreForwardedForOfficialPlugins() throws Exception {
        PluginKioskService service = serviceAgainstBridge(true);

        assertEquals(Boolean.TRUE, service.invoke(PLUGIN_ID, "kiosk_eval",
                Map.of("script", "1+1")).get("success"));
        assertTrue(receivedBody.contains("\"method\":\"kiosk_eval\""));
        assertTrue(receivedBody.contains("\"id\":\"" + PLUGIN_ID + "\""));

        assertEquals(Boolean.TRUE, service.invoke(PLUGIN_ID, "kiosk_inject",
                Map.of("name", "badge", "css", ".badge{}")).get("success"));
        assertTrue(receivedBody.contains("\"method\":\"kiosk_inject\""));
        assertTrue(receivedBody.contains("\"name\":\"badge\""));
    }

    /** Everything else stays available to a non-official plugin for its own kiosk. */
    @Test
    void nonPrivilegedOpsAreForwardedForNonOfficialPlugins() throws Exception {
        PluginKioskService service = serviceAgainstBridge(false);

        for (String method : List.of("kiosk_close", "kiosk_status", "kiosk_remove_inject", "kiosk_set_zoom")) {
            Map<String, Object> result = service.invoke(PLUGIN_ID, method, Map.of());
            assertEquals(Boolean.TRUE, result.get("success"), method);
        }
    }

    /**
     * {@code kiosk_open} is privileged exactly when its params carry a non-empty {@code inject}
     * array: the shell installs those scripts on every page load, so it is a batched
     * {@code kiosk_inject} and must not bypass the official-only gate through the open op.
     */
    @Test
    void kioskOpenWithInjectIsForbiddenForNonOfficialPluginsAndNeverForwarded() throws Exception {
        PluginKioskService service = serviceAgainstBridge(false);

        Map<String, Object> result = service.invoke(PLUGIN_ID, "kiosk_open", Map.of(
                "url", "https://example.com",
                "inject", List.of(Map.of("name", "badge", "css", ".badge{}", "script", "SECRET-SCRIPT"))));
        assertEquals(Boolean.FALSE, result.get("success"));
        assertEquals("FORBIDDEN", result.get("code"));
        assertNull(receivedBody, "a FORBIDDEN kiosk_open(inject) must never reach the bridge");

        // Authorization precedes availability: FORBIDDEN even with no desktop shell attached.
        PluginKioskService shellLess = new PluginKioskService(null, id -> false);
        assertEquals("FORBIDDEN", shellLess.invoke(PLUGIN_ID, "kiosk_open", Map.of(
                "url", "https://example.com",
                "inject", List.of(Map.of("name", "badge", "css", ".badge{}")))).get("code"));
    }

    /** A non-official plugin may still kiosk_open WITHOUT injections (or with an empty list). */
    @Test
    void kioskOpenWithoutInjectStaysAvailableForNonOfficialPlugins() throws Exception {
        PluginKioskService service = serviceAgainstBridge(false);

        assertEquals(Boolean.TRUE, service.invoke(PLUGIN_ID, "kiosk_open",
                Map.of("url", "https://example.com")).get("success"));
        assertTrue(receivedBody.contains("\"method\":\"kiosk_open\""));

        assertEquals(Boolean.TRUE, service.invoke(PLUGIN_ID, "kiosk_open",
                Map.of("url", "https://example.com", "inject", List.of())).get("success"));
    }

    /** An official plugin's kiosk_open.inject IS forwarded (with the forced id). */
    @Test
    void kioskOpenWithInjectIsForwardedForOfficialPlugins() throws Exception {
        PluginKioskService service = serviceAgainstBridge(true);

        Map<String, Object> result = service.invoke(PLUGIN_ID, "kiosk_open", Map.of(
                "url", "https://example.com",
                "inject", List.of(Map.of("name", "badge", "css", ".badge{}"))));
        assertEquals(Boolean.TRUE, result.get("success"));
        assertTrue(receivedBody.contains("\"method\":\"kiosk_open\""));
        assertTrue(receivedBody.contains("\"inject\":[{"));
        assertTrue(receivedBody.contains("\"id\":\"" + PLUGIN_ID + "\""));
    }

    @Test
    void desktopUnavailableReturnsAStructuredTypedResultInsteadOfThrowing() {
        // No bridge configured: backend started without the Electron shell. (The privileged
        // ops answer FORBIDDEN before availability — see the privilege test above.)
        PluginKioskService service = new PluginKioskService((BrowserBridgeClient) null);

        for (String method : NON_PRIVILEGED) {
            Map<String, Object> result = service.invoke(PLUGIN_ID, method, Map.of());
            assertEquals(Boolean.FALSE, result.get("success"), method);
            assertEquals("DESKTOP_UNAVAILABLE", result.get("code"), method);
            assertTrue(String.valueOf(result.get("summary")).contains("desktop app"), method);
        }
    }

    @Test
    void kioskOpenAndNavigateRequireAnAbsoluteHttpOrHttpsUrl() throws Exception {
        PluginKioskService service = serviceAgainstBridge();

        for (String method : List.of("kiosk_open", "kiosk_navigate")) {
            for (Object bad : new Object[] {null, "", "//example.com/x", "ftp://example.com",
                    "file:///etc/passwd", "https://", 42}) {
                Map<String, Object> params = new LinkedHashMap<>();
                if (bad != null) params.put("url", bad);
                Map<String, Object> result = service.invoke(PLUGIN_ID, method, params);
                assertEquals(Boolean.FALSE, result.get("success"), method + " " + bad);
                assertEquals("INVALID_PARAMS", result.get("code"), method + " " + bad);
            }
            assertNull(receivedBody, "an invalid url must never reach the bridge");
        }

        for (String method : List.of("kiosk_open", "kiosk_navigate")) {
            for (String good : List.of("https://grafana.example.com/d/dashboard",
                    "http://127.0.0.1:8080/panel", "HTTPS://EXAMPLE.COM/DASH")) {
                Map<String, Object> result = service.invoke(PLUGIN_ID, method, Map.of("url", good));
                assertEquals(Boolean.TRUE, result.get("success"), method + " " + good);
            }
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

    /**
     * THE central secrecy assertion: no log event, at any level, ever carries the login
     * password, an eval script or injected css/script content (values are never logged —
     * only the param KEYS are).
     */
    @Test
    void passwordsAndScriptContentNeverAppearInAnyLogEvent() throws Exception {
        PluginKioskService service = serviceAgainstBridge(true);
        Logger logger = (Logger) LoggerFactory.getLogger(PluginKioskService.class);
        ListAppender<ILoggingEvent> events = new ListAppender<>();
        events.start();
        logger.addAppender(events);
        logger.setLevel(Level.TRACE);
        try {
            service.invoke(PLUGIN_ID, "kiosk_open", Map.of(
                    "url", "https://example.com",
                    "login", Map.of("user", "kiosk", "password", "s3cret-value"),
                    "inject", Map.of("name", "badge", "css", "SECRET-CSS-RULES", "script", "SECRET-SCRIPT")));
            service.invoke(PLUGIN_ID, "kiosk_eval", Map.of("script", "SECRET-EVAL-SCRIPT"));
            // Also exercise the bridge-failure path: error text must stay out of the log too.
            bridge.stop(0);
            bridge = null;
            service.invoke(PLUGIN_ID, "kiosk_reload", Map.of("reason", "crash"));
        } finally {
            logger.detachAppender(events);
            logger.setLevel(null);
        }
        assertTrue(events.list.size() >= 4, "the broker must have logged something to assert on");
        for (ILoggingEvent event : events.list) {
            StringBuilder rendered = new StringBuilder(event.getFormattedMessage());
            for (Object arg : event.getArgumentArray()) rendered.append(' ').append(arg);
            String line = rendered.toString();
            assertFalse(line.contains("s3cret-value"), "password leaked via: " + line);
            for (String script : List.of("SECRET-CSS-RULES", "SECRET-SCRIPT", "SECRET-EVAL-SCRIPT")) {
                assertFalse(line.contains(script), "script content leaked via: " + line);
            }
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
