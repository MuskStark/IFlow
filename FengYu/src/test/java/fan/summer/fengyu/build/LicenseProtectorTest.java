package fan.summer.fengyu.build;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Set;
import java.util.jar.JarEntry;
import java.util.jar.JarOutputStream;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Coverage for the sealed-build gate added after the 4.0.8/4.0.9 field failure: a plain
 * class that references a vaulted license class (even only as a constructor parameter
 * type) links fine until Spring resolves the bean's declared constructors on the customer
 * machine, then dies with {@code NoClassDefFoundError} — so {@code LicenseProtector} must
 * fail the build instead of shipping it.
 */
class LicenseProtectorTest {

    private static final String VICTIM = "fan/summer/fengyu/license/LicenseGuard";

    /** Writes a minimal jar with the given name/bytes entry pairs (need not be valid classes). */
    private static Path jarWith(Path dir, String[] names, byte[][] entries) throws Exception {
        Path jar = dir.resolve("probe.jar");
        try (JarOutputStream out = new JarOutputStream(Files.newOutputStream(jar))) {
            for (int i = 0; i < names.length; i++) {
                out.putNextEntry(new JarEntry(names[i]));
                out.write(entries[i]);
                out.closeEntry();
            }
        }
        return jar;
    }

    private static byte[] ascii(String s) {
        return s.getBytes(StandardCharsets.UTF_8);
    }

    @Test
    void plainReferenceToVaultedClassFailsTheBuild(@TempDir Path dir) throws Exception {
        Path jar = jarWith(dir,
                new String[] {"com/example/Referrer.class"},
                new byte[][] {ascii("classfile bytes mentioning " + VICTIM + " in its constant pool")});

        IllegalStateException failure = assertThrows(IllegalStateException.class,
                () -> LicenseProtector.verifyNoPlainReferencesToVaultedClasses(jar, Set.of(VICTIM)));
        assertTrue(failure.getMessage().contains("com/example/Referrer.class"), failure.getMessage());
        assertTrue(failure.getMessage().contains(VICTIM), failure.getMessage());
    }

    @Test
    void plainReferenceToAPlainLicenseClassIsAllowed(@TempDir Path dir) throws Exception {
        // LicenseSeal stays plain in sealed builds (PLAIN_CLASSES) — referencing it is fine.
        Path jar = jarWith(dir,
                new String[] {"fan/summer/fengyu/startup/LicenseSealCheck.class"},
                new byte[][] {ascii("references fan/summer/fengyu/license/LicenseSeal which is never vaulted")});
        assertDoesNotThrow(() ->
                LicenseProtector.verifyNoPlainReferencesToVaultedClasses(jar, Set.of(VICTIM)));
    }

    @Test
    void dottedNameStringsAreNotFlagged(@TempDir Path dir) throws Exception {
        // Bootstrap carries dotted Class.forName-style strings; only slashed internal
        // names resolve eagerly, so the gate must not flag the dotted form.
        Path jar = jarWith(dir,
                new String[] {"fan/summer/fengyu/license/Bootstrap.class"},
                new byte[][] {ascii("fan.summer.fengyu.license.LicenseGuard dotted lookup string")});
        assertDoesNotThrow(() ->
                LicenseProtector.verifyNoPlainReferencesToVaultedClasses(jar, Set.of(VICTIM)));
    }

    @Test
    void bootstrapperResourcePathStringsAreSanctioned(@TempDir Path dir) throws Exception {
        // Production Bootstrap holds the SLASHED resource path of the vaulted
        // FleetAccessBridge ("...license/FleetAccessBridge.class") for its reflective
        // vault lookup — a string, not a class reference. The plain bootstrappers are the
        // sanctioned vault access points and must not fail the gate.
        Path jar = jarWith(dir,
                new String[] {"fan/summer/fengyu/license/Bootstrap.class"},
                new byte[][] {ascii("vault lookup: fan/summer/fengyu/license/FleetAccessBridge.class")});
        assertDoesNotThrow(() ->
                LicenseProtector.verifyNoPlainReferencesToVaultedClasses(jar,
                        Set.of("fan/summer/fengyu/license/FleetAccessBridge", VICTIM)));
    }

    @Test
    void plainFleetClassReferencingVaultedNamesStillFails(@TempDir Path dir) throws Exception {
        // The bootstrapper exemption must not leak: any OTHER plain class with the same
        // string still fails the build.
        Path jar = jarWith(dir,
                new String[] {"fan/summer/fengyu/fleet/Cheater.class"},
                new byte[][] {ascii("vault lookup: fan/summer/fengyu/license/FleetAccessBridge.class")});
        assertThrows(IllegalStateException.class,
                () -> LicenseProtector.verifyNoPlainReferencesToVaultedClasses(jar,
                        Set.of("fan/summer/fengyu/license/FleetAccessBridge")));
    }

    @Test
    void scannerRecoversTheFullInternalNameIncludingNestedDollar() {
        byte[] bytes = ascii("x fan/summer/fengyu/license/FleetAccess$Baked y");
        Set<String> hits = LicenseProtector.vaultedReferences(
                bytes, Set.of("fan/summer/fengyu/license/FleetAccess$Baked"));
        assertEquals(Set.of("fan/summer/fengyu/license/FleetAccess$Baked"), hits);
    }

    @Test
    void scannerMissesPartialNames(@TempDir Path dir) throws Exception {
        // "LicenseGuardian" shares a prefix but is a different class — must not hit.
        byte[] bytes = ascii("fan/summer/fengyu/license/LicenseGuardian");
        assertTrue(LicenseProtector.vaultedReferences(bytes, Set.of(VICTIM)).isEmpty());
    }
}
