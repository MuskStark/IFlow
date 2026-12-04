package fan.summer.fengyu.plugin.webkiosk;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class AutoLoginTest {

    private static final KioskSettings.LoginSettings LOGIN = new KioskSettings.LoginSettings(
            true, "alice", "p\"ass\\word';", "", "", "", "");

    @Test
    void loginPageIsRecognisedByTheDefaultPattern() {
        var pattern = KioskSettings.LoginSettings.DISABLED.loginPattern();
        assertTrue(AutoLogin.isLoginPage("https://oa.example.com/login?redirect=%2Fdash", pattern));
        assertTrue(AutoLogin.isLoginPage("https://sso.example.com/cas/login?service=x", pattern));
        assertTrue(AutoLogin.isLoginPage("https://bank.example.com/SignIn", pattern));
        assertTrue(AutoLogin.isLoginPage("https://auth.example.com/oauth2/authorize", pattern));
        assertFalse(AutoLogin.isLoginPage("https://bank.example.com/bigscreen/index", pattern));
        assertFalse(AutoLogin.isLoginPage(null, pattern));
    }

    @Test
    void dashboardUrlsWithAuthLikeWordsDoNotFalsePositive() {
        var pattern = KioskSettings.LoginSettings.DISABLED.loginPattern();
        assertFalse(AutoLogin.isLoginPage("https://oa.example.com/author/index", pattern));
        assertFalse(AutoLogin.isLoginPage("https://bank.example.com/cascade/screen", pattern));
        assertFalse(AutoLogin.isLoginPage("https://x.example.com/summary", pattern));
        // …while a real SSO / CAS entry is still recognised.
        assertTrue(AutoLogin.isLoginPage("https://sso.examplecorp.com/dashboard", pattern));
        assertTrue(AutoLogin.isLoginPage("https://bank.example.com/cas/login?service=x", pattern));
    }

    @Test
    void fillScriptEmbedsCredentialsAsEscapedJson() {
        String script = AutoLogin.fillScript(LOGIN);

        // The password arrives as a JSON string literal: its quote/backslash are escaped, so it
        // cannot terminate the literal and inject script.
        assertTrue(script.contains("\"pass\":\"p\\\"ass\\\\word';\""), script);
        assertTrue(script.contains("\"user\":\"alice\""));
        assertTrue(script.contains("\"waitMs\":" + 20_000L));
    }

    @Test
    void fillScriptUsesSelectorsWhenConfiguredAndHeuristicsOtherwise() {
        String explicit = AutoLogin.fillScript(new KioskSettings.LoginSettings(
                true, "a", "b", "#user", "#pass", "#btn", ""));
        assertTrue(explicit.contains("\"userSelector\":\"#user\""));
        assertTrue(explicit.contains("\"submitSelector\":\"#btn\""));

        String heuristic = AutoLogin.fillScript(new KioskSettings.LoginSettings(true, "a", "b", "", "", "", ""));
        assertTrue(heuristic.contains("\"userSelector\":null"));
        assertTrue(heuristic.contains("input[type=\"password\"]"));
        // Controlled inputs need the native setter + events, not a plain `.value =` assignment.
        assertTrue(heuristic.contains("Object.getOwnPropertyDescriptor(proto, 'value').set"));
        assertTrue(heuristic.contains("new Event('input', { bubbles: true })"));
    }

    @Test
    void credentialsRequireBothUserAndPassword() {
        assertTrue(LOGIN.hasCredentials());
        assertFalse(new KioskSettings.LoginSettings(true, "alice", "", "", "", "", "").hasCredentials());
        assertFalse(new KioskSettings.LoginSettings(true, "", "pw", "", "", "", "").hasCredentials());
        assertFalse(new KioskSettings.LoginSettings(false, "alice", "pw", "", "", "", "").hasCredentials());
    }

    @Test
    void customPatternOverridesTheDefault() {
        var pattern = new KioskSettings.LoginSettings(true, "a", "b", "", "", "", "/portal/index\\?gate=1").loginPattern();
        assertTrue(AutoLogin.isLoginPage("https://x.example.com/portal/index?gate=1", pattern));
        assertFalse(AutoLogin.isLoginPage("https://x.example.com/login", pattern));
    }
}
