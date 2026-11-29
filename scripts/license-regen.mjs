#!/usr/bin/env node
/**
 * Regenerates the FengYu license package's build-time-injected sources:
 *
 *   FengYu/src/main/java/fan/summer/fengyu/license/LicenseEndpoint.java  (endpoint + HMAC key, XOR-masked)
 *   FengYu/src/main/java/fan/summer/fengyu/license/LicenseSeal.java      (vault blob key + jar signer fingerprint)
 *
 * `license-build.properties` is gitignored: the plaintext authorization server URL and the
 * signing keystore password never enter the repository. The values are XOR-masked here into
 * byte segments with fresh random masks on every run and baked into the generated classes, so
 * neither value appears as a scannable string constant in the repository or in the compiled
 * artifact. The values take effect at compile time only — after editing the properties file,
 * rerun this script and rebuild the FengYu module.
 *
 * Usage:
 *   node scripts/license-regen.mjs
 *
 * Properties (see FengYu/license-build.properties.example):
 *   license.endpoint          = the authorization server URL; empty or a *.invalid placeholder
 *                               disables the recurring guard entirely.
 *   license.mac-key           = 64 lowercase hex chars (32 bytes); generated and appended on the
 *                               first run. The authorization server must share this exact key.
 *   license.signing-keystore  = PKCS12/JKS keystore for signing the shaded jar (anti-tamper).
 *   license.signing-alias     = key alias inside that keystore.
 *   license.signing-storepass = keystore password. When the guard is enabled these three are
 *                               REQUIRED — an enabled build without a keystore fails the regen,
 *                               so an unsigned "protected" jar can never ship.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const propertiesPath = resolve(repoRoot, 'FengYu/license-build.properties')
const endpointTarget = resolve(repoRoot, 'FengYu/src/main/java/fan/summer/fengyu/license/LicenseEndpoint.java')
const sealTarget = resolve(repoRoot, 'FengYu/src/main/java/fan/summer/fengyu/license/LicenseSeal.java')

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (!existsSync(propertiesPath)) {
  fail(
    `Missing ${propertiesPath}\n` +
      'Copy FengYu/license-build.properties.example to FengYu/license-build.properties,\n' +
      'set license.endpoint to the real authorization server URL, and rerun this script.',
  )
}

// Minimal java-properties reader: `key=value` lines, '#' comments, trimmed whitespace.
const properties = new Map()
for (const line of readFileSync(propertiesPath, 'utf8').split(/\r?\n/)) {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) continue
  const eq = trimmed.indexOf('=')
  if (eq <= 0) continue
  properties.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim())
}

const endpoint = properties.get('license.endpoint') ?? ''
let macKeyHex = properties.get('license.mac-key') ?? ''
const keystore = properties.get('license.signing-keystore') ?? ''
const keystoreAlias = properties.get('license.signing-alias') ?? ''
const keystorePass = properties.get('license.signing-storepass') ?? ''

// The *.invalid TLD (RFC 2606) is the committed placeholder: builds against it keep the
// recurring guard completely inert (no network traffic, no termination, no sealing).
let parsedUrl = null
try {
  parsedUrl = new URL(endpoint)
} catch {
  parsedUrl = null
}
const enabled =
  parsedUrl !== null &&
  (parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'http:') &&
  !parsedUrl.hostname.endsWith('.invalid')

if (!enabled) {
  console.warn('WARN: license.endpoint is empty, malformed, or a placeholder — the generated guard is DISABLED.')
}

if (!/^[0-9a-f]{64}$/.test(macKeyHex)) {
  if (macKeyHex) {
    fail('license.mac-key must be 64 lowercase hex chars (32 bytes) — fix or delete the line; this script generates one.')
  }
  macKeyHex = randomBytes(32).toString('hex')
  appendFileSync(propertiesPath, `license.mac-key=${macKeyHex}\n`)
  console.log('Generated license.mac-key and appended it to license-build.properties.')
}

if (enabled && parsedUrl.protocol === 'http:') {
  console.warn('WARN: license.endpoint uses plain http — use https for production.')
}

// Jar sealing: an ENABLED build must carry a signing keystore so the shaded jar can be
// signed and its signature fingerprint baked in — otherwise the anti-tamper checks would
// halt every customer install, so regen fails instead of producing an unsigned "protected" build.
let sealEnabled = false
let signerFp = ''
if (enabled) {
  if (!keystore || !keystoreAlias || !keystorePass) {
    fail(
      'license guard is enabled but jar signing is not configured — add license.signing-keystore /\n' +
        'license.signing-alias / license.signing-storepass (create one with: keytool -genkeypair -alias fengyu-license\n' +
        '-keyalg RSA -keysize 2048 -storetype PKCS12 -validity 3650 -keystore license-signing.jks -dname "CN=FengYu License").',
    )
  }
  let keytoolOut = ''
  try {
    keytoolOut = execFileSync(
      'keytool',
      ['-list', '-rfc', '-keystore', keystore, '-storepass', keystorePass, '-alias', keystoreAlias],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch (error) {
    fail(`license.signing keystore unreadable (keytool failed): ${error.message}`)
  }
  const pem = /-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END CERTIFICATE-----/.exec(keytoolOut)
  if (!pem) {
    fail('keytool did not print a certificate for the configured alias — check license.signing-alias.')
  }
  const der = Buffer.from(pem[1].replace(/\s+/g, ''), 'base64')
  signerFp = createHash('sha256').update(der).digest('hex')
  sealEnabled = true
}

const macKey = Buffer.from(macKeyHex, 'hex')

/** Splits a UTF-8 value into segments, XOR-masking each with a fresh random mask. */
function maskedSegments(value, segmentCount) {
  const bytes = Buffer.from(value, 'utf8')
  const size = Math.ceil(bytes.length / segmentCount)
  const pairs = []
  for (let offset = 0; offset < bytes.length; offset += size) {
    const chunk = bytes.subarray(offset, Math.min(offset + size, bytes.length))
    const mask = randomBytes(chunk.length)
    pairs.push([chunk.map((b, i) => b ^ mask[i]), mask])
  }
  return pairs
}

