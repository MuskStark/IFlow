package fan.summer.fengyu.plugin.webkiosk;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class BrowserResolverTest {

    @TempDir
    Path tmp;

    private static void touch(Path file) throws IOException {
        Files.createDirectories(file.getParent());
        Files.writeString(file, "stub");
        file.toFile().setExecutable(true);
    }

    @Test
    void windowsPrefersEdgeOverChromeAndHonoursProgramFilesEnv() throws IOException {
        Path pf86 = tmp.resolve("PF86");
        Path pf = tmp.resolve("PF64");
        touch(pf86.resolve("Microsoft/Edge/Application/msedge.exe"));
        touch(pf.resolve("Google/Chrome/Application/chrome.exe"));

        List<BrowserResolver.Candidate> found = BrowserResolver.detect(new BrowserResolver.SystemLayout(
                "windows 11", tmp, Map.of("ProgramFiles(x86)", pf86.toString(), "ProgramFiles", pf.toString()),
                        List.of(), List.of()));

        assertEquals(List.of("Microsoft Edge", "Google Chrome"),
                found.stream().map(BrowserResolver.Candidate::name).toList());
        assertEquals(pf86.resolve("Microsoft/Edge/Application/msedge.exe").toString(), found.get(0).path());
    }

    @Test
    void linuxScansPathDirectoriesInPreferenceOrder() throws IOException {
        Path bin = tmp.resolve("bin");
        touch(bin.resolve("chromium"));
        touch(bin.resolve("google-chrome"));

        List<BrowserResolver.Candidate> found = BrowserResolver.detect(
                new BrowserResolver.SystemLayout("linux", tmp, Map.of(), List.of(bin), List.of()));

        assertEquals(List.of("Google Chrome", "Chromium"),
                found.stream().map(BrowserResolver.Candidate::name).toList());
    }

    @Test
    void macLooksInsideApplicationBundles() throws IOException {
        Path apps = tmp.resolve("Applications");
        touch(apps.resolve("Google Chrome.app/Contents/MacOS/Google Chrome"));

        // Both the system folder and the user's own ~/Applications are scanned (and nothing else,
        // so the machine running the test cannot leak its real browsers into the result).
        Path userApps = tmp.resolve("home/Applications");
        touch(userApps.resolve("Microsoft Edge.app/Contents/MacOS/Microsoft Edge"));

        List<BrowserResolver.Candidate> found = BrowserResolver.detect(
                new BrowserResolver.SystemLayout("mac os x", tmp.resolve("home"), Map.of(), List.of(), List.of(apps)));

        assertEquals(List.of("Microsoft Edge", "Google Chrome"),
                found.stream().map(BrowserResolver.Candidate::name).toList());
        assertEquals(apps.resolve("Google Chrome.app/Contents/MacOS/Google Chrome").toString(), found.get(1).path());
    }

    @Test
    void resolveUsesTheOverrideWhenItExists() throws IOException {
        Path custom = tmp.resolve("custom-browser");
        touch(custom);

        assertEquals(custom.toAbsolutePath().toString(), BrowserResolver.resolve(custom.toString()).path());
    }

    @Test
    void resolveRejectsAMissingOverride() {
        assertThrows(IOException.class, () -> BrowserResolver.resolve(tmp.resolve("nope").toString()));
    }

    @Test
    void executableNamesMapToDisplayNames() {
        assertEquals("Microsoft Edge", BrowserResolver.nameFor("msedge.exe"));
        assertEquals("Google Chrome", BrowserResolver.nameFor("chrome.exe"));
        assertEquals("Chromium", BrowserResolver.nameFor("chromium-browser"));
        assertEquals("UOS Browser", BrowserResolver.nameFor("uos-browser"));
        assertEquals("weird-browser", BrowserResolver.nameFor("weird-browser"));
    }

    @Test
    void noBrowserInstalledYieldsAnEmptyList() {
        assertTrue(BrowserResolver.detect(
                new BrowserResolver.SystemLayout("windows 10", tmp, Map.of(), List.of(), List.of())).isEmpty());
    }
}
