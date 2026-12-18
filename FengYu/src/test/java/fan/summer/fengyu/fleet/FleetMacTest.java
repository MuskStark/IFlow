package fan.summer.fengyu.fleet;

import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.HexFormat;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;

/**
 * Pins the wire MAC format (fleet-protocol.md §2.1) against an externally computed vector
 * (openssl/python cross-check) so a silent formula change cannot ship.
 */
class FleetMacTest {

    private static final byte[] KEY = HexFormat.of().parseHex(
            "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    private static final String NONCE = "00112233445566778899aabbccddeeff";
    private static final long TS = 1734000000000L;
    private static final String DEVICE = "device-1";
    private static final String BODY = "{\"a\":1}";

    @Test
    void macMatchesExternalVector() {
        // External: HMAC-SHA256(key, nonce + ":" + ts + ":" + deviceId + ":" + sha256hex(body))
        // computed independently (python3 hmac/hashlib) for this exact tuple.
        assertEquals("4eece68c122dbb4bc10755940e7f7aff887ef071508af0a02d053020c8fc947e",
                FleetMac.mac(KEY, NONCE, TS, DEVICE, FleetMac.sha256Hex(BODY)));
    }

    @Test
    void emptyBodyUsesTheEmptyShaVector() {
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                FleetMac.EMPTY_BODY_SHA256);
        assertEquals("28bcdc34023bde5acc6af903436a54b772dd03dc7d7c75f91dd6b5e4168586ad",
                FleetMac.mac(KEY, NONCE, TS, DEVICE, FleetMac.EMPTY_BODY_SHA256));
    }

    @Test
    void headersCarryAllFourProtocolFields() {
        Map<String, String> headers = FleetMac.headers(KEY, DEVICE, TS, NONCE, BODY);
        assertEquals(4, headers.size());
        assertEquals(DEVICE, headers.get("X-Fleet-Device"));
        assertEquals(String.valueOf(TS), headers.get("X-Fleet-Ts"));
        assertEquals(NONCE, headers.get("X-Fleet-Nonce"));
        assertEquals("4eece68c122dbb4bc10755940e7f7aff887ef071508af0a02d053020c8fc947e",
                headers.get("X-Fleet-Mac"));
    }

    @Test
    void nullBodyEqualsEmptyBody() {
        assertEquals(FleetMac.mac(KEY, NONCE, TS, DEVICE, FleetMac.EMPTY_BODY_SHA256),
                FleetMac.mac(KEY, NONCE, TS, DEVICE, FleetMac.sha256Hex("")));
    }

    @Test
    void nonceIsSixteenRandomHexBytes() {
        String nonce = FleetMac.newNonce();
        assertEquals(32, nonce.length());
        assertNotEquals(nonce, FleetMac.newNonce());
        HexFormat.of().parseHex(nonce); // must be hex
    }

    @Test
    void sha256HexMatchesReference() {
        assertEquals("015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862",
                FleetMac.sha256Hex(BODY.getBytes(StandardCharsets.UTF_8)));
    }
}
