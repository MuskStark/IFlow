package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.webkiosk.contract.WebKioskContract.EnterStepInput;
import fan.summer.webkiosk.contract.WebKioskContract.KioskConfig;
import fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class KioskSettingsTest {

    private static SaveSettingsInput save(String url, Integer heapMb, Boolean autoLogin, String user,
                                          String password, Boolean clearPassword) {
        return new SaveSettingsInput(url, heapMb, null, null, null, null, null, autoLogin, user,
                password, clearPassword, null, null, null, null, null, null, null);
    }

    private static SaveSettingsInput saveWithSteps(String url, List<EnterStepInput> steps,
                                                   Boolean enabled, String donePattern) {
        return new SaveSettingsInput(url, null, null, null, null, null, null, null, null,
                null, null, null, null, null, null, steps, enabled, donePattern);
    }

    private static EnterStepInput step(String selector, Integer waitMs, Boolean required) {
        return new EnterStepInput(selector, waitMs, required);
    }

    /** A settings object with a saved URL, so step-only saves can merge onto it. */
    private static KioskSettings withUrl() {
        return KioskSettings.defaults().apply(save("https://a.example/", null, null, null, null, null));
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
        assertFalse(d.enterStepsEnabled());
        assertEquals(List.of(), d.enterSteps());
        assertEquals("", d.enterDoneUrlPattern());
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
                .apply(new SaveSettingsInput("https://a.example/", null, null, null, null, null,
                        null, null, null, null, null, null, null, null, "([unclosed", null, null, null)));
        assertEquals(KioskSettings.ERR_LOGIN_PATTERN, e.getMessage());
    }

    @Test
    void loginPatternFallsBackToTheDefault() {
        assertEquals(KioskSettings.DEFAULT_LOGIN_URL_PATTERN,
                new KioskSettings.LoginSettings(false, "", "", "", "", "", "  ").loginPattern().pattern());
        assertEquals(KioskSettings.DEFAULT_LOGIN_URL_PATTERN,
                new KioskSettings.LoginSettings(false, "", "", "", "", "", "([unclosed").loginPattern().pattern());
    }

    // ---- auto-enter steps ---------------------------------------------------

    @Test
    void enterStepsAreStoredClampedAndReportedThroughTheConfig() {
        KioskSettings s = KioskSettings.defaults().apply(saveWithSteps("https://a.example/",
                List.of(step("#nav", 1200, true), step("button.present", null, null), step("  .tab  ", 0, false)),
                true, "present|bigscreen"));

        assertEquals(3, s.enterSteps().size());
        assertEquals(new KioskSettings.EnterStep("#nav", 1200, true), s.enterSteps().get(0));
        // null waitMs → the 500 default; null required → false
        assertEquals(new KioskSettings.EnterStep("button.present", 500, false), s.enterSteps().get(1));
        // selectors are trimmed; waitMs 0 stays 0 (no delay)
        assertEquals(new KioskSettings.EnterStep(".tab", 0, false), s.enterSteps().get(2));
        assertTrue(s.enterStepsEnabled());
        assertEquals("present|bigscreen", s.enterDoneUrlPattern());

        KioskConfig config = s.toConfig();
        assertEquals(3, config.enterSteps().size());
        assertEquals("button.present", config.enterSteps().get(1).selector());
        assertEquals(500, config.enterSteps().get(1).waitMs());
        assertFalse(config.enterSteps().get(1).required());
        assertTrue(config.enterStepsEnabled());
        assertEquals("present|bigscreen", config.enterDoneUrlPattern());
    }

    @Test
    void waitMsIsClampedIntoItsRange() {
        KioskSettings s = withUrl().apply(saveWithSteps(null,
                List.of(step("#a", -5, null), step("#b", 999_999, null)), null, null));
        assertEquals(0, s.enterSteps().get(0).waitMs());
        assertEquals(60_000, s.enterSteps().get(1).waitMs());
    }

    @Test
    void blankSelectorStepsAreDropped() {
        KioskSettings s = withUrl().apply(saveWithSteps(null,
                java.util.Arrays.asList(step("   ", null, null), step("#real", null, null), null),
                null, null));
        assertEquals(1, s.enterSteps().size());
        assertEquals("#real", s.enterSteps().get(0).selector());
    }

    @Test
    void aNullStepsListKeepsTheSavedOne() {
        KioskSettings s = withUrl().apply(saveWithSteps(null,
                List.of(step("#nav", null, null)), true, null));
        KioskSettings again = s.apply(save(null, null, null, null, null, null));
        assertEquals(s.enterSteps(), again.enterSteps(), "a null enterSteps list must keep the saved one");
        assertTrue(again.enterStepsEnabled());
    }

    @Test
    void aProvidedStepsListReplacesTheSavedOne() {
        KioskSettings s = withUrl().apply(saveWithSteps(null,
                List.of(step("#nav", null, null), step("#present", null, null)), null, null));
        KioskSettings replaced = s.apply(saveWithSteps(null, List.of(step("#only", null, null)), null, null));
        assertEquals(1, replaced.enterSteps().size());
        assertEquals("#only", replaced.enterSteps().get(0).selector());
    }

    @Test
    void moreThanTwentyStepsAreRejected() {
        List<EnterStepInput> tooMany = new ArrayList<>();
        for (int i = 0; i < 21; i++) tooMany.add(step("#s" + i, null, null));
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
                () -> withUrl().apply(saveWithSteps(null, tooMany, null, null)));
        assertEquals(KioskSettings.ERR_ENTER_STEPS, e.getMessage());

        List<EnterStepInput> exactlyTwenty = tooMany.subList(0, 20);
        assertEquals(20, withUrl().apply(saveWithSteps(null, exactlyTwenty, null, null)).enterSteps().size());
    }

    @Test
    void anOverlongSelectorIsRejected() {
        String longSelector = "#".repeat(KioskSettings.SELECTOR_MAX_LENGTH + 1);
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
                () -> withUrl().apply(saveWithSteps(null, List.of(step(longSelector, null, null)), null, null)));
        assertEquals(KioskSettings.ERR_ENTER_SELECTOR, e.getMessage());

        String atLimit = "#".repeat(KioskSettings.SELECTOR_MAX_LENGTH);
        assertEquals(1, withUrl().apply(saveWithSteps(null, List.of(step(atLimit, null, null)), null, null)).enterSteps().size());
    }

    @Test
    void anInvalidDoneUrlPatternIsRejected() {
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
                () -> withUrl().apply(saveWithSteps(null, List.of(), null, "([unclosed")));
        assertEquals(KioskSettings.ERR_ENTER_DONE_PATTERN, e.getMessage());
    }

    @Test
    void anInvalidDoneUrlPatternSurvivingInAHandEditedFileIsNotValidatedOnLoad() {
        // The store normalize path does not compile patterns (the page script treats an
        // unmatchable pattern as "never done"); only the save path rejects corruption.
        KioskSettings s = new KioskSettings("https://a.example/", 1536, 600_000, 360, 15, 60, true,
                KioskSettings.LoginSettings.DISABLED, List.of(), false, "([unclosed");
        assertEquals("([unclosed", SettingsStore.normalize(s).enterDoneUrlPattern());
    }

    @Test
    void disablingTheStepsKeepsTheListForTheNextEnable() {
        KioskSettings s = KioskSettings.defaults().apply(saveWithSteps("https://a.example/",
                List.of(step("#nav", null, null)), true, null));
        KioskSettings off = s.apply(saveWithSteps(null, null, false, null));
        assertFalse(off.enterStepsEnabled());
        assertEquals(1, off.enterSteps().size(), "the list survives a disable for the next enable");

        KioskConfig config = off.toConfig();
        assertFalse(config.enterStepsEnabled());
        assertNull(config.enterDoneUrlPattern(), "an empty pattern is surfaced as null");
    }
}
