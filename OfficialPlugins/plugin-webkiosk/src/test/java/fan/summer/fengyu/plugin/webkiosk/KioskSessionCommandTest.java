package fan.summer.fengyu.plugin.webkiosk;

import org.junit.jupiter.api.Test;

import java.nio.file.Path;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class KioskSessionCommandTest {

    private static final Path PROFILE = Path.of("/data/browser-profile");
    private static final String URL = "https://dash.example.com/screen";

    private static KioskSettings settings(String extraArgs) {
        return new KioskSettings(URL, "", 1024, 1000, 60, 15, 60, true,
                KioskSettings.LoginSettings.DISABLED, extraArgs);
    }

    @Test
    void kioskCommandLocksFullscreenWithADedicatedProfileAndAnEphemeralDevToolsPort() {
        List<String> command = KioskSession.buildCommand("/usr/bin/google-chrome", PROFILE, URL, settings(""), false);

        assertEquals("/usr/bin/google-chrome", command.get(0));
        assertTrue(command.contains("--kiosk"), "the kiosk switch is what keeps the window fullscreen");
        assertTrue(command.contains("--user-data-dir=" + PROFILE), "a dedicated profile is what keeps the login");
        assertTrue(command.contains("--remote-debugging-port=0"));
        assertFalse(command.contains("--headless=new"));
        assertEquals(URL, command.get(command.size() - 1), "the page is the positional argument, always last");
    }

    @Test
    void reservedArgumentsCannotBeInjectedThroughExtraArgs() {
        List<String> command = KioskSession.buildCommand("/usr/bin/chromium", PROFILE, URL,
                settings("--remote-allow-origins=* --enable-automation --user-data-dir=/tmp/evil "
                        + "--remote-debugging-port=9222 --incognito --disable-web-security --headless=new "
                        + "--window-position=1920,0"), false);

        for (String reserved : List.of("--remote-allow-origins=*", "--enable-automation", "--user-data-dir=/tmp/evil",
                "--remote-debugging-port=9222", "--incognito", "--disable-web-security", "--headless=new")) {
            assertFalse(command.contains(reserved), reserved);
        }
        assertTrue(command.contains("--window-position=1920,0"), "harmless extras are passed through");
        // exactly one profile/port pair — the kiosk's own
        assertEquals(1, command.stream().filter(a -> a.startsWith("--user-data-dir=")).count());
        assertEquals(1, command.stream().filter(a -> a.startsWith("--remote-debugging-port=")).count());
    }

    @Test
    void headlessModeSwapsTheKioskSwitchAndKeepsEverythingElse() {
        List<String> command = KioskSession.buildCommand("/usr/bin/chromium", PROFILE, URL, settings(""), true);

        assertTrue(command.contains("--headless=new"));
        assertFalse(command.contains("--kiosk"));
        assertTrue(command.contains("--user-data-dir=" + PROFILE));
    }
}
