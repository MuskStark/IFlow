package fan.summer.fengyu.build;

import fan.summer.fengyu.license.LicenseSeal;
import fan.summer.fengyu.startup.LicenseSealCheck;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.CodeSigner;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.Properties;
import java.util.jar.JarEntry;
import java.util.jar.Manifest;
import java.util.jar.JarFile;
import java.util.jar.JarOutputStream;
import java.util.zip.ZipEntry;

/**
 * Build-time sealer for the recurring license guard, run by exec-maven-plugin right after
 * {@link SpringFactoriesUnion} on the shaded fat jar (the jar path arrives as
 * {@code args[0]}).
 *
 * <p>When the build is sealed ({@code LicenseSeal.SEAL_ENABLED} — guard enabled and a
 * signing keystore configured in the gitignored {@code FengYu/license-build.properties}):
 * <ol>
 *   <li>every {@code fan/summer/fengyu/license/*.class} EXCEPT the plain bootstrappers
 *       ({@code Bootstrap}, {@code LicenseSeal} and their nested classes) is encrypted
 *       with AES-256-GCM into {@code META-INF/fengyu/license.bin} and its plain entry is
 *       removed — decompilers and auto-patchers find no license logic in the artifact;</li>
 *   <li>this tool's own entry is removed as well (build tooling does not ship);</li>
 *   <li>the jar is signed with {@code jarsigner} using the configured keystore — the JVM
 *       then refuses tampered entries at class-load time, and {@code Bootstrap} refuses
 *       stripped or re-signed artifacts at startup;</li>
 *   <li>the signer certificate fingerprint is verified against the baked
 *       {@link LicenseSeal#SIGNER_FP} so a keystore/properties mismatch fails the build
 *       instead of every customer install.</li>
 * </ol>
 *
 * <p>Unsealed builds (CI, placeholder properties) leave the jar untouched: the license
 * classes ship as plain bytecode and the runtime checks stay inert.
 */
public final class LicenseProtector {

    private static final String LICENSE_PACKAGE_RESOURCE = "fan/summer/fengyu/license/";
    /** Plain (non-vaulted) classes of the license package: simple names, nested classes included via prefix. */
    private static final String[] PLAIN_CLASSES = {"Bootstrap", "LicenseSeal"};
    private static final String SELF_ENTRY = "fan/summer/fengyu/build/LicenseProtector.class";
    private static final String DEFAULT_PROPERTIES = "license-build.properties";

    private LicenseProtector() {}

    public static void main(String[] args) throws Exception {
        if (args.length != 1) {
            throw new IllegalArgumentException("usage: LicenseProtector <shaded-jar>");
        }
        Path jar = Path.of(args[0]);
        if (!Files.isRegularFile(jar)) {
            System.err.println("license-protect: jar not found: " + jar + " — skipping");
            return;
        }
        if (!LicenseSeal.SEAL_ENABLED) {
            System.out.println("license-protect: guard disabled — jar left plain and unsigned");
            return;
        }
        // exec:java's working directory is the Maven invocation directory, not the module —
        // derive the module root from the jar path (target/<jar> → ..) unless overridden.
        Path propertiesPath = System.getProperty("license.properties") != null
                ? Path.of(System.getProperty("license.properties"))
                : jar.getParent().getParent().resolve(DEFAULT_PROPERTIES);
        Properties properties = readProperties(propertiesPath);
        String keystore = required(properties, "license.signing-keystore", propertiesPath);
        String alias = required(properties, "license.signing-alias", propertiesPath);
        String storepass = required(properties, "license.signing-storepass", propertiesPath);

        int sealed = seal(jar);
        verifyNoPlainReferencesToVaultedClasses(jar, sealedInternalNames(jar));
        applySealManifestAttribute(jar);
        sign(jar, keystore, alias, storepass);
        verifySignerFingerprint(jar);
        System.out.println("license-protect: sealed " + sealed + " license class(es) into "
                + LicenseSeal.BLOB_RESOURCE + " and signed the jar with alias '" + alias + "'");
    }

