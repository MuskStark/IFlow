package fan.summer.fengyu.plugin.kiosk;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Scoped-credential minting and verification for the plugin kiosk broker. */
class PluginKioskCredentialServiceTest {

    private final PluginKioskCredentialService service = new PluginKioskCredentialService();

    @Test
    void credentialIsStableAcrossWorkerRespawnsAndDistinctPerPlugin() {
        String first = service.credentialFor("fan.summer.webkiosk");
        String respawn = service.credentialFor("fan.summer.webkiosk");
        String otherPlugin = service.credentialFor("fan.summer.excel");

        assertEquals(first, respawn, "worker respawn re-injects the same credential");
        assertNotEquals(first, otherPlugin, "each plugin gets its own credential");
        assertTrue(first.length() >= 32, "high-entropy token, not a guessable id");
    }

    @Test
    void authenticatesOnlyTheOwningPluginWithTheExactCredential() {
        String webkioskToken = service.credentialFor("fan.summer.webkiosk");
        String excelToken = service.credentialFor("fan.summer.excel");

        assertTrue(service.authenticate("fan.summer.webkiosk", webkioskToken));
        // Plugin A's credential must not open plugin B's endpoint (and vice versa).
        assertFalse(service.authenticate("fan.summer.excel", webkioskToken));
        assertFalse(service.authenticate("fan.summer.webkiosk", excelToken));
    }

    @Test
    void wrongAbsentOrBlankCredentialsAreRejected() {
        String token = service.credentialFor("fan.summer.webkiosk");

        assertFalse(service.authenticate("fan.summer.webkiosk", token + "x"));
        assertFalse(service.authenticate("fan.summer.webkiosk", null));
        assertFalse(service.authenticate("fan.summer.webkiosk", ""));
        assertFalse(service.authenticate("fan.summer.webkiosk", "   "));
        // The plugin id is part of the verification — no id, no access.
        assertFalse(service.authenticate(null, token));
        assertFalse(service.authenticate("", token));
    }

    @Test
    void unknownPluginIdIsRejectedWithoutThrowing() {
        assertFalse(service.authenticate("fan.summer.neverSpawned", "anything"));
    }

    /** The endpoint port comes from the actual bound web server (dynamic fallback port). */
    @Test
    void endpointTracksThePortCapturedFromTheWebServerEvent() {
        assertEquals("http://127.0.0.1:" + PluginKioskProtocol.DEFAULT_PORT
                + "/api/plugin-runtime/fan.summer.webkiosk/kiosk",
                service.endpointFor("fan.summer.webkiosk"), "default before the event fires");

        org.springframework.boot.web.server.WebServer server =
                org.mockito.Mockito.mock(org.springframework.boot.web.server.WebServer.class);
        org.mockito.Mockito.when(server.getPort()).thenReturn(25001);
        service.onApplicationEvent(new org.springframework.boot.web.server.servlet.context
                .ServletWebServerInitializedEvent(server,
                        org.mockito.Mockito.mock(org.springframework.boot.web.server.servlet.context
                                .ServletWebServerApplicationContext.class)));

        assertEquals("http://127.0.0.1:25001/api/plugin-runtime/fan.summer.webkiosk/kiosk",
                service.endpointFor("fan.summer.webkiosk"));
    }
}
