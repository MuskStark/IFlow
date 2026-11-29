package fan.summer.fengyu.license;

/**
 * Byte-level obfuscation primitives for build-time-baked authorization constants.
 *
 * <p>{@code scripts/license-regen.mjs} splits the authorization endpoint URL and the
 * protocol HMAC key into byte segments, XOR-masks every segment with a fresh random key
 * and bakes the masked pairs into {@link LicenseEndpoint}. This class reassembles the
 * values at runtime. The encoding exists so the endpoint address never appears as a
 * scannable string constant in the repository or in the compiled artifact — it raises the
 * bar against casual {@code strings}/{@code javap} inspection, it is not a cryptographic
 * protection and does not claim to be one.
 */
final class LicenseObfuscation {

    private LicenseObfuscation() {}

    /**
     * Reassembles a value that was split into independently XOR-masked segments. Every
     * segment must have a same-length mask; the result is the concatenation of the
     * unmasked segments.
     */
    static byte[] decode(byte[][] maskedSegments, byte[][] masks) {
        if (maskedSegments == null || masks == null || maskedSegments.length != masks.length) {
            throw new IllegalArgumentException("segment/mask count mismatch");
        }
        int total = 0;
        for (byte[] segment : maskedSegments) {
            total += segment.length;
        }
        byte[] value = new byte[total];
        int offset = 0;
        for (int i = 0; i < maskedSegments.length; i++) {
            byte[] segment = xor(maskedSegments[i], masks[i]);
            System.arraycopy(segment, 0, value, offset, segment.length);
            offset += segment.length;
        }
        return value;
    }

    /** XORs {@code value} with a same-length {@code mask}. */
    static byte[] xor(byte[] value, byte[] mask) {
        if (value.length != mask.length) {
            throw new IllegalArgumentException("mask length mismatch");
        }
        byte[] result = new byte[value.length];
        for (int i = 0; i < value.length; i++) {
            result[i] = (byte) (value[i] ^ mask[i]);
        }
        return result;
    }
}
