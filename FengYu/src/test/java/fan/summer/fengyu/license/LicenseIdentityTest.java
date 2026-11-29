package fan.summer.fengyu.license;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Coverage for the stable per-installation identity: generated once and persisted,
 * adopted when a valid file already exists, replaced when malformed, and degraded to an
 * empty id (never an exception) when the runtime root is unusable.
 */
class LicenseIdentityTest {

    private static final Pattern ID = Pattern.compile("^[0-9a-fA-F]{64}$");

    @TempDir
    Path temp;

    @Test
    void generatesAStableIdAndPersistsIt() throws Exception {
        String first = LicenseIdentity.clientId(temp);
        assertTrue(ID.matcher(first).matches(), "generated id must be 64 hex chars");

        String second = LicenseIdentity.clientId(temp);
        assertEquals(first, second, "the id must be stable across loads");
        assertEquals(first,
                Files.readString(temp.resolve("license.client-id"), StandardCharsets.UTF_8).trim());
    }

    @Test
    void adoptsAnExistingValidIdFile() throws Exception {
        String preset = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
        Files.createDirectories(temp);
        Files.writeString(temp.resolve("license.client-id"), preset + "\n", StandardCharsets.UTF_8);

        assertEquals(preset, LicenseIdentity.clientId(temp));
    }

    @Test
    void replacesAMalformedIdFile() throws Exception {
        Files.createDirectories(temp);
        Files.writeString(temp.resolve("license.client-id"), "not-an-id", StandardCharsets.UTF_8);

        String id = LicenseIdentity.clientId(temp);
        assertTrue(ID.matcher(id).matches(), "malformed file must be replaced with a valid id");
    }

    @Test
    void unusableHomeYieldsAnEmptyIdInsteadOfThrowing() throws Exception {
        // A regular file where a directory is needed → createDirectories must fail.
        Path blocker = temp.resolve("blocker");
        Files.writeString(blocker, "x", StandardCharsets.UTF_8);

        assertEquals("", LicenseIdentity.clientId(blocker.resolve("root")));
    }
}
