package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.webkiosk.contract.WebKioskContract.KioskConfig;
import fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class KioskSettingsTest {

    private static SaveSettingsInput save(String url, Integer heapMb, Boolean autoLogin, String user,
                                          String password, Boolean clearPassword) {
        return new SaveSettingsInput(url, null, heapMb, null, null, null, null, null, autoLogin, user, password,
                clearPassword, null, null, null, null, null);
    }

    @Test
    void defaultsGuardARealisticDashboard() {
        KioskSettings d = KioskSettings.defaults();
        assertEquals(1536, d.heapLimitMb());
        assertEquals(600_000, d.nodeLimit());
        assertEquals(360, d.maxSessionMinutes());
        assertTrue(d.autoRelaunch());
        assertFalse(d.autoLogin().enabled());
        assertEquals("", d.url());
    }

    @Test
    void applyMergesOnlyProvidedFields() {
        KioskSettings s = KioskSettings.defaults().apply(save("https://dash.example.com/screen", 1024, null, null, null, null));
        assertEquals("https://dash.example.com/screen", s.url());
        assertEquals(1024, s.heapLimitMb());
        assertEquals(600_000, s.nodeLimit());          // untouched
        assertTrue(s.autoRelaunch());                  // untouched

        KioskSettings again = s.apply(save(null, null, null, null, null, null));
        assertEquals("https://dash.example.com/screen", again.url());
        assertEquals(1024, again.heapLimitMb());
    }

    @Test
    void browserPathOmittedKeepsStoredPathAndBlankClearsBackToAutoDetect() {
        SaveSettingsInput withBrowser = new SaveSettingsInput("https://a.example/", "/usr/bin/google-chrome",
                null, null, null, null, null, null, null, null, null, null, null, null, null, null, null);
        KioskSettings saved = KioskSettings.defaults().apply(withBrowser);
        assertEquals("/usr/bin/google-chrome", saved.browserPath());

        // A partial save without the field keeps the stored browser…
        KioskSettings kept = saved.apply(save("https://a.example/", null, null, null, null, null));
        assertEquals("/usr/bin/google-chrome", kept.browserPath());

        // …while the panel's explicit Auto choice (blank) clears back to auto-detect.
        SaveSettingsInput autoChoice = new SaveSettingsInput("https://a.example/", "  ",
                null, null, null, null, null, null, null, null, null, null, null, null, null, null, null);
        assertEquals("", saved.apply(autoChoice).browserPath());
    }

    @Test
    void numericFieldsAreClampedToTheirContractRange() {
        KioskSettings s = KioskSettings.defaults().apply(save("http://a.example/", 1, null, null, null, null));
        assertEquals(128, s.heapLimitMb());
        KioskSettings high = KioskSettings.defaults().apply(save("http://a.example/", 999_999, null, null, null, null));
        assertEquals(8192, high.heapLimitMb());
    }

    @Test
    void urlMustBeAbsoluteHttp() {
        for (String bad : new String[] { "", "   ", "dashboard.example.com", "ftp://x.example/", "javascript:alert(1)", "file:///etc/passwd" }) {
            IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
                    () -> KioskSettings.defaults().apply(save(bad, null, null, null, null, null)), bad);
            assertEquals(KioskSettings.ERR_URL, e.getMessage());
        }
    }

    @Test
    void urlWithNonAsciiQueryIsPercentEncoded() {
        KioskSettings s = KioskSettings.defaults().apply(
                save("https://dash.example.com/screen?dept=销售一部&region= east", null, null, null, null, null));
        assertEquals("https://dash.example.com/screen?dept=%E9%94%80%E5%94%AE%E4%B8%80%E9%83%A8&region=%20east", s.url());
    }

    @Test
    void passwordIsKeptAcrossSavesAndNeverExposed() {
        KioskSettings withPassword = KioskSettings.defaults().apply(
                save("https://a.example/", null, true, "alice", "s3cret!", null));
        assertTrue(withPassword.autoLogin().hasPassword());

        // A later save that leaves the password blank keeps the stored one.
        KioskSettings renamed = withPassword.apply(save("https://a.example/", null, null, "bob", "", null));
        assertEquals("bob", renamed.autoLogin().username());
        assertEquals("s3cret!", renamed.autoLogin().password());

        KioskConfig config = renamed.toConfig();
        assertTrue(config.autoLogin().hasPassword());
        assertFalse(config.autoLogin().toString().contains("s3cret!"));

        KioskSettings cleared = renamed.apply(save(null, null, null, null, null, true));
        assertEquals("", cleared.autoLogin().password());
        assertFalse(cleared.autoLogin().hasPassword());
    }

    @Test
    void disablingAutoLoginDropsTheStoredPassword() {
        KioskSettings s = KioskSettings.defaults().apply(save("https://a.example/", null, true, "alice", "pw", null))
                .apply(save(null, null, false, null, null, null));
        assertFalse(s.autoLogin().enabled());
        assertEquals("", s.autoLogin().password());
        assertFalse(s.toConfig().autoLogin().hasPassword());
    }

    @Test
    void invalidLoginPatternIsRejected() {
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class, () -> KioskSettings.defaults()
                .apply(new SaveSettingsInput("https://a.example/", null, null, null, null, null, null, null,
                        null, null, null, null, null, null, null, "([unclosed", null)));
        assertEquals(KioskSettings.ERR_LOGIN_PATTERN, e.getMessage());
    }

    @Test
    void loginPatternFallsBackToTheDefault() {
        assertEquals(KioskSettings.DEFAULT_LOGIN_URL_PATTERN,
                new KioskSettings.LoginSettings(false, "", "", "", "", "", "  ").loginPattern().pattern());
        assertEquals(KioskSettings.DEFAULT_LOGIN_URL_PATTERN,
                new KioskSettings.LoginSettings(false, "", "", "", "", "", "([unclosed").loginPattern().pattern());
    }

    @Test
    void extraArgsAreTokenizedWithQuotes() {
        KioskSettings s = new KioskSettings("https://a.example/", "", 1024, 1000, 0, 15, 60, true,
                KioskSettings.LoginSettings.DISABLED, "  --window-position=1920,0   \"--window-name=Big Screen\" ");
        assertEquals(List.of("--window-position=1920,0", "--window-name=Big Screen"), s.extraArgsList());
        assertNull(s.toConfig().browserPath());
    }
}
