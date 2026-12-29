package fan.summer.fengyu.license;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.json.JsonMapper;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Map;
import java.util.Optional;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Client for the recurring (循环) authorization protocol. Every successful exchange
 * grants one month of authorization; the server owns the exact expiry it grants.
 *
 * <p>Protocol — the endpoint URL and the HMAC key are baked into the binary at build
 * time by {@code scripts/license-regen.mjs} (XOR-masked, never a scannable string):
 *
 * <pre>
 *   POST &lt;endpoint&gt;
 *   Content-Type: application/json
 *
 *   {"nonce":"&lt;64 hex chars, fresh per request&gt;",
 *    "clientId":"&lt;stable per-install id, optional&gt;",
 *    "machineCode":"&lt;sha256 of the hardware id, optional&gt;"}
 *
 *   → 200
 *   {"expiry":&lt;epoch millis&gt;,"nonce":"&lt;exact echo&gt;","mac":"&lt;hex&gt;"}
 *
 *   mac = HMAC-SHA256(macKey, UTF-8(nonce + ":" + expiry))
 * </pre>
 *
 * <p>The optional {@code clientId} ({@link LicenseIdentity}) and {@code machineCode}
 * ({@link MachineCode}) let the companion grant server ({@code license-server grants})
 * report per-installation grant history and ban machines; when they are absent the
 * server falls back to grouping by caller IP. They carry no entitlement — the server
 * refuses banned identities with a plain 403, which is an ordinary silent failure here.
 *
 * <p>The nonce echo and the MAC are both verified in constant time, so a blind fake
 * server cannot satisfy the exchange without the baked key. Any failure — unreachable
 * endpoint, non-200, malformed body, oversized body, bad echo, bad MAC, grant in the
 * past — is reported to the caller as an empty result. This class deliberately has NO
 * logger and never records why an exchange failed: the guard must not surface errors.
 */
class LicenseClient {

    /** One exchange must complete inside this budget (connect + response). */
    private static final Duration TIMEOUT = Duration.ofSeconds(10);

    /** Response bodies above this size are rejected without parsing. */
    private static final int MAX_BODY_BYTES = 64 * 1024;

    private static final JsonMapper MAPPER = JsonMapper.builder()
            .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false)
            .build();

    private final HttpClient http;
    private final URI endpoint;
    private final byte[] macKey;
    private final String clientId;
    private final String machineCode;

    LicenseClient(String endpoint, byte[] macKey) {
        this(endpoint, macKey, "");
    }

    LicenseClient(String endpoint, byte[] macKey, String clientId) {
        this(endpoint, macKey, clientId, "");
    }

    /**
     * {@code clientId} is the stable per-installation id and {@code machineCode} the
     * hardware code (机器码) recorded by the grant server; blank omits either.
     */
    LicenseClient(String endpoint, byte[] macKey, String clientId, String machineCode) {
        URI parsed = null;
        try {
            if (endpoint != null && !endpoint.isBlank()) {
                parsed = URI.create(endpoint.trim());
            }
        } catch (RuntimeException e) {
            parsed = null;
        }
        this.endpoint = parsed;
        this.macKey = macKey == null ? new byte[0] : macKey.clone();
        this.clientId = clientId == null ? "" : clientId.trim();
        this.machineCode = machineCode == null ? "" : machineCode.trim();
        this.http = HttpClient.newBuilder().connectTimeout(TIMEOUT).build();
    }

    /** Whether a usable endpoint/key pair was baked in at generation time. */
    boolean isConfigured() {
        return endpoint != null && macKey.length > 0;
    }

    /**
     * The endpoint's {@code host[:port]} for the guard's single pre-halt diagnosability
     * line — host and port ONLY: never the path, query, key material or client id.
     * Empty when no usable endpoint was baked in.
     */
    String hostPort() {
        if (endpoint == null || endpoint.getHost() == null) {
            return "";
        }
        int port = endpoint.getPort();
        return port == -1 ? endpoint.getHost() : endpoint.getHost() + ":" + port;
    }

    /**
     * Performs one authorization exchange. Returns the granted expiry on success; empty
     * on any failure — the caller must not learn why.
     */
    Optional<Instant> fetch(Instant now) {
        if (!isConfigured()) {
            return Optional.empty();
        }
        try {
            String nonce = HexFormat.of().formatHex(randomNonce());
            Map<String, Object> payload = new HashMap<>();
            payload.put("nonce", nonce);
            if (!clientId.isEmpty()) {
                payload.put("clientId", clientId);
            }
            if (!machineCode.isEmpty()) {
                payload.put("machineCode", machineCode);
            }
            HttpRequest request = HttpRequest.newBuilder(endpoint)
                    .timeout(TIMEOUT)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(
                            MAPPER.writeValueAsString(payload), StandardCharsets.UTF_8))
                    .build();
            HttpResponse<String> response = http.send(request, boundedBody(MAX_BODY_BYTES));
            if (response.statusCode() != 200) {
                return Optional.empty();
            }
            JsonNode body = MAPPER.readTree(response.body());
            long expiryMillis = body.path("expiry").asLong(Long.MIN_VALUE);
            if (expiryMillis <= now.toEpochMilli()) {
                return Optional.empty();
            }
            String echoed = body.path("nonce").asText("");
            String mac = body.path("mac").asText("");
            if (!constantTimeEquals(echoed, nonce)) {
                return Optional.empty();
            }
            byte[] expected = hmac(macKey, (nonce + ":" + expiryMillis).getBytes(StandardCharsets.UTF_8));
            if (!constantTimeEquals(mac, HexFormat.of().formatHex(expected))) {
                return Optional.empty();
            }
            return Optional.of(Instant.ofEpochMilli(expiryMillis));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Optional.empty();
        } catch (Exception e) {
            return Optional.empty();
        }
    }

    /**
     * Bounded string body handler: responses larger than {@code maxBytes} fail the
     * exchange instead of being buffered unconditionally.
     */
    private static HttpResponse.BodyHandler<String> boundedBody(int maxBytes) {
        return response -> HttpResponse.BodySubscribers.mapping(
                HttpResponse.BodySubscribers.ofByteArray(),
                bytes -> {
                    if (bytes.length > maxBytes) {
                        throw new IllegalStateException("response exceeds " + maxBytes + " bytes");
                    }
                    return new String(bytes, StandardCharsets.UTF_8);
                });
    }

    private static byte[] randomNonce() {
        byte[] nonce = new byte[32];
        new SecureRandom().nextBytes(nonce);
        return nonce;
    }

    private static boolean constantTimeEquals(String left, String right) {
        return MessageDigest.isEqual(
                left.getBytes(StandardCharsets.UTF_8), right.getBytes(StandardCharsets.UTF_8));
    }

    /** Shared with tests and {@link LicenseState}: HMAC-SHA256 over the protocol key. */
    static byte[] hmac(byte[] key, byte[] message) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(message);
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("JVM without HmacSHA256", e);
        }
    }
}
