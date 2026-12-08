package fan.summer.fengyu.plugin.kiosk;

import fan.summer.fengyu.plugin.market.PluginManifest;
import fan.summer.fengyu.plugin.runtime.PluginRuntimeEnvironmentService;
import fan.summer.fengyu.setup.DataSourceConfigService;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The worker-environment injection half of the broker contract: the per-plugin kiosk credential
 * is injected as {@link PluginKioskProtocol#TOKEN_ENV} for EVERY worker (independent of the
 * database permission branch), is stable across worker respawns, and is distinct per plugin.
 */
class PluginKioskEnvironmentInjectionTest {

    @TempDir Path temp;

    @Test
    void everyWorkerReceivesAStablePerPluginKioskCredentialAndEndpoint() {
        DataSourceConfigService dataSources = new DataSourceConfigService(temp.resolve("host").toString());
        PluginKioskCredentialService credentials = new PluginKioskCredentialService();
        PluginRuntimeEnvironmentService service = new PluginRuntimeEnvironmentService(
                dataSources, temp.resolve("plugin-data").toString(), null, credentials);

        // No database permission: the early-return branch must still carry the kiosk access.
        Map<String, String> first = service.environmentFor(manifest("fan.summer.webkiosk", List.of()));
        Map<String, String> respawn = service.environmentFor(manifest("fan.summer.webkiosk", List.of()));
        Map<String, String> other = service.environmentFor(manifest("fan.summer.excel", List.of()));

        String token = first.get(PluginKioskProtocol.TOKEN_ENV);
        assertTrue(token != null && !token.isBlank(), "kiosk token injected");
        assertEquals(token, respawn.get(PluginKioskProtocol.TOKEN_ENV),
                "stable across worker respawns within one backend run");
        assertNotEquals(token, other.get(PluginKioskProtocol.TOKEN_ENV), "per-plugin credential");
        // The injected value must authenticate against the same credential service.
        assertTrue(credentials.authenticate("fan.summer.webkiosk", token));
        assertFalse(credentials.authenticate("fan.summer.excel", token));

        // Endpoint: loopback, the plugin's own path, the documented default port in unit tests
        // (no web server fired the WebServerInitializedEvent here).
        String endpoint = first.get(PluginKioskProtocol.ENDPOINT_ENV);
        assertEquals("http://127.0.0.1:" + PluginKioskProtocol.DEFAULT_PORT
                + "/api/plugin-runtime/fan.summer.webkiosk/kiosk", endpoint);
        assertEquals(endpoint, respawn.get(PluginKioskProtocol.ENDPOINT_ENV));
        assertTrue(other.get(PluginKioskProtocol.ENDPOINT_ENV)
                .endsWith("/api/plugin-runtime/fan.summer.excel/kiosk"));
    }

    @Test
    void withoutTheCredentialServiceTheEnvironmentStaysFreeOfKioskEntries() {
        DataSourceConfigService dataSources = new DataSourceConfigService(temp.resolve("host").toString());
        PluginRuntimeEnvironmentService service = new PluginRuntimeEnvironmentService(
                dataSources, temp.resolve("plugin-data").toString());

        Map<String, String> env = service.environmentFor(manifest("fan.summer.webkiosk", List.of()));
        assertFalse(env.containsKey(PluginKioskProtocol.TOKEN_ENV));
        assertFalse(env.containsKey(PluginKioskProtocol.ENDPOINT_ENV));
    }

    private static PluginManifest manifest(String id, List<String> permissions) {
        return new PluginManifest(2, id, "Test", "Test", "1.0.0", "FengYu", "email", "net",
            new PluginManifest.Ui("ui/index.html"),
            new PluginManifest.Backend(60L),
            permissions, null, true, null, List.of(), null, null);
    }
}
