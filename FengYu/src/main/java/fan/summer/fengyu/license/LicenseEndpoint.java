package fan.summer.fengyu.license;

// GENERATED FILE — do not edit by hand.
// Source of truth: FengYu/license-build.properties (gitignored; the plaintext endpoint
// never enters the repository). Regenerate with:
//   node scripts/license-regen.mjs
// and rebuild the FengYu module — the values take effect at compile time only.
//
// endpoint fingerprint (sha256 of salted url): 0630a22b0335eb0f969f04e98542b3295b425816095f2e282414172b4fe4b71b
// guard enabled: false

import java.nio.charset.StandardCharsets;

/**
 * Build-time authorization configuration for the recurring guard, injected by
 * {@code scripts/license-regen.mjs}. The endpoint URL and the protocol HMAC key exist
 * only as XOR-masked byte segments with per-build random masks, so neither value appears
 * as a scannable string constant in the repository or in the compiled artifact. This is
 * obfuscation, not cryptography — determined binary analysis recovers both.
 *
 * <p>When {@code FengYu/license-build.properties} is absent (or still holds the
 * {@code *.invalid} placeholder), {@link #ENABLED} is {@code false} and the recurring
 * guard stays completely inert: no network traffic, no termination.
 */
final class LicenseEndpoint {

    private LicenseEndpoint() {}

    /** Master switch produced at generation time (see the file header). */
    public static final boolean ENABLED = false;

    // -- endpoint url, split into masked segments -------------------------------
    private static final byte[][] SEGMENTS = { };
    private static final byte[][] MASKS = { };

    // -- protocol HMAC key ------------------------------------------------------
    private static final byte[] KEY_DATA = { (byte) 0x69, (byte) 0xa2, (byte) 0x63, (byte) 0xf2, (byte) 0x22, (byte) 0xd5, (byte) 0xf7, (byte) 0x5c, (byte) 0xf5, (byte) 0xac, (byte) 0x2a, (byte) 0x40, (byte) 0x12, (byte) 0xa9, (byte) 0x3a, (byte) 0xf6, (byte) 0x57, (byte) 0x0f, (byte) 0x98, (byte) 0xbe, (byte) 0x2b, (byte) 0xa5, (byte) 0xf7, (byte) 0x96, (byte) 0x48, (byte) 0xc5, (byte) 0x2d, (byte) 0x97, (byte) 0xed, (byte) 0xe2, (byte) 0xfd, (byte) 0x19 };
    private static final byte[] KEY_MASK = { (byte) 0xd9, (byte) 0xf5, (byte) 0xa7, (byte) 0x60, (byte) 0x06, (byte) 0x6d, (byte) 0xb0, (byte) 0xa7, (byte) 0x39, (byte) 0x52, (byte) 0xe6, (byte) 0xce, (byte) 0x71, (byte) 0xfb, (byte) 0xa7, (byte) 0x12, (byte) 0x86, (byte) 0x96, (byte) 0x71, (byte) 0x35, (byte) 0x21, (byte) 0x9d, (byte) 0x7b, (byte) 0xa2, (byte) 0xf5, (byte) 0x23, (byte) 0x2a, (byte) 0x86, (byte) 0x91, (byte) 0xde, (byte) 0x4e, (byte) 0xf3 };

    /** Decoded endpoint URL; empty when the guard is disabled. */
    public static String endpointUrl() {
        if (!ENABLED) {
            return "";
        }
        return new String(LicenseObfuscation.decode(SEGMENTS, MASKS), StandardCharsets.UTF_8);
    }

    /** Decoded protocol HMAC key; empty when the guard is disabled. */
    public static byte[] macKey() {
        if (!ENABLED) {
            return new byte[0];
        }
        return LicenseObfuscation.xor(KEY_DATA, KEY_MASK);
    }
}