    /**
     * Rewrites the jar: license classes (minus the plain bootstrappers and this tool)
     * move into the encrypted vault blob, which is added as a new entry.
     *
     * @return the number of sealed classes
     */
    static int seal(Path jar) throws Exception {
        Map<String, byte[]> vault = new LinkedHashMap<>();
        Path output = jar.resolveSibling(jar.getFileName() + ".sealed");
        try (JarFile source = new JarFile(jar.toFile());
             JarOutputStream writer = new JarOutputStream(Files.newOutputStream(output))) {
            var entries = source.entries();
            while (entries.hasMoreElements()) {
                JarEntry entry = entries.nextElement();
                if (entry.isDirectory()) {
                    writer.putNextEntry(new ZipEntry(entry.getName()));
                    writer.closeEntry();
                    continue;
                }
                String name = entry.getName();
                if (name.equals(SELF_ENTRY)) {
                    continue; // build tooling does not ship
                }
                byte[] bytecode = readAll(source, entry);
                if (isVaultCandidate(name)) {
                    vault.put(name.replace('/', '.').substring(0, name.length() - ".class".length()), bytecode);
                    continue;
                }
                writer.putNextEntry(new ZipEntry(name));
                writer.write(bytecode);
                writer.closeEntry();
            }
            byte[] blob = LicenseSeal.encryptBlob(vault, LicenseSeal.blobKey());
            writer.putNextEntry(new ZipEntry(LicenseSeal.BLOB_RESOURCE));
            writer.write(blob);
            writer.closeEntry();
        }
        Files.move(output, jar, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        return vault.size();
    }

    /** True for license-package classes that must be encrypted (i.e. not the plain bootstrappers). */
    static boolean isVaultCandidate(String entryName) {
        if (!entryName.startsWith(LICENSE_PACKAGE_RESOURCE) || !entryName.endsWith(".class")) {
            return false;
        }
        String simple = entryName.substring(LICENSE_PACKAGE_RESOURCE.length(), entryName.length() - ".class".length());
        for (String plain : PLAIN_CLASSES) {
            if (simple.equals(plain) || simple.startsWith(plain + "$")) {
                return false;
            }
        }
        return true;
    }

    /**
     * True for the plain vault-bootstrapper classes ({@link #PLAIN_CLASSES}): they are the
     * SANCTIONED vault access points, so their resource-path strings for vaulted classes
     * (Bootstrap's reflective vault lookups) must not fail the gate.
     */
    private static boolean isPlainBootstrapperEntry(String entryName) {
        if (!entryName.startsWith(LICENSE_PACKAGE_RESOURCE) || !entryName.endsWith(".class")) {
            return false;
        }
        String simple = entryName.substring(LICENSE_PACKAGE_RESOURCE.length(), entryName.length() - ".class".length());
        for (String plain : PLAIN_CLASSES) {
            if (simple.equals(plain) || simple.startsWith(plain + "$")) {
                return true;
            }
        }
        return false;
    }

    /**
     * The slashed internal names of the classes just sealed into {@code jar}'s vault —
     * decrypted back out of the blob, so the checked set can never drift from what was
     * actually sealed. Production path only (a sealed {@code LicenseSeal} carries the key).
     */
    static Set<String> sealedInternalNames(Path jar) throws Exception {
        byte[] blob;
        try (JarFile sealed = new JarFile(jar.toFile())) {
            JarEntry blobEntry = sealed.getJarEntry(LicenseSeal.BLOB_RESOURCE);
            if (blobEntry == null) {
                throw new IllegalStateException("sealed jar is missing " + LicenseSeal.BLOB_RESOURCE);
            }
            try (InputStream in = sealed.getInputStream(blobEntry)) {
                blob = in.readAllBytes();
            }
        }
        Set<String> names = new LinkedHashSet<>();
        for (String dotted : LicenseSeal.decryptBlob(blob, LicenseSeal.blobKey()).keySet()) {
            names.add(dotted.replace('.', '/'));
        }
        return names;
    }

    /**
     * Fails the build when any class that remains PLAIN in the sealed jar references a
     * vaulted license class. The vault is reachable ONLY through {@code Bootstrap}'s
     * dedicated class loader (which serves {@code LicenseGuard} and the bridge beans it
     * registers), so a plain reference — a constant-pool entry or even just a constructor
     * parameter type — would throw {@code NoClassDefFoundError} at runtime, during Spring
     * bean creation: the customer sees a dead backend instead of a failed build.
     */
    static void verifyNoPlainReferencesToVaultedClasses(Path jar, Set<String> vaultedInternalNames)
            throws Exception {
        Map<String, String> violations = new LinkedHashMap<>();
        try (JarFile sealed = new JarFile(jar.toFile())) {
            var entries = sealed.entries();
            while (entries.hasMoreElements()) {
                JarEntry entry = entries.nextElement();
                String name = entry.getName();
                if (entry.isDirectory() || name.equals(LicenseSeal.BLOB_RESOURCE) || isPlainBootstrapperEntry(name)) {
                    continue;
                }
                for (String referenced : vaultedReferences(readAll(sealed, entry), vaultedInternalNames)) {
                    violations.put(name, referenced);
                }
            }
        }
        if (!violations.isEmpty()) {
            throw new IllegalStateException(
                    "sealed build would not link — plain classes reference vaulted license classes "
                            + "(NoClassDefFoundError at runtime, bean creation dies before the web port opens): "
                            + violations.entrySet().stream()
                                    .map(e -> e.getKey() + " -> " + e.getValue())
                                    .collect(java.util.stream.Collectors.joining("; "))
                            + ". Move the reference behind a Bootstrap-registered vault bean "
                            + "(see FleetAccessBridge / fan.summer.fengyu.fleet.FleetBakedIdentityProvider).");
        }
    }

    /**
     * The vaulted internal names (if any) referenced by raw class-file bytes: finds
     * {@code fan/summer/fengyu/license/} prefixes and checks whether the full internal
     * name that follows is one of the vaulted ones.
     */
    static Set<String> vaultedReferences(byte[] bytecode, Set<String> vaultedInternalNames) {
        Set<String> hits = new LinkedHashSet<>();
        int from = 0;
        while (true) {
            int at = indexOf(bytecode, LICENSE_PACKAGE_RESOURCE_ASCII, from);
            if (at < 0) {
                return hits;
            }
            int nameStart = at + LICENSE_PACKAGE_RESOURCE_ASCII.length;
            int end = nameStart;
            while (end < bytecode.length && isNameByte(bytecode[end])) {
                end++;
            }
            String candidate = LICENSE_PACKAGE_RESOURCE
                    + new String(bytecode, nameStart, end - nameStart, java.nio.charset.StandardCharsets.US_ASCII);
            if (vaultedInternalNames.contains(candidate)) {
                hits.add(candidate);
            }
            from = end;
        }
    }

    /** {@code fan/summer/fengyu/license/} as ASCII bytes for the raw byte scan. */
    private static final byte[] LICENSE_PACKAGE_RESOURCE_ASCII =
            LICENSE_PACKAGE_RESOURCE.getBytes(java.nio.charset.StandardCharsets.US_ASCII);

    /** Internal-name characters: class-file names use {@code A-Za-z0-9}, {@code _}, {@code $}, {@code /}. */
    private static boolean isNameByte(byte b) {
        return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')
                || b == '_' || b == '$' || b == '/';
    }

    private static int indexOf(byte[] data, byte[] pattern, int from) {
        outer:
        for (int i = from; i <= data.length - pattern.length; i++) {
            for (int j = 0; j < pattern.length; j++) {
                if (data[i + j] != pattern[j]) {
                    continue outer;
                }
            }
            return i;
        }
        return -1;
    }

    /**
     * Writes the aggregate seal ({@link LicenseSealCheck#computeSeal}) into the manifest
     * as {@code FengYu-License-Seal}. The manifest is covered by the jarsigner signature,
     * so rewriting it without the private key breaks the artifact's verifiability — while
     * at runtime {@code LicenseSealCheck} recomputes the aggregate and halts on mismatch.
     */
    private static void applySealManifestAttribute(Path jar) throws Exception {
        String seal;
        Manifest manifest;
        try (JarFile source = new JarFile(jar.toFile(), false)) {
            seal = LicenseSealCheck.computeSeal(source);
            manifest = source.getManifest() != null ? source.getManifest() : new Manifest();
        }
        manifest.getMainAttributes().putValue(LicenseSealCheck.MANIFEST_ATTRIBUTE, seal);
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        manifest.write(buffer);
        byte[] manifestBytes = buffer.toByteArray();
        Path output = jar.resolveSibling(jar.getFileName() + ".manifest");
        try (JarFile source = new JarFile(jar.toFile(), false);
             JarOutputStream writer = new JarOutputStream(Files.newOutputStream(output))) {
            writer.putNextEntry(new ZipEntry("META-INF/"));
            writer.closeEntry();
            writer.putNextEntry(new ZipEntry("META-INF/MANIFEST.MF"));
            writer.write(manifestBytes);
            writer.closeEntry();
            // NOTE: directory entries MUST survive this rewrite — Spring's classpath*
            // enumeration resolves the scan root through them, and a jar without them
            // yields zero component-scan candidates (the guard would silently vanish).
            for (var entries = source.entries(); entries.hasMoreElements(); ) {
                JarEntry entry = entries.nextElement();
                if (entry.isDirectory()) {
                    if (!entry.getName().equals("META-INF/")) {
                        writer.putNextEntry(new ZipEntry(entry.getName()));
                        writer.closeEntry();
                    }
                    continue;
                }
                if (entry.getName().equals("META-INF/MANIFEST.MF")) {
                    continue;
                }
                writer.putNextEntry(new ZipEntry(entry.getName()));
                writer.write(readAll(source, entry));
                writer.closeEntry();
            }
        }
        Files.move(output, jar, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        System.out.println("license-protect: manifest seal attribute applied (" + seal.substring(0, 16) + "...)");
    }

    private static void sign(Path jar, String keystore, String alias, String storepass) throws Exception {
        String jarsigner = Path.of(System.getProperty("java.home"), "bin", "jarsigner").toString();
        Process process = new ProcessBuilder(jarsigner,
                "-keystore", keystore,
                "-storepass", storepass,
                jar.toString(),
                alias).inheritIO().start();
        if (process.waitFor() != 0) {
            throw new IllegalStateException("jarsigner failed — refusing to ship an unsigned sealed build");
        }
    }

    /** The signed jar's signer certificate must match the fingerprint baked at regen time. */
    private static void verifySignerFingerprint(Path jar) throws Exception {
        try (JarFile signed = new JarFile(jar.toFile(), true)) {
            JarEntry entry = signed.getJarEntry("fan/summer/fengyu/license/Bootstrap.class");
            if (entry == null) {
                throw new IllegalStateException("bootstrap entry missing after signing");
            }
            try (InputStream in = signed.getInputStream(entry)) {
                in.readAllBytes();
            }
            CodeSigner[] signers = entry.getCodeSigners();
            if (signers == null || signers.length == 0) {
                throw new IllegalStateException("jar is not signed after jarsigner — refusing to ship");
            }
            Certificate leaf = signers[0].getSignerCertPath().getCertificates().get(0);
            String fingerprint = HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256").digest(leaf.getEncoded()));
            if (!fingerprint.equalsIgnoreCase(LicenseSeal.SIGNER_FP)) {
                throw new IllegalStateException("signer certificate fingerprint " + fingerprint
                        + " does not match the baked LicenseSeal.SIGNER_FP " + LicenseSeal.SIGNER_FP
                        + " — license-build.properties and the keystore are out of sync");
            }
        }
    }

    private static Properties readProperties(Path path) throws Exception {
        if (!Files.isRegularFile(path)) {
            throw new IllegalStateException("sealed build requires " + path.toAbsolutePath()
                    + " with license.signing-* entries — not found");
        }
        Properties properties = new Properties();
        try (InputStream in = Files.newInputStream(path)) {
            properties.load(in);
        }
        return properties;
    }

    private static String required(Properties properties, String key, Path source) {
        String value = properties.getProperty(key, "").trim();
        if (value.isEmpty()) {
            throw new IllegalStateException("sealed build requires '" + key + "' in " + source.toAbsolutePath());
        }
        return value;
    }

    private static byte[] readAll(JarFile jar, JarEntry entry) throws Exception {
        try (InputStream in = jar.getInputStream(entry)) {
            return in.readAllBytes();
        }
    }
}