/** XOR-masks a raw byte buffer (no charset round-trip) with a fresh random mask. */
function maskBuffer(bytes) {
  const mask = randomBytes(bytes.length)
  return [bytes.map((b, i) => b ^ mask[i]), mask]
}

function javaBytes(buffer) {
  return '{ ' + [...buffer].map((b) => `(byte) 0x${b.toString(16).padStart(2, '0')}`).join(', ') + ' }'
}

function javaByteArray2(buffers) {
  if (buffers.length === 0) {
    return '{ }'
  }
  return '{\n' + buffers.map((buffer) => `            ${javaBytes(buffer)}`).join(',\n') + '\n    }'
}

function javaByteArray1(buffer) {
  return buffer.length === 0 ? '{ }' : javaBytes(buffer)
}

const urlPairs = enabled ? maskedSegments(endpoint, 4) : []
const keyPair = maskBuffer(macKey)
const blobKeyPair = maskBuffer(randomBytes(32)) // vault AES key, per regen run
const fingerprint = createHash('sha256')
  .update(`license-endpoint:${macKeyHex}:${endpoint}`)
  .digest('hex')

// Fresh random masks on every run make the generated files unique per build; the salted
// fingerprint lets the owner confirm these files match the current properties values.
const endpointSource = `package fan.summer.fengyu.license;

// GENERATED FILE — do not edit by hand.
// Source of truth: FengYu/license-build.properties (gitignored; the plaintext endpoint
// never enters the repository). Regenerate with:
//   node scripts/license-regen.mjs
// and rebuild the FengYu module — the values take effect at compile time only.
//
// endpoint fingerprint (sha256 of salted url): ${fingerprint}
// guard enabled: ${enabled}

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
    public static final boolean ENABLED = ${enabled};

    // -- endpoint url, split into masked segments -------------------------------
    private static final byte[][] SEGMENTS = ${javaByteArray2(urlPairs.map(([data]) => data))};
    private static final byte[][] MASKS = ${javaByteArray2(urlPairs.map(([, mask]) => mask))};

    // -- protocol HMAC key ------------------------------------------------------
    private static final byte[] KEY_DATA = ${javaByteArray1(keyPair[0])};
    private static final byte[] KEY_MASK = ${javaByteArray1(keyPair[1])};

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
`

const sealSource = `package fan.summer.fengyu.license;

// GENERATED FILE — do not edit by hand.
// Source of truth: FengYu/license-build.properties (gitignored). Regenerate with:
//   node scripts/license-regen.mjs
// and rebuild the FengYu module — the values take effect at compile time only.
//
// guard enabled: ${enabled} / jar sealing: ${sealEnabled}
// signer certificate sha256: ${signerFp || '(unsigned builds — sealing disabled)'}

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
    public static final boolean SEAL_ENABLED = ${sealEnabled};

    /** SHA-256 of the signer certificate (DER) the runtime expects on the sealed jar. */
    public static final String SIGNER_FP = "${signerFp}";

    /** Vault blob location inside the shaded jar. */
    public static final String BLOB_RESOURCE = "META-INF/fengyu/license.bin";

    static final String BLOB_MAGIC = "FYLIC1";

    // -- vault AES-256 key (XOR-masked; per regen run) --------------------------
    private static final byte[] KEY_DATA = ${javaByteArray1(blobKeyPair[0])};
    private static final byte[] KEY_MASK = ${javaByteArray1(blobKeyPair[1])};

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
`

writeFileSync(endpointTarget, endpointSource)
writeFileSync(sealTarget, sealSource)
console.log(`✅ Regenerated ${endpointTarget}`)
console.log(`✅ Regenerated ${sealTarget}`)
console.log(`   guard enabled: ${enabled} / jar sealing: ${sealEnabled}`)
console.log(`   endpoint: ${endpoint || '(empty)'}`)
console.log(`   fingerprint: ${fingerprint}`)
console.log('   Next: ./mvnw -f FengYu/pom.xml clean package')
