package fan.summer.fengyu.license;

import org.junit.jupiter.api.Test;

import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Coverage for the vault plumbing: debugger flag detection, blob seal/unseal round-trip
 * with real class bytecode, wrong-key rejection, and defining vault classes through a
 * dedicated loader (same mechanism {@code Bootstrap} uses at runtime).
 */
class BootstrapTest {

    private static final byte[] KEY = "vault-test-key-0123456789abcdef0".getBytes(java.nio.charset.StandardCharsets.UTF_8);

    @Test
    void debuggerAndAgentFlagsAreDetected() {
        for (String flag : List.of("-javaagent:probe.jar", "-agentlib:jdwp=transport=dt_socket",
                "-agentpath:/tmp/agent.so", "-Xdebug", "-Xrunjdwp:transport=dt_socket", "-XX:+UseG1GC=jdwp-suffix")) {
            assertTrue(Bootstrap.debuggerDetected(List.of("--port=24056", flag)), flag + " must be detected");
        }
    }

    @Test
    void ordinaryLaunchFlagsAreNotFlaggedAsDebugging() {
        List<String> normal = List.of("--port=24056", "--token=abc", "-Dfengyu.mode=app", "-Xmx2g", "-XX:+UseG1GC");
        assertTrue(!Bootstrap.debuggerDetected(normal), "ordinary flags must pass");
    }

    private static byte[] guardBytecode() throws Exception {
        return licensePackageClasses().get("fan.summer.fengyu.license.LicenseGuard");
    }

    /**
     * The whole license package minus the plain bootstrappers — exactly what production's
     * LicenseProtector seals into the vault blob (cross-loader package-private access
     * fails otherwise).
     */
    private static Map<String, byte[]> licensePackageClasses() throws Exception {
        Path dir = Path.of(Bootstrap.class.getProtectionDomain().getCodeSource().getLocation().toURI())
                .resolve("fan/summer/fengyu/license");
        Map<String, byte[]> classes = new LinkedHashMap<>();
        try (var files = Files.list(dir)) {
            for (Path file : files.filter(f -> f.getFileName().toString().endsWith(".class")).toList()) {
                String simple = file.getFileName().toString().replace(".class", "");
                if (simple.equals("Bootstrap") || simple.startsWith("Bootstrap$")
                        || simple.equals("LicenseSeal") || simple.startsWith("LicenseSeal$")) {
                    continue;
                }
                classes.put("fan.summer.fengyu.license." + simple, Files.readAllBytes(file));
            }
        }
        return classes;
    }

    @Test
    void vaultBlobRoundTripsRealBytecode() throws Exception {
        byte[] bytecode = guardBytecode();
        Map<String, byte[]> sealed = Map.of("fan.summer.fengyu.license.LicenseGuard", bytecode);

        byte[] blob = LicenseSeal.encryptBlob(sealed, KEY);
        Map<String, byte[]> opened = LicenseSeal.decryptBlob(blob, KEY);

        assertArrayEquals(bytecode, opened.get("fan.summer.fengyu.license.LicenseGuard"));
    }

    @Test
    void vaultBlobRejectsAWrongKey() throws Exception {
        Map<String, byte[]> sealed = Map.of("fan.summer.fengyu.license.LicenseGuard", guardBytecode());
        byte[] blob = LicenseSeal.encryptBlob(sealed, KEY);
        byte[] otherKey = "different-key-0123456789abcdef00".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        assertThrows(Exception.class, () -> LicenseSeal.decryptBlob(blob, otherKey));
    }

    @Test
    void vaultLoaderDefinesAndInstantiatesTheGuard() throws Exception {
        // Seal the WHOLE package (production behavior): LicenseGuard's package-private
        // collaborators must come from the same loader or access checks fail.
        Map<String, byte[]> opened = LicenseSeal.decryptBlob(
                LicenseSeal.encryptBlob(licensePackageClasses(), KEY), KEY);

        // Child-first loader: in sealed production the parent cannot see the vault classes
        // (their plain entries are removed from the jar), so parent-first delegation never
        // shadows them. The test classpath still HAS them, so this test loader must look
        // locally first to reproduce the sealed behavior.
        ClassLoader vault = new ClassLoader(Bootstrap.class.getClassLoader()) {
            @Override
            protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
                byte[] bytecode = opened.get(name);
                if (bytecode == null) {
                    return super.loadClass(name, resolve);
                }
                Class<?> defined = findLoadedClass(name);
                if (defined == null) {
                    defined = defineClass(name, bytecode, 0, bytecode.length);
                }
                if (resolve) {
                    resolveClass(defined);
                }
                return defined;
            }
        };
        Class<?> guard = vault.loadClass("fan.summer.fengyu.license.LicenseGuard");

        assertNotEquals(LicenseGuard.class, guard, "vault class must come from its own loader");
        assertEquals("fan.summer.fengyu.license.LicenseGuard", guard.getName());
        Object instance = guard.getDeclaredConstructor().newInstance();
        assertNotNull(instance);
        assertNotEquals(Bootstrap.class.getClassLoader(), instance.getClass().getClassLoader());
    }
}
