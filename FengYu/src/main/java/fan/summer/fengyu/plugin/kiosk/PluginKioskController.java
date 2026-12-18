package fan.summer.fengyu.plugin.kiosk;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import fan.summer.fengyu.plugin.market.PluginPackageService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Loopback REST surface through which a plugin Worker drives its own kiosk window:
 *
 * <pre>POST /api/plugin-runtime/{pluginId}/kiosk
 * X-Kiosk-Token: &lt;per-plugin scoped credential from FENGYU_KIOSK_BROKER_TOKEN&gt;
 * {"method": "kiosk_open|kiosk_close|kiosk_status|kiosk_reload|kiosk_navigate|kiosk_eval|
 *             kiosk_inject|kiosk_remove_inject|kiosk_set_zoom", "params": {...}}</pre>
 *
 * <p>Auth model: the {@code X-FengYu-Token} launch token deliberately does NOT protect this
 * path ({@code TokenAuthFilter} exempts the exact POST shape) because workers never hold the
 * launch token. Instead every request must present the per-plugin scoped credential the host
 * injected into that worker's environment ({@link PluginKioskProtocol#TOKEN_ENV}); it is
 * verified here, plugin-id-bound, BEFORE the body is read or parsed. The Electron bridge token
 * stays inside the backend: the controller delegates to {@link PluginKioskService}, which owns
 * the bridge client.
 *
 * <p>Business outcomes (including broker-level failures such as {@code DESKTOP_UNAVAILABLE})
 * answer HTTP 200 with the structured envelope {@code {success, code, summary, ...}} — the
 * same convention as the Electron bridge itself. Auth and routing failures use 401/404.
 */
@RestController
public class PluginKioskController {
    private static final Logger log = LoggerFactory.getLogger(PluginKioskController.class);

    /**
     * Generous for a kiosk request (url + limits + login) yet bounds a hostile local caller.
     * Sized so one shell-side injection/eval item of up to 256 KiB still fits after JSON
     * escaping (control characters cost up to 6x, quotes/newlines 2x) alongside the rest of
     * the envelope.
     */
    static final int MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

    private static final ObjectMapper JSON = JsonMapper.builder().findAndAddModules().build();
    private static final TypeReference<Map<String, Object>> INPUT_MAP = new TypeReference<>() {};

    private final PluginKioskCredentialService credentials;
    private final PluginKioskService kiosk;
    private final PluginPackageService packages;

    public PluginKioskController(PluginKioskCredentialService credentials, PluginKioskService kiosk,
            PluginPackageService packages) {
        this.credentials = credentials;
        this.kiosk = kiosk;
        this.packages = packages;
    }

    /**
     * Scoped-credential-authenticated kiosk call. The credential is verified before a single
     * body byte is materialized ({@code HttpServletRequest}, bounded manual read — same shape
     * as {@code WorkflowWebhookController.deliver}), so an unauthenticated caller cannot spend
     * heap first.
     */
    @PostMapping("/api/plugin-runtime/{pluginId}/kiosk")
    public ResponseEntity<Map<String, Object>> invoke(@PathVariable String pluginId,
            @RequestHeader(name = PluginKioskProtocol.TOKEN_HEADER, required = false) String token,
            jakarta.servlet.http.HttpServletRequest request) throws java.io.IOException {
        // The launch-token filter exempts only this exact POST shape; this independent,
        // plugin-id-bound check is therefore mandatory (see TokenAuthFilter).
        if (!credentials.authenticate(pluginId, token)) {
            log.debug("Kiosk request for plugin {} rejected (missing or invalid credential)", pluginId);
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(failure("UNAUTHORIZED", "Missing or invalid kiosk credential"));
        }
        if (packages.find(pluginId).isEmpty() || !packages.isEnabled(pluginId)) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND)
                    .body(failure("PLUGIN_UNAVAILABLE", "Plugin is not installed or is disabled: " + pluginId));
        }
        Map<String, Object> requestMap;
        try {
            requestMap = parsePayload(readPayloadBounded(request));
        } catch (IllegalArgumentException malformed) {
            return ResponseEntity.ok(failure("INVALID_PARAMS", malformed.getMessage()));
        }
        String method = requestMap.get("method") instanceof String m ? m : null;
        @SuppressWarnings("unchecked")
        Map<String, Object> params = requestMap.get("params") instanceof Map<?, ?> p
                ? (Map<String, Object>) p : Map.of();
        return ResponseEntity.ok(kiosk.invoke(pluginId, method, params));
    }

    /** Structured failure body with the broker's {@code code}/{@code summary} convention. */
    private static Map<String, Object> failure(String code, String summary) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("success", false);
        body.put("code", code);
        body.put("summary", summary);
        return body;
    }

    /**
     * Reads the request body with the actual byte cap enforced on the stream itself. A present,
     * honest Content-Length only short-circuits the clearly-too-large case before any read; the
     * streamed count is what protects against a forged/absent length or chunked transfer.
     */
    private static byte[] readPayloadBounded(jakarta.servlet.http.HttpServletRequest request)
            throws java.io.IOException {
        String declared = request.getHeader("Content-Length");
        if (declared != null) {
            try {
                if (Long.parseLong(declared.trim()) > MAX_PAYLOAD_BYTES) {
                    throw new IllegalArgumentException("Kiosk request payload exceeds "
                            + MAX_PAYLOAD_BYTES + " bytes");
                }
            } catch (NumberFormatException ignored) {
                // malformed header — the bounded read below is the real guard
            }
        }
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        long total = 0;
        try (java.io.InputStream in = request.getInputStream()) {
            int count;
            while ((count = in.read(buffer)) >= 0) {
                total += count;
                if (total > MAX_PAYLOAD_BYTES) {
                    throw new IllegalArgumentException("Kiosk request payload exceeds "
                            + MAX_PAYLOAD_BYTES + " bytes");
                }
                out.write(buffer, 0, count);
            }
        }
        return out.toByteArray();
    }

    private static Map<String, Object> parsePayload(byte[] payload) {
        if (payload == null || payload.length == 0) return Map.of();
        if (payload.length > MAX_PAYLOAD_BYTES) {
            throw new IllegalArgumentException("Kiosk request payload exceeds "
                    + MAX_PAYLOAD_BYTES + " bytes");
        }
        try {
            return JSON.readValue(payload, INPUT_MAP);
        } catch (Exception malformed) {
            throw new IllegalArgumentException("Kiosk request payload must be a JSON object",
                    malformed);
        }
    }
}
