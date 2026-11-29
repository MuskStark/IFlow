package fan.summer.fengyu.license;

// GENERATED FILE — do not edit by hand.
// Source of truth: FengYu/license-build.properties (gitignored). Regenerate with:
//   node scripts/license-regen.mjs
// and rebuild the FengYu module — the values take effect at compile time only.
//
// guard enabled: false / jar sealing: false
// signer certificate sha256: (unsigned builds — sealing disabled)

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.LinkedHashMap;
import java.util.Map;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * The PLAIN (non-vaulted) half of the license package: {@code scripts/license-protect.mjs}
 * — the post-shade {@code LicenseProtector} build step — encrypts every other class of
 * this package into {@code META-INF/fengyu/license.bin} (AES-256-GCM) and this class is
 * what {@link Bootstrap} uses to decrypt and load them. It is deliberately self-contained
 * (no reference into the vault) so loading it never triggers the vault.
 *
 * <p>When the build had no {@code FengYu/license-build.properties} (or the placeholder),
 * {@link #SEAL_ENABLED} is {@code false}: the license classes ship as plain bytecode and
 * {@link Bootstrap} stays inert.
 */
public final class LicenseSeal {

    private LicenseSeal() {}

    /** True only when the guard is enabled AND jar signing is configured. */
    public static final boolean SEAL_ENABLED = false;

    /** SHA-256 of the signer certificate (DER) the runtime expects on the sealed jar. */
    public static final String SIGNER_FP = "";

    /** Vault blob location inside the shaded jar. */
    public static final String BLOB_RESOURCE = "META-INF/fengyu/license.bin";

    static final String BLOB_MAGIC = "FYLIC1";

    // -- vault AES-256 key (XOR-masked; per regen run) --------------------------
    private static final byte[] KEY_DATA = { (byte) 0xd5, (byte) 0x05, (byte) 0xb8, (byte) 0x0f, (byte) 0xbd, (byte) 0xef, (byte) 0x06, (byte) 0x3b, (byte) 0x13, (byte) 0x27, (byte) 0xba, (byte) 0x04, (byte) 0xb4, (byte) 0x1c, (byte) 0x43, (byte) 0x9a, (byte) 0xd7, (byte) 0x28, (byte) 0xe3, (byte) 0x30, (byte) 0x15, (byte) 0x06, (byte) 0xa6, (byte) 0x91, (byte) 0xb1, (byte) 0xf1, (byte) 0xa0, (byte) 0xd5, (byte) 0x9d, (byte) 0xc2, (byte) 0xdb, (byte) 0x97 };
    private static final byte[] KEY_MASK = { (byte) 0x8c, (byte) 0x74, (byte) 0x1a, (byte) 0x38, (byte) 0xee, (byte) 0x1b, (byte) 0x4d, (byte) 0xc2, (byte) 0x2e, (byte) 0xc7, (byte) 0xcf, (byte) 0x31, (byte) 0x71, (byte) 0x87, (byte) 0x11, (byte) 0x92, (byte) 0xf2, (byte) 0x50, (byte) 0x66, (byte) 0x87, (byte) 0xff, (byte) 0x81, (byte) 0x59, (byte) 0xe8, (byte) 0xf2, (byte) 0x0c, (byte) 0xd1, (byte) 0xd9, (byte) 0x0b, (byte) 0x3f, (byte) 0xd1, (byte) 0x92 };

    /** Decoded vault blob key; empty when sealing is disabled. */
    public static byte[] blobKey() {
        if (!SEAL_ENABLED) {
            return new byte[0];
        }
        return xor(KEY_DATA, KEY_MASK);
    }

    /**
     * Seals class bytecode into the vault blob:
     * {@code [12B nonce][AES-256-GCM([magic][count][len name bytes][len class bytes]...)]}.
     */
    public static byte[] encryptBlob(Map<String, byte[]> classes, byte[] key) throws GeneralSecurityException {
        ByteArrayOutputStream payload = new ByteArrayOutputStream();
        payload.writeBytes(BLOB_MAGIC.getBytes(StandardCharsets.US_ASCII));
        writeInt(payload, classes.size());
        for (Map.Entry<String, byte[]> entry : classes.entrySet()) {
            byte[] name = entry.getKey().getBytes(StandardCharsets.UTF_8);
            writeInt(payload, name.length);
            payload.writeBytes(name);
            writeInt(payload, entry.getValue().length);
            payload.writeBytes(entry.getValue());
        }
        byte[] nonce = new byte[12];
        new SecureRandom().nextBytes(nonce);
        byte[] cipherText = aes(key, nonce, payload.toByteArray(), Cipher.ENCRYPT_MODE);
        ByteArrayOutputStream sealed = new ByteArrayOutputStream(nonce.length + cipherText.length);
        sealed.writeBytes(nonce);
        sealed.writeBytes(cipherText);
        return sealed.toByteArray();
    }

    /** Reverses {@link #encryptBlob}; corrupt or mismatched-key input throws. */
    public static Map<String, byte[]> decryptBlob(byte[] sealed, byte[] key) throws GeneralSecurityException {
        if (sealed.length < 12 + BLOB_MAGIC.length()) {
            throw new GeneralSecurityException("vault blob truncated");
        }
        byte[] nonce = new byte[12];
        System.arraycopy(sealed, 0, nonce, 0, nonce.length);
        byte[] cipherText = new byte[sealed.length - nonce.length];
        System.arraycopy(sealed, nonce.length, cipherText, 0, cipherText.length);
        byte[] payload = aes(key, nonce, cipherText, Cipher.DECRYPT_MODE);
        int offset = BLOB_MAGIC.length();
        if (!BLOB_MAGIC.equals(new String(payload, 0, offset, StandardCharsets.US_ASCII))) {
            throw new GeneralSecurityException("vault blob magic mismatch");
        }
        Map<String, byte[]> classes = new LinkedHashMap<>();
        int count = readInt(payload, offset);
        offset += 4;
        for (int i = 0; i < count; i++) {
            int nameLength = readInt(payload, offset);
            offset += 4;
            String name = new String(payload, offset, nameLength, StandardCharsets.UTF_8);
            offset += nameLength;
            int dataLength = readInt(payload, offset);
            offset += 4;
            byte[] data = new byte[dataLength];
            System.arraycopy(payload, offset, data, 0, dataLength);
            offset += dataLength;
            classes.put(name, data);
        }
        return classes;
    }

    private static void writeInt(ByteArrayOutputStream out, int value) {
        out.writeBytes(new byte[] {
                (byte) (value >>> 24), (byte) (value >>> 16), (byte) (value >>> 8), (byte) value});
    }

    private static int readInt(byte[] data, int offset) {
        return ((data[offset] & 0xFF) << 24) | ((data[offset + 1] & 0xFF) << 16)
                | ((data[offset + 2] & 0xFF) << 8) | (data[offset + 3] & 0xFF);
    }

    private static byte[] aes(byte[] key, byte[] nonce, byte[] input, int mode) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(mode, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
        return cipher.doFinal(input);
    }

    private static byte[] xor(byte[] value, byte[] mask) {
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
