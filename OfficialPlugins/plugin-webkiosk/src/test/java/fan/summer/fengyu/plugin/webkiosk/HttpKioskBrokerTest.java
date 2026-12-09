package fan.summer.fengyu.plugin.webkiosk;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Pins the wire contract of the production broker against a local loopback HTTP stub: the
 * {@code {method, params}} envelope, the {@code X-Kiosk-Token} credential header, answer parsing,
 * and the mapping of the broker's {@code DESKTOP_UNAVAILABLE}/{@code BRIDGE_UNAVAILABLE} codes to
 * {@code desktopUnavailable}. The password appears only inside a {@code kiosk_open} payload and
 * never in any thrown message.
 */
class HttpKioskBrokerTest {

    private HttpServer server;
    private final AtomicReference<String> responseBody = new AtomicReference<>("{}");
    private final AtomicReference<Integer> responseStatus = new AtomicReference<>(200);
    private final AtomicReference<String> credentialHeader = new AtomicReference<>(null);
    private final CopyOnWriteArrayList<String> bodies = new CopyOnWriteArrayList<>();

    private HttpKioskBroker start() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            credentialHeader.set(exchange.getRequestHeaders().getFirst("X-Kiosk-Token"));
            try (InputStream in = exchange.getRequestBody()) {
                bodies.add(new String(in.readAllBytes(), StandardCharsets.UTF_8));
            }
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            byte[] payload = responseBody.get().getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(responseStatus.get(), payload.length);
            exchange.getResponseBody().write(payload);
            exchange.close();
        });
        server.start();
        return new HttpKioskBroker(URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/kiosk"),
                () -> "secret-broker-token");
    }

    @AfterEach
    void stop() {
        if (server != null) {
            server.stop(0);
        }
    }

    private static OpenRequest openRequest() {
        return new OpenRequest("fan.summer.webkiosk", "https://dash.example.com/screen",
                new OpenRequest.Limits(2048, 500_000, 120, 20, 90), true,
                new OpenRequest.Login(true, "alice", "top-secret", "#user", null, "", "login"));
    }

    /**
     * The production worker reads its endpoint and credential from the environment the HOST
     * injects (host-side {@code PluginKioskProtocol.TOKEN_ENV/ENDPOINT_ENV}). A rename on either
     * side of the process boundary cannot be caught by an integration test, so the exact names
     * are pinned here — drift means every worker kiosk call fails with a 401 in the field.
     */
    @Test
    void environmentVariableNamesMatchTheHostInjectedContract() {
        assertEquals("FENGYU_KIOSK_BROKER_TOKEN", HttpKioskBroker.ENV_TOKEN);
        assertEquals("FENGYU_KIOSK_BROKER_URL", HttpKioskBroker.ENV_ENDPOINT);
    }

    @Test
    void openSendsTheFixedBridgeEnvelopeAndParsesTheStateAnswer() throws Exception {
        HttpKioskBroker broker = start();
        responseBody.set("{\"success\":true,\"summary\":\"kiosk is running\",\"state\":\"running\","
                + "\"url\":\"https://dash.example.com/screen\",\"title\":\"Dash\",\"loggedIn\":\"yes\","
                + "\"reloadCount\":0,\"heapUsedMb\":120,\"nodes\":50000,\"zoomFactor\":1.5}");

        KioskRuntime answer = broker.open(openRequest());

        assertTrue(answer.success());
        assertEquals("running", answer.state());
        assertEquals("Dash", answer.title());
        assertEquals("yes", answer.loggedIn());
        assertEquals(120, answer.heapUsedMb());
        assertEquals(50_000, answer.nodes());
        assertEquals(1.5, answer.zoomFactor(), 1e-9);

        String sent = bodies.get(0);
        assertTrue(sent.contains("\"method\":\"kiosk_open\""), "body was: " + sent);
        int paramsAt = sent.indexOf("\"params\":{");
        assertTrue(paramsAt > 0, "body was: " + sent);
        String params = sent.substring(paramsAt);
        assertTrue(params.contains("\"id\":\"fan.summer.webkiosk\""));
        assertTrue(params.contains("\"limits\":{\"heapLimitMb\":2048,\"nodeLimit\":500000,"
                + "\"maxSessionMinutes\":120,\"checkIntervalSeconds\":20,\"minReloadIntervalSeconds\":90}"));
        assertTrue(params.contains("\"autoRelaunch\":true"));
        // Gson omits null members: an empty selector is simply absent from the login object.
        int loginAt = params.indexOf("\"login\":{");
        assertTrue(loginAt > 0, "body was: " + sent);
        String login = params.substring(loginAt, params.indexOf('}', loginAt) + 1);
        assertTrue(login.contains("\"enabled\":true") && login.contains("\"username\":\"alice\"")
                && login.contains("\"password\":\"top-secret\"") && login.contains("\"userSelector\":\"#user\"")
                && login.contains("\"urlPattern\":\"login\""), "body was: " + sent);
        assertFalse(login.contains("passwordSelector"), "empty selectors stay absent; body was: " + sent);
    }

    @Test
    void closeStatusAndReloadSendTheirMinimalParams() throws Exception {
        HttpKioskBroker broker = start();
        responseBody.set("{\"success\":true,\"state\":\"stopped\"}");

        broker.close("fan.summer.webkiosk");
        broker.status("fan.summer.webkiosk");
        broker.reload("fan.summer.webkiosk", "  ");

        assertTrue(bodies.get(0).contains("\"method\":\"kiosk_close\""), bodies.get(0));
        assertTrue(bodies.get(0).contains("\"id\":\"fan.summer.webkiosk\""));
        assertTrue(bodies.get(1).contains("\"method\":\"kiosk_status\""), bodies.get(1));
        String reload = bodies.get(2);
        assertTrue(reload.contains("\"method\":\"kiosk_reload\""), reload);
        assertTrue(reload.contains("\"reason\":\"manual\""), "a blank reason becomes manual");
    }

    @Test
    void theCredentialTravelsOnlyInTheHeader() throws Exception {
        HttpKioskBroker broker = start();
        responseBody.set("{\"success\":true,\"state\":\"stopped\"}");

        broker.status("fan.summer.webkiosk");

        assertEquals("secret-broker-token", credentialHeader.get());
        assertFalse(bodies.get(0).contains("secret-broker-token"), "the token must not ride in the body");
    }

    @Test
    void missingShellOutcomesMapToDesktopUnavailable() throws Exception {
        HttpKioskBroker broker = start();

        // Structured broker answers (HTTP 200 + code).
        for (String code : new String[] { "DESKTOP_UNAVAILABLE", "BRIDGE_UNAVAILABLE" }) {
            responseBody.set("{\"success\":false,\"code\":\"" + code + "\",\"summary\":\"shell offline\"}");
            KioskBrokerException e = assertThrows(KioskBrokerException.class,
                    () -> broker.status("fan.summer.webkiosk"), code);
            assertTrue(e.desktopUnavailable(), code + " means the shell is gone");
        }

        responseStatus.set(503);
        KioskBrokerException unavailable = assertThrows(KioskBrokerException.class,
                () -> broker.status("fan.summer.webkiosk"));
        assertTrue(unavailable.desktopUnavailable());

        // A connection refused (nothing listening) means the same. Point at a dead port.
        HttpKioskBroker dark = new HttpKioskBroker(URI.create("http://127.0.0.1:1/kiosk"), () -> null);
        KioskBrokerException unreachable = assertThrows(KioskBrokerException.class,
                () -> dark.open(openRequest()));
        assertTrue(unreachable.desktopUnavailable());
    }

    @Test
    void aFailedOpRaisesABrokerExceptionWithTheBackendSummary() throws Exception {
        HttpKioskBroker broker = start();
        responseBody.set("{\"success\":false,\"code\":\"INVALID_PARAMS\",\"summary\":\"url must be an absolute http(s) URL\"}");

        KioskBrokerException e = assertThrows(KioskBrokerException.class,
                () -> broker.open(openRequest()));

        assertFalse(e.desktopUnavailable());
        assertTrue(e.getMessage().contains("url must be an absolute http(s) URL"));
        // The password rode in the request, but it never comes back in the exception message.
        assertFalse(e.getMessage().contains("top-secret"));
    }

    @Test
    void authAndRoutingFailuresAreNotDesktopUnavailable() throws Exception {
        HttpKioskBroker broker = start();

        responseStatus.set(401);
        KioskBrokerException rejected = assertThrows(KioskBrokerException.class,
                () -> broker.status("fan.summer.webkiosk"));
        assertFalse(rejected.desktopUnavailable(), "a bad credential is a configuration problem, not a missing shell");

        responseStatus.set(404);
        KioskBrokerException missing = assertThrows(KioskBrokerException.class,
                () -> broker.status("fan.summer.webkiosk"));
        assertFalse(missing.desktopUnavailable());
    }

    @Test
    void anUnreadableAnswerIsABrokerFailureNotACrash() throws Exception {
        HttpKioskBroker broker = start();
        responseBody.set("<html>proxy error</html>");

        KioskBrokerException e = assertThrows(KioskBrokerException.class,
                () -> broker.status("fan.summer.webkiosk"));

        assertFalse(e.desktopUnavailable());
    }

    @Test
    void answerDefaultsAreDefensive() throws Exception {
        HttpKioskBroker broker = start();
        responseBody.set("{\"success\":true}");

        KioskRuntime answer = broker.status("fan.summer.webkiosk");

        assertEquals(KioskRuntime.STATE_STOPPED, answer.state());
        assertNull(answer.url());
        assertNull(answer.title());
        assertEquals(KioskRuntime.LOGGED_IN_UNKNOWN, answer.loggedIn());
        assertEquals(0, answer.reloadCount());
        assertEquals(0, answer.heapUsedMb());
        assertEquals(0, answer.nodes());
        assertEquals(1.0, answer.zoomFactor(), 1e-9, "an older shell without the additive field reports 100 %");
        assertNull(answer.lastError());
    }

    @Test
    void aGarbageZoomFactorFallsBackToOneHundredPercent() throws Exception {
        HttpKioskBroker broker = start();
        responseBody.set("{\"success\":true,\"state\":\"running\",\"zoomFactor\":\"not-a-number\"}");

        KioskRuntime answer = broker.status("fan.summer.webkiosk");

        assertEquals(1.0, answer.zoomFactor(), 1e-9);
    }
}
