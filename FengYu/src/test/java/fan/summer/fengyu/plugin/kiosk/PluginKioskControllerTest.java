package fan.summer.fengyu.plugin.kiosk;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.mock.web.MockHttpServletRequest;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Controller-level auth tests with the bridge faked by a local {@code HttpServer}: a wrong or
 * absent scoped credential is rejected before the body is even read, the credential is bound to
 * the plugin id in the path, and business outcomes ride HTTP 200 with the structured envelope.
 */
class PluginKioskControllerTest {

    private static final String PLUGIN_ID = "fan.summer.webkiosk";
    private static final String MANIFEST_JSON = """
        {"schemaVersion":2,"id":"%s","name":"K","description":"t","version":"1.0.0",
         "author":"t","icon":"t","category":"OTHER","ui":{"entry":"ui/index.html"},
         "backend":{"callTimeoutSeconds":60},"permissions":[],"official":true,"aiTools":[]}
        """;

    @TempDir Path pluginsRoot;

    private com.sun.net.httpserver.HttpServer bridge;
    private PluginKioskCredentialService credentials;
    private PluginKioskController controller;
    private String receivedBody;

    @BeforeEach
    void setUp() throws Exception {
        Path dir = Files.createDirectories(pluginsRoot.resolve(PLUGIN_ID));
        Files.writeString(dir.resolve("manifest.json"), MANIFEST_JSON.formatted(PLUGIN_ID));
        credentials = new PluginKioskCredentialService();
        bridge = com.sun.net.httpserver.HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        bridge.createContext("/invoke", exchange -> {
            receivedBody = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            byte[] out = "{\"success\":true,\"summary\":\"ok\"}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, out.length);
            try (var os = exchange.getResponseBody()) { os.write(out); }
        });
        bridge.start();
        PluginKioskService kiosk = new PluginKioskService(
                new fan.summer.fengyu.ai.tools.BrowserBridgeClient(
                        bridge.getAddress().getPort(), "bridge-secret"));
        controller = new PluginKioskController(credentials, kiosk,
                new fan.summer.fengyu.plugin.market.PluginPackageService(pluginsRoot.toString()));
    }

    @AfterEach
    void tearDown() {
        bridge.stop(0);
    }

    private MockHttpServletRequest post(String pluginId, String token, String body) {
        var request = new MockHttpServletRequest("POST", "/api/plugin-runtime/" + pluginId + "/kiosk");
        if (token != null) request.addHeader(PluginKioskProtocol.TOKEN_HEADER, token);
        request.setContentType("application/json");
        request.setCharacterEncoding("UTF-8");
        if (body != null) request.setContent(body.getBytes(StandardCharsets.UTF_8));
        return request;
    }

    @Test
    void correctCredentialReachesTheBrokerAndForwardsTheForcedId() throws Exception {
        String token = credentials.credentialFor(PLUGIN_ID);

        var result = controller.invoke(PLUGIN_ID, token,
                post(PLUGIN_ID, token,
                        "{\"method\":\"kiosk_open\",\"params\":{\"url\":\"https://example.com\"}}")).getBody();

        assertEquals(Boolean.TRUE, result.get("success"));
        assertTrue(receivedBody.contains("\"method\":\"kiosk_open\""));
        assertTrue(receivedBody.contains("\"id\":\"" + PLUGIN_ID + "\""));
    }

    @Test
    void absentCredentialIsRejectedBeforeTheBodyIsRead() throws Exception {
        var result = controller.invoke(PLUGIN_ID, null, post(PLUGIN_ID, null,
                "{\"method\":\"kiosk_open\",\"params\":{\"url\":\"https://example.com\"}}"));

        assertEquals(401, result.getStatusCode().value());
        assertEquals("UNAUTHORIZED", result.getBody().get("code"));
        assertNull(receivedBody, "no bridge call may happen for an unauthenticated request");
    }

    @Test
    void wrongCredentialIsRejected() throws Exception {
        credentials.credentialFor("fan.summer.excel"); // some other plugin's credential exists

        var result = controller.invoke(PLUGIN_ID, "not-the-token", post(PLUGIN_ID, "not-the-token",
                "{\"method\":\"kiosk_status\",\"params\":{}}"));

        assertEquals(401, result.getStatusCode().value());
        assertEquals("UNAUTHORIZED", result.getBody().get("code"));
        assertNull(receivedBody);
    }

