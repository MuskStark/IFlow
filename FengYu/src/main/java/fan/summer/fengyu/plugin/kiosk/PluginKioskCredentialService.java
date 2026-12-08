package fan.summer.fengyu.plugin.kiosk;

import org.springframework.boot.web.server.context.WebServerInitializedEvent;
import org.springframework.context.ApplicationListener;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Provisions the per-plugin kiosk broker access injected into a plugin Worker's environment
 * ({@code PluginRuntimeEnvironmentService.environmentFor()}): the scoped credential
 * {@link PluginKioskProtocol#TOKEN_ENV} and the loopback endpoint {@link
 * PluginKioskProtocol#ENDPOINT_ENV} ({@code POST /api/plugin-runtime/{id}/kiosk}, see
 * {@link PluginKioskController}). It also verifies the credential a worker presents on that
 * endpoint.
 *
 * <p>Plugin workers never receive the app launch token or the Electron bridge token. The
 * worker replays its scoped credential in the {@link PluginKioskProtocol#TOKEN_HEADER};
 * verification hashes both sides and compares with {@link MessageDigest#isEqual}
 * (constant-time, mirroring {@code TokenAuthFilter} and the workflow-webhook secret).
 *
 * <p><b>Lifetime.</b> Credentials live in memory for the backend process's lifetime and are
 * stable across worker respawns within one backend run (the plaintext is retained because the
 * host must re-inject it into the environment on every worker respawn). Workers are children
 * of the backend — after a backend restart every worker is spawned fresh and receives the
 * newly minted credential, so no persistence is needed. A credential authorizes exactly its
 * own plugin id: the map is keyed by plugin id and verification requires both the id and the
 * digest to match, so plugin A's credential cannot drive plugin B's kiosk endpoint.
 *
 * <p>The bound port is captured from {@link WebServerInitializedEvent} (same pattern as
 * {@code PortAnnouncer}): the backend falls back to an OS-assigned port when the default is
 * taken, and a worker must not have to guess.
 */
@Service
public class PluginKioskCredentialService implements ApplicationListener<WebServerInitializedEvent> {

    private static final int TOKEN_BYTES = 32;

    private final Map<String, String> credentials = new ConcurrentHashMap<>();
    private final SecureRandom random = new SecureRandom();
    /** Actual loopback port once the embedded web server is up; 0 before that. */
    private volatile int boundPort = 0;

    @Override
    public void onApplicationEvent(WebServerInitializedEvent event) {
        this.boundPort = event.getWebServer().getPort();
    }

    /**
     * The stable kiosk credential for {@code pluginId}, minted on first request. The plaintext
     * crosses the process boundary only via the worker env injection, never in a response.
     */
    public String credentialFor(String pluginId) {
        return credentials.computeIfAbsent(pluginId, id -> {
            byte[] token = new byte[TOKEN_BYTES];
            random.nextBytes(token);
            return Base64.getUrlEncoder().withoutPadding().encodeToString(token);
        });
    }

    /** Verify a presented header credential for {@code pluginId}. Never throws. */
    public boolean authenticate(String pluginId, String presented) {
        if (pluginId == null || pluginId.isBlank() || presented == null || presented.isBlank()) {
            return false;
        }
        String registered = credentials.get(pluginId);
        if (registered == null) {
            // Unknown plugin id (worker never spawned): still burn one digest comparison so
            // response timing does not reveal whether the plugin is known.
            MessageDigest.isEqual(DUMMY_DIGEST, sha256(presented));
            return false;
        }
        return MessageDigest.isEqual(sha256(registered), sha256(presented));
    }

    /** The full loopback broker endpoint a worker should POST its kiosk ops to. */
    public String endpointFor(String pluginId) {
        int port = boundPort > 0 ? boundPort : PluginKioskProtocol.DEFAULT_PORT;
        return "http://127.0.0.1:" + port + "/api/plugin-runtime/" + pluginId + "/kiosk";
    }

    /** Never matched against anything; only evens out the unknown-plugin timing path above. */
    private static final byte[] DUMMY_DIGEST = sha256("kiosk-credential-unavailable");

    private static byte[] sha256(String value) {
        try {
            return MessageDigest.getInstance("SHA-256")
                    .digest(value.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA-256 unavailable", impossible);
        }
    }
}
