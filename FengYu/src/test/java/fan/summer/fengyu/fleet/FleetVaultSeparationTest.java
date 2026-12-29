package fan.summer.fengyu.fleet;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Regression test for the 4.0.8/4.0.9 sealed-portable startup failure: on sealed builds
 * every {@code fan/summer/fengyu/license} class except the vault bootstrappers is
 * encrypted into {@code META-INF/fengyu/license.bin} and its plain entry removed, and the
 * vault is reachable ONLY through {@code Bootstrap}'s dedicated class loader. Any plain
 * class that NAMES a license class — a constant-pool call site or merely a constructor
 * parameter type — failed to link during Spring bean creation
 * ({@code Resolution of declared constructors ... NoClassDefFoundError}), which killed the
 * backend before it reported its port.
 *
 * <p>{@code FleetAgent} used to reference {@code fan.summer.fengyu.license.FleetAccess}
 * and its nested {@code Baked} record directly; it now consumes the baked constants
 * through the plain {@link FleetBakedIdentityProvider} bridge
 * ({@code FleetAccessBridge}, registered from the vault by {@code Bootstrap}). This test
 * pins the boundary at the bytecode level, the only level that matters for linking.
 */
class FleetVaultSeparationTest {

    private static final byte[] LICENSE_RESOURCE_PREFIX =
            "fan/summer/fengyu/license/".getBytes(StandardCharsets.UTF_8);

    @Test
    void fleetClassesNeverNameALicenseClass() throws Exception {
        Path classesRoot = Paths.get(FleetAgent.class.getProtectionDomain()
                .getCodeSource().getLocation().toURI());
        Path fleetDir = classesRoot.resolve("fan/summer/fengyu/fleet");
        assertTrue(Files.isDirectory(fleetDir), "compiled fleet classes must be on the test classpath");

        List<String> offenders = new ArrayList<>();
        try (var files = Files.walk(fleetDir)) {
            for (Path file : files.filter(p -> p.toString().endsWith(".class")).toList()) {
                byte[] bytecode = Files.readAllBytes(file);
                if (contains(bytecode, LICENSE_RESOURCE_PREFIX)) {
                    offenders.add(fleetDir.relativize(file).toString());
                }
            }
        }
        assertEquals(List.of(), offenders,
                "fleet classes must not reference license classes (they are vaulted on sealed builds); "
                        + "route baked constants through FleetBakedIdentityProvider instead");
    }

    @Test
    void theBridgeAdaptsLicenseConstantsIntoThePlainRecord(@TempDir Path runtimeRoot) {
        // Unsealed (test/CI) classpath: the bridge is a plain scanned component. It must
        // expose the plain types only — its mere compilation proves the vault side can
        // implement the fleet interface.
        fan.summer.fengyu.license.FleetAccessBridge bridge = new fan.summer.fengyu.license.FleetAccessBridge();
        FleetBakedIdentityProvider provider = bridge;
        // Guard-disabled (test) build: baked() is null, the local fallback still resolves.
        FleetBakedIdentity baked = provider.baked();
        if (baked != null) {
            assertFalse(baked.deviceId().isBlank());
        }
        FleetBakedIdentity fallback = provider.fallbackIdentity(runtimeRoot);
        assertNotNull(fallback);
        assertEquals("", fallback.endpointBaseUrl());
        assertEquals(0, fallback.macKey().length);
    }

    @Test
    void plainRecordClonesTheKeyAndToleratesNulls() {
        byte[] key = {1, 2, 3};
        FleetBakedIdentity identity = new FleetBakedIdentity(" https://host:8443 ", key, " dev ", " mc ");
        assertEquals("https://host:8443", identity.endpointBaseUrl());
        assertEquals("dev", identity.deviceId());
        identity.macKey()[0] = 99; // must not leak into the record's defensive copy
        assertEquals(1, identity.macKey()[0]);
        assertEquals(FleetBakedIdentity.empty(), new FleetBakedIdentity(null, null, null, null));
    }

    private static boolean contains(byte[] data, byte[] pattern) {
        outer:
        for (int i = 0; i <= data.length - pattern.length; i++) {
            for (int j = 0; j < pattern.length; j++) {
                if (data[i + j] != pattern[j]) {
                    continue outer;
                }
            }
            return true;
        }
        return false;
    }
}