    /** Credential is bound to the plugin id: another plugin's valid token is still rejected. */
    @Test
    void credentialOfAnotherPluginDoesNotAuthorizeThisPath() throws Exception {
        String excelToken = credentials.credentialFor("fan.summer.excel");

        var result = controller.invoke(PLUGIN_ID, excelToken, post(PLUGIN_ID, excelToken,
                "{\"method\":\"kiosk_status\",\"params\":{}}"));

        assertEquals(401, result.getStatusCode().value());
        assertEquals("UNAUTHORIZED", result.getBody().get("code"));
        assertNull(receivedBody);
    }

    /**
     * A plugin whose credential exists but whose package is gone (spawned once, then
     * uninstalled) is answered 404 — the scoped credential alone is not enough.
     */
    @Test
    void unknownPluginPathIs404EvenWithItsOwnValidCredential() throws Exception {
        String ghostToken = credentials.credentialFor("fan.summer.ghost");

        var result = controller.invoke("fan.summer.ghost", ghostToken,
                post("fan.summer.ghost", ghostToken, "{\"method\":\"kiosk_status\",\"params\":{}}"));

        assertEquals(404, result.getStatusCode().value());
        assertEquals("PLUGIN_UNAVAILABLE", result.getBody().get("code"));
        assertNull(receivedBody);
    }

    @Test
    void brokerBusinessFailuresAnswerHttp200WithTheStructuredEnvelope() throws Exception {
        String token = credentials.credentialFor(PLUGIN_ID);

        var result = controller.invoke(PLUGIN_ID, token, post(PLUGIN_ID, token,
                "{\"method\":\"browser_navigate\",\"params\":{\"url\":\"https://example.com\"}}"));

        assertEquals(200, result.getStatusCode().value());
        assertEquals(Boolean.FALSE, result.getBody().get("success"));
        assertEquals("INVALID_METHOD", result.getBody().get("code"));
    }

    /** Malformed JSON answers the broker envelope (200) instead of a raw 400 exception page. */
    @Test
    void malformedBodyAnswersAStructuredInvalidParamsEnvelope() throws Exception {
        String token = credentials.credentialFor(PLUGIN_ID);

        var result = controller.invoke(PLUGIN_ID, token, post(PLUGIN_ID, token, "not-json"));

        assertEquals(200, result.getStatusCode().value());
        assertEquals(Boolean.FALSE, result.getBody().get("success"));
        assertEquals("INVALID_PARAMS", result.getBody().get("code"));
    }

    /** Oversized bodies are refused on the bounded stream, in the structured envelope shape. */
    @Test
    void oversizedBodyIsRefusedWithTheStructuredEnvelope() throws Exception {
        String token = credentials.credentialFor(PLUGIN_ID);
        String huge = "{\"method\":\"kiosk_open\",\"params\":{\"url\":\"https://example.com\",\"blob\":\""
                + "x".repeat(PluginKioskController.MAX_PAYLOAD_BYTES + 1) + "\"}}";

        var result = controller.invoke(PLUGIN_ID, token, post(PLUGIN_ID, token, huge));

        assertEquals(200, result.getStatusCode().value());
        assertEquals(Boolean.FALSE, result.getBody().get("success"));
        assertEquals("INVALID_PARAMS", result.getBody().get("code"));
    }

    /** Disabled plugin (marker file) must not be driven even with a still-valid credential. */
    @Test
    void disabledPluginIsRejected() throws Exception {
        String token = credentials.credentialFor(PLUGIN_ID);
        Files.writeString(pluginsRoot.resolve(PLUGIN_ID).resolve(".disabled"), "");

        var result = controller.invoke(PLUGIN_ID, token, post(PLUGIN_ID, token,
                "{\"method\":\"kiosk_status\",\"params\":{}}"));

        assertEquals(404, result.getStatusCode().value());
        assertEquals("PLUGIN_UNAVAILABLE", result.getBody().get("code"));
        assertNull(receivedBody);
    }
}
