package fan.summer.fengyu.license;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Coverage for machine-code resolution (机器码): normalization/hashing golden vector,
 * per-platform source parsing (ioreg, reg query, Linux file chain), and silent
 * degradation when every source fails.
 */
class MachineCodeTest {

    @TempDir
    Path temp;

    @Test
    void hashingGoldenVector() {
        // Pinned with: printf '%s' 'test-hardware-uuid' | shasum -a 256
        assertEquals("48749c80edc7bfb8d6253f5dff9edef5ec3a00287644882a5d45efdffc4de06f",
                MachineCode.codeFromRaw("test-hardware-uuid"));
    }

    @Test
    void hashingNormalizesCaseAndWhitespace() {
        String lower = MachineCode.codeFromRaw("ABC-DEF-123");
        assertEquals(MachineCode.codeFromRaw("abc-def-123"), lower);
        assertEquals(MachineCode.codeFromRaw("  ABC-DEF-123\n"), lower);
        assertNotEquals("", lower);
    }

    @Test
    void blankSourcesYieldAnEmptyCode() {
        assertEquals("", MachineCode.codeFromRaw(null));
        assertEquals("", MachineCode.codeFromRaw("   "));
        assertEquals("", MachineCode.codeFromRaw(""));
    }

    @Test
    void parsesIoregPlatformUuid() {
        String ioreg = """
                +--o AppleSMC  <class AppleSMC, id 0x100000abc>
                      "IOPlatformSerialNumber" = "C02XYZ123ABC"
                      "IOPlatformUUID" = "2F3C969F-A1B2-4C3D-8E4F-567890ABCDEF"
                      "Board-ID" = "Mac-1234567890ABCDEF"
                """;
        assertEquals("2F3C969F-A1B2-4C3D-8E4F-567890ABCDEF",
                MachineCode.parseQuotedValue(ioreg, "IOPlatformUUID"));
        assertEquals("", MachineCode.parseQuotedValue(ioreg, "NonexistentKey"));
    }

    @Test
    void parsesRegQueryMachineGuid() {
        String reg = """
                HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography
                    MachineGuid    REG_SZ    3f2a9c1e-77aa-4b55-8c66-d0e1f2a3b4c5
                    MachineId    REG_SZ    2
                """;
        assertEquals("3f2a9c1e-77aa-4b55-8c66-d0e1f2a3b4c5",
                MachineCode.parseRegValue(reg, "MachineGuid"));
        assertEquals("", MachineCode.parseRegValue(reg, "NonexistentKey"));
    }

    private static final String MAC_UUID_LINE = "\"IOPlatformUUID\" = \"D5C4B3A2-1111-2222-3333-444455556666\"";

    @Test
    void macOsPathUsesIoregOutputOnly() {
        AtomicInteger fileReads = new AtomicInteger();
        String code = MachineCode.compute("Mac OS X",
                command -> MAC_UUID_LINE,
                path -> {
                    fileReads.incrementAndGet();
                    return "should-not-be-read";
                });

        assertEquals(MachineCode.codeFromRaw("D5C4B3A2-1111-2222-3333-444455556666"), code);
        assertEquals(0, fileReads.get(), "macOS must not consult file sources");
    }

    @Test
    void windowsPathUsesRegQueryOutputOnly() {
        String regOutput = "    MachineGuid    REG_SZ    6e6f6e65-4444-5555-6666-777788889999";
        String code = MachineCode.compute("Windows 11",
                command -> regOutput,
                path -> "should-not-be-read");

        assertEquals(MachineCode.codeFromRaw("6e6f6e65-4444-5555-6666-777788889999"), code);
    }

    @Test
    void linuxPrefersMachineIdThenFallsBack() throws Exception {
        // /etc/machine-id never exists in tests; both fallback files live in temp.
        Path dbus = temp.resolve("var-lib-dbus");
        Files.writeString(dbus, "D-BUS-MACHINE-ID\n", StandardCharsets.UTF_8);
        Path dmi = temp.resolve("sys-dmi");
        Files.writeString(dmi, "DMI-PRODUCT-UUID", StandardCharsets.UTF_8);

        String code = MachineCode.compute("Linux",
                command -> {
                    throw new AssertionError("Linux must not run commands");
                },
                path -> switch (path.toString()) {
                    case "/etc/machine-id", "/var/lib/dbus/machine-id" -> readUnchecked(dbus);
                    case "/sys/class/dmi/id/product_uuid" -> readUnchecked(dmi);
                    default -> "";
                });
        assertEquals(MachineCode.codeFromRaw("d-bus-machine-id"), code);

        // When even the DMI file is unreadable the code degrades to empty, never throws.
        String degraded = MachineCode.compute("Linux", command -> "", path -> "");
        assertEquals("", degraded);
    }

    @Test
    void failingCommandRunnerYieldsAnEmptyCode() {
        assertEquals("", MachineCode.compute("Mac OS X", command -> {
            throw new RuntimeException("boom");
        }, path -> ""));
    }

    private static String readUnchecked(Path path) {
        try {
            return Files.readString(path);
        } catch (IOException e) {
            return "";
        }
    }
}
