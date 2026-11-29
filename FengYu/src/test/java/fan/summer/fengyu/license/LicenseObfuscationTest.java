package fan.summer.fengyu.license;

import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

/** Round-trip and failure-mode coverage for the XOR-mask obfuscation primitives. */
class LicenseObfuscationTest {

    @Test
    void decodeRoundTripsSplitSegments() {
        byte[] value = "https://license.example.invalid/v1/grant".getBytes(StandardCharsets.UTF_8);
        SecureRandom random = new SecureRandom();

        int segments = 4;
        int size = Math.ceilDiv(value.length, segments);
        byte[][] masked = new byte[segments][];
        byte[][] masks = new byte[segments][];
        for (int i = 0; i < segments; i++) {
            int from = i * size;
            int length = Math.max(0, Math.min(size, value.length - from));
            byte[] chunk = new byte[length];
            System.arraycopy(value, from, chunk, 0, length);
            masks[i] = new byte[length];
            random.nextBytes(masks[i]);
            masked[i] = LicenseObfuscation.xor(chunk, masks[i]);
        }

        assertArrayEquals(value, LicenseObfuscation.decode(masked, masks));
    }

    @Test
    void xorRoundTripsSingleSegments() {
        byte[] value = new byte[32];
        new SecureRandom().nextBytes(value);
        byte[] mask = new byte[32];
        new SecureRandom().nextBytes(mask);

        assertArrayEquals(value, LicenseObfuscation.xor(LicenseObfuscation.xor(value, mask), mask));
    }

    @Test
    void decodeRejectsSegmentCountMismatch() {
        assertThrows(IllegalArgumentException.class,
                () -> LicenseObfuscation.decode(new byte[][] {{1}}, new byte[][] {{1}, {2}}));
    }

    @Test
    void xorRejectsMaskLengthMismatch() {
        assertThrows(IllegalArgumentException.class,
                () -> LicenseObfuscation.xor(new byte[] {1, 2, 3}, new byte[] {1}));
    }
}
