package fan.summer.fengyu.fleet;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Fleet wire authentication (fleet-protocol.md §2.1): every terminal request carries
 * {@code X-Fleet-Device}, {@code X-Fleet-Ts}, {@code X-Fleet-Nonce} (16 random bytes, hex)
 * and
 *
 * <pre>
 * X-Fleet-Mac = hex( HMAC-SHA256( key, nonce + ":" + ts + ":" + deviceId + ":" + sha256hex(body) ) )
 * </pre>
 *
 * <p>Package downloads authenticate the same way with an empty body (the SHA-256 of the
 * empty string). The key never leaves this package and the MAC value is never logged.
 */
final class FleetMac {

    /** SHA-256 of the zero-length byte array (authenticates body-less GETs). */
    static final String EMPTY_BODY_SHA256 =
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    private FleetMac() {}

    /** Lowercase hex SHA-256 of the UTF-8 bytes of {@code body}. */
    static String sha256Hex(String body) {
        return sha256Hex(body == null ? new byte[0] : body.getBytes(StandardCharsets.UTF_8));
    }

    /** Lowercase hex SHA-256 of the raw bytes. */
    static String sha256Hex(byte[] data) {
        try {
            return HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256").digest(data));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("JVM without SHA-256", e);
        }
    }

    /** Fresh 16-byte nonce, hex encoded. */
    static String newNonce() {
        byte[] nonce = new byte[16];
        new java.security.SecureRandom().nextBytes(nonce);
        return HexFormat.of().formatHex(nonce);
    }

    /** The MAC string for one request (hex, lowercase). */
    static String mac(byte[] key, String nonceHex, long tsMillis, String deviceId, String bodySha256Hex) {
        String message = nonceHex + ":" + tsMillis + ":" + deviceId + ":" + bodySha256Hex;
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return HexFormat.of().formatHex(
                    mac.doFinal(message.getBytes(StandardCharsets.UTF_8)));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("JVM without HmacSHA256", e);
        }
    }

    /** The four protocol headers for one request over {@code bodyJson} (may be empty). */
    static java.util.Map<String, String> headers(byte[] key, String deviceId, long tsMillis,
            String nonceHex, String bodyJson) {
        String bodySha = (bodyJson == null || bodyJson.isEmpty())
                ? EMPTY_BODY_SHA256 : sha256Hex(bodyJson);
        return java.util.Map.of(
                "X-Fleet-Device", deviceId,
                "X-Fleet-Ts", String.valueOf(tsMillis),
                "X-Fleet-Nonce", nonceHex,
                "X-Fleet-Mac", mac(key, nonceHex, tsMillis, deviceId, bodySha));
    }
}
