package fan.summer.fengyu.startup;

import fan.summer.fengyu.ExitCodes;
import fan.summer.fengyu.license.LicenseSeal;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.CodeSigner;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.jar.Manifest;

/**
 * Pre-Spring jar integrity gate for sealed builds — the FIRST line of
 * {@code HeadlessLauncher.main}, deliberately OUTSIDE the Spring component model so it
 * runs (or halts) before any framework code, and deliberately in its own class so that
 * deleting or corrupting it breaks the application outright (its bytecode is part of the
 * sealed identity it verifies — self-covering).
 *
 * <p>Sealed builds (see {@code LicenseProtector}) carry a MANIFEST attribute
 * {@link #MANIFEST_ATTRIBUTE}: an aggregate SHA-256 over every sealed-identity entry —
 * the whole {@code fan/summer/fengyu/license/} package (including the vault blob), plus
 * {@code HeadlessLauncher.class} itself — and the manifest is covered by the jar's
 * {@code jarsigner} signature (whose certificate fingerprint is baked into
 * {@link LicenseSeal#SIGNER_FP}). This gate:
 *
 * <ol>
 *   <li>requires a signature file ({@code META-INF/*.SF}) to exist;</li>
 *   <li>reads the manifest through the {@code JarFile} verified stream — a tampered
 *       manifest or any covered entry throws {@link SecurityException} here and halts;</li>
 *   <li>recomputes the aggregate and compares it with the manifest attribute;</li>
 *   <li>requires the launcher entry's code signers to match the baked fingerprint.</li>
 * </ol>
 *
 * <p>This closes the loop the JVM leaves open: on modern JDKs (no SecurityManager) the
 * class loader does NOT enforce signed-jar digests at class-load time, so a tampered jar
 * boots happily unless something enforces integrity itself. The remaining ceiling —
 * patching this class's bytecode in an unsigned copy — is documented, not hidden: every
 * layer here multiplies the attacker's work, none is an absolute guarantee.
 *
 * <p>Like the guard itself, every failure terminates the process silently via
 * {@link Runtime#halt(int)} with {@link ExitCodes#LICENSE_TERMINATED}.
 */
public final class LicenseSealCheck {

    /** Manifest attribute carrying the aggregate seal (written by {@code LicenseProtector}). */
    public static final String MANIFEST_ATTRIBUTE = "FengYu-License-Seal";

    private static final String LICENSE_PACKAGE_PREFIX = "fan/summer/fengyu/license/";
    private static final String LAUNCHER_ENTRY = "fan/summer/fengyu/HeadlessLauncher.class";

    private LicenseSealCheck() {}

    /** Entry point — call before anything else in {@code HeadlessLauncher.main}. */
    public static void verify() {
        try {
            if (!LicenseSeal.SEAL_ENABLED) {
                return; // unsealed builds (CI, placeholder): plain classes, nothing to verify
            }
            Path artifact = artifactPath();
            if (artifact == null || !Files.isRegularFile(artifact)) {
                return; // directory run (IDE): not a protected artifact
            }
            try (JarFile jar = new JarFile(artifact.toFile(), true)) {
                if (!hasSignatureFile(jar)) {
                    halt();
                    return;
                }
                // Verified read of the manifest: a tampered MANIFEST.MF throws here.
                String expected = manifestAttribute(jar, MANIFEST_ATTRIBUTE);
                if (expected == null || expected.isBlank()) {
                    halt();
                    return;
                }
                String actual = computeSeal(jar);
                if (!MessageDigest.isEqual(
                        expected.toLowerCase(java.util.Locale.ROOT).getBytes(StandardCharsets.UTF_8),
                        actual.getBytes(StandardCharsets.UTF_8))) {
                    halt();
                    return;
                }
                JarEntry launcher = jar.getJarEntry(LAUNCHER_ENTRY);
                if (launcher == null || !signedBySealedKey(jar, launcher)) {
                    halt();
                }
            }
        } catch (Throwable t) {
            halt();
        }
    }

    /**
     * Aggregate seal over the sealed-identity set: SHA-256 chained over each entry's
     * name, a zero separator, and its verified bytes — sorted by name for determinism.
     * Shared with {@code LicenseProtector} so both sides use one recipe.
     */
    public static String computeSeal(JarFile jar) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        List<String> names = new ArrayList<>();
        for (var entries = jar.entries(); entries.hasMoreElements(); ) {
            String name = entries.nextElement().getName();
            if (isSealedIdentity(name)) {
                names.add(name);
            }
        }
        names.sort(String::compareTo);
        for (String name : names) {
            digest.update(name.getBytes(StandardCharsets.UTF_8));
            digest.update((byte) 0);
            digest.update(entryBytes(jar, name));
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    /** The entries whose tampering must be impossible without breaking the seal. */
    static boolean isSealedIdentity(String name) {
        return name.equals(LAUNCHER_ENTRY)
                || (name.startsWith(LICENSE_PACKAGE_PREFIX) && name.endsWith(".class"))
                || name.equals(LicenseSeal.BLOB_RESOURCE);
    }

    private static String manifestAttribute(JarFile jar, String attribute) throws Exception {
        // Explicit verified read first: a tampered manifest entry throws SecurityException.
        entryBytes(jar, "META-INF/MANIFEST.MF");
        Manifest manifest = jar.getManifest();
        if (manifest == null) {
            return null;
        }
        return manifest.getMainAttributes().getValue(attribute);
    }

    private static boolean hasSignatureFile(JarFile jar) {
        for (var entries = jar.entries(); entries.hasMoreElements(); ) {
            String name = entries.nextElement().getName();
            if (name.startsWith("META-INF/") && name.endsWith(".SF")) {
                return true;
            }
        }
        return false;
    }

    /** Verified entry read — the JVM throws {@link SecurityException} on digest mismatch. */
    private static byte[] entryBytes(JarFile jar, String name) throws Exception {
        JarEntry entry = jar.getJarEntry(name);
        if (entry == null) {
            throw new IllegalStateException("sealed entry missing: " + name);
        }
        try (InputStream in = jar.getInputStream(entry)) {
            return in.readAllBytes();
        }
    }

    private static boolean signedBySealedKey(JarFile jar, JarEntry entry) throws Exception {
        entryBytes(jar, entry.getName()); // verified read triggers digest verification
        CodeSigner[] signers = entry.getCodeSigners();
        if (signers == null || signers.length == 0 || LicenseSeal.SIGNER_FP.isBlank()) {
            return false;
        }
        Certificate leaf = signers[0].getSignerCertPath().getCertificates().get(0);
        String fingerprint = HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(leaf.getEncoded()));
        return fingerprint.equalsIgnoreCase(LicenseSeal.SIGNER_FP);
    }

    private static Path artifactPath() throws Exception {
        var source = LicenseSealCheck.class.getProtectionDomain().getCodeSource();
        if (source == null || source.getLocation() == null) {
            return null;
        }
        return Path.of(source.getLocation().toURI());
    }

    private static void halt() {
        Runtime.getRuntime().halt(ExitCodes.LICENSE_TERMINATED);
    }
}
