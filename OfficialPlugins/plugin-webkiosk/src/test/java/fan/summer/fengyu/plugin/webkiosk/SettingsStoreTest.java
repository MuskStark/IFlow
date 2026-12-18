package fan.summer.fengyu.plugin.webkiosk;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermission;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class SettingsStoreTest {

    @TempDir
    Path tmp;

    @Test
    void roundTripKeepsEveryFieldIncludingTheLogin() throws IOException {
        SettingsStore store = new SettingsStore(tmp.resolve("settings.json"));
        KioskSettings saved = KioskSettings.defaults()
                .apply(new fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput(
                        "https://dash.example.com/screen", 2048, 300_000, 120, 20, 90, false,
                        true, "alice", "pw", false, "#u", "#p", "#s", "/login",
                        java.util.List.of(
                                new fan.summer.webkiosk.contract.WebKioskContract.EnterStepInput(
                                        "#nav", null, true),
                                new fan.summer.webkiosk.contract.WebKioskContract.EnterStepInput(
                                        "button.present", 800, null)),
                        true, "present|bigscreen"));

        store.save(saved);
        KioskSettings loaded = store.load();

        assertEquals(saved, loaded);
        assertTrue(loaded.autoLogin().hasPassword());
        assertEquals(2, loaded.enterSteps().size());
        assertEquals(new KioskSettings.EnterStep("#nav", 500, true), loaded.enterSteps().get(0));
        assertEquals(new KioskSettings.EnterStep("button.present", 800, false), loaded.enterSteps().get(1));
        assertTrue(loaded.enterStepsEnabled());
        assertEquals("present|bigscreen", loaded.enterDoneUrlPattern());
    }

    @Test
    void enterStepsFromAnOlderFileFallBackToSafeValues() throws IOException {
        // A file written before the auto-enter feature: no enterSteps/enterStepsEnabled/
        // enterDoneUrlPattern members at all.
        Path file = tmp.resolve("settings.json");
        Files.writeString(file, "{\"url\":\"https://a.example/\",\"heapLimitMb\":2048,"
                + "\"autoRelaunch\":true,\"autoLogin\":null}");

        KioskSettings loaded = new SettingsStore(file).load();

        assertEquals("https://a.example/", loaded.url());
        assertEquals(java.util.List.of(), loaded.enterSteps());
        assertFalse(loaded.enterStepsEnabled());
        assertEquals("", loaded.enterDoneUrlPattern());

        // A hand-edited file with half-written step rows normalizes instead of crashing.
        Path half = tmp.resolve("half.json");
        Files.writeString(half, "{\"url\":\"https://a.example/\",\"enterSteps\":["
                + "null,"
                + "{\"selector\":\"   \",\"waitMs\":100,\"required\":true},"
                + "{\"waitMs\":10,\"required\":true},"
                + "{\"selector\":\" #real \",\"waitMs\":9999999,\"required\":true}"
                + "],\"enterStepsEnabled\":true}");

        KioskSettings normalized = new SettingsStore(half).load();
        assertEquals(1, normalized.enterSteps().size());
        assertEquals(new KioskSettings.EnterStep("#real", 60_000, true), normalized.enterSteps().get(0));
    }

    @Test
    void missingOrCorruptFileYieldsDefaults() throws IOException {
        assertEquals(KioskSettings.defaults(), new SettingsStore(tmp.resolve("nope.json")).load());

        Path corrupt = tmp.resolve("settings.json");
        Files.writeString(corrupt, "{ not json");
        assertEquals(KioskSettings.defaults(), new SettingsStore(corrupt).load());
    }

    @Test
    void zeroedFieldsFromAnOlderFileFallBackToDefaults() throws IOException {
        Path file = tmp.resolve("settings.json");
        Files.writeString(file, "{\"url\":\"https://a.example/\",\"heapLimitMb\":0,\"nodeLimit\":0,"
                + "\"checkIntervalSeconds\":0,\"autoRelaunch\":true,\"autoLogin\":null,\"maxSessionMinutes\":0}");

        KioskSettings loaded = new SettingsStore(file).load();

        assertEquals("https://a.example/", loaded.url());
        assertEquals(KioskSettings.defaults().heapLimitMb(), loaded.heapLimitMb());
        assertEquals(KioskSettings.defaults().checkIntervalSeconds(), loaded.checkIntervalSeconds());
        assertFalse(loaded.autoLogin().enabled());
    }

    @Test
    void fieldsRemovedInThisVersionAreIgnoredWhenLoadingAnOlderFile() throws IOException {
        // A 4.0.x file that still carries the removed browserPath/extraArgs settings loads
        // cleanly: Gson drops the unknown members and everything else survives.
        Path file = tmp.resolve("settings.json");
        Files.writeString(file, "{\"url\":\"https://a.example/\",\"browserPath\":\"/usr/bin/chrome\","
                + "\"extraArgs\":\"--disable-gpu\",\"heapLimitMb\":2048,\"autoRelaunch\":true,"
                + "\"autoLogin\":{\"enabled\":false,\"username\":\"\",\"password\":\"\",\"userSelector\":\"\","
                + "\"passwordSelector\":\"\",\"submitSelector\":\"\",\"loginUrlPattern\":\"login\"}}");

        KioskSettings loaded = new SettingsStore(file).load();

        assertEquals("https://a.example/", loaded.url());
        assertEquals(2048, loaded.heapLimitMb());
        assertFalse(loaded.toString().contains("chrome"), "the removed browserPath must not survive");
        assertFalse(loaded.toString().contains("disable-gpu"), "the removed extraArgs must not survive");
    }

    @Test
    void settingsFileIsOwnerOnlyWherePosixApplies() throws IOException {
        Path file = tmp.resolve("settings.json");
        new SettingsStore(file).save(KioskSettings.defaults());

        try {
            Set<PosixFilePermission> perms = Files.getPosixFilePermissions(file);
            assertEquals(Set.of(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE), perms);
        } catch (UnsupportedOperationException windows) {
            // the user-profile ACL is the boundary there
        }
    }

    @Test
    void saveReplacesAnExistingFileAndLeavesNoTempBehind() throws IOException {
        Path file = tmp.resolve("settings.json");
        SettingsStore store = new SettingsStore(file);
        store.save(KioskSettings.defaults());
        KioskSettings changed = new KioskSettings("https://other.example/screen", 2048, 300_000,
                120, 20, 90, false, KioskSettings.LoginSettings.DISABLED,
                java.util.List.of(new KioskSettings.EnterStep("#nav", 500, false)), false, "");

        store.save(changed);

        assertEquals(changed, store.load());
        assertFalse(Files.exists(file.resolveSibling(file.getFileName() + ".tmp")),
                "the temp file must not survive the save");
    }

    @Test
    void atomicMoveFailureFallsBackToAPlainReplace() throws IOException {
        Path file = tmp.resolve("settings.json");
        Files.writeString(file, "{\"url\":\"https://stale.example/\"}");
        // Force the atomic variant to be unsupported, the way an exotic filesystem would.
        SettingsStore store = new SettingsStore(file) {
            @Override
            void moveOverTarget(Path temp, boolean atomic) throws IOException {
                if (atomic) {
                    throw new AtomicMoveNotSupportedException(temp.toString(), file.toString(), "test");
                }
                super.moveOverTarget(temp, false);
            }
        };

        store.save(KioskSettings.defaults());

        assertEquals(KioskSettings.defaults(), store.load());
        assertFalse(Files.exists(file.resolveSibling(file.getFileName() + ".tmp")),
                "the fallback move must still consume the temp file");
    }
}
