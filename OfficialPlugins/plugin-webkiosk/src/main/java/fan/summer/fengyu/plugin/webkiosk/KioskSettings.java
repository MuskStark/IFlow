package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.webkiosk.contract.WebKioskContract.KioskConfig;
import fan.summer.webkiosk.contract.WebKioskContract.LoginConfig;
import fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput;

import java.net.URI;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;

/**
 * Effective kiosk configuration (the persisted model) plus the merge/validate rules that turn a
 * {@link SaveSettingsInput} into one. This is the only class that holds the login password; the
 * contract-facing {@link #toConfig()} view never exposes it, and the password leaves the worker
 * only inside {@code kiosk_open}'s {@code login} object.
 *
 * @param url                      absolute http(s) page the kiosk opens
 * @param heapLimitMb              reload once the page's JavaScript heap reaches this size
 * @param nodeLimit                reload once the page holds this many DOM nodes
 * @param maxSessionMinutes        reload at least this often (0 = off)
 * @param checkIntervalSeconds     seconds between memory samples
 * @param minReloadIntervalSeconds minimum seconds between two guard reloads
 * @param autoRelaunch             relaunch the window when the shell observes it gone or crashed
 * @param autoLogin                automatic login-form settings
 */
public record KioskSettings(
        String url,
        int heapLimitMb,
        int nodeLimit,
        int maxSessionMinutes,
        int checkIntervalSeconds,
        int minReloadIntervalSeconds,
        boolean autoRelaunch,
        LoginSettings autoLogin) {

    /**
     * Matches the URL of a typical login page; overridden by the user when a system differs. Each
     * keyword must sit between non-alphanumerics, so {@code /author/index} or {@code /cascade}
     * dashboards are not mistaken for {@code auth} / {@code cas} login pages.
     */
    public static final String DEFAULT_LOGIN_URL_PATTERN =
            "(?i)(^|[^a-z0-9])(login|log[-_]?in|sign[-_]?in|auth|passport|sso|cas)([^a-z0-9]|$)";

    /** Message keys raised by {@link #apply}; the handlers resolve them through the message bundle. */
    public static final String ERR_URL = "bk.err.url";
    public static final String ERR_LOGIN_PATTERN = "bk.err.loginPattern";
    public static final String ERR_DESKTOP_UNAVAILABLE = "bk.err.desktopUnavailable";

    /**
     * Automatic login settings. {@code password} is stored in the plugin's private data directory
     * and is deliberately absent from {@link LoginConfig}.
     */
    public record LoginSettings(
            boolean enabled,
            String username,
            String password,
            String userSelector,
            String passwordSelector,
            String submitSelector,
            String loginUrlPattern) {

        static final LoginSettings DISABLED = new LoginSettings(
                false, "", "", "", "", "", DEFAULT_LOGIN_URL_PATTERN);

        /** Regex over the page URL; a blank or corrupt pattern falls back to {@link #DEFAULT_LOGIN_URL_PATTERN}. */
        public Pattern loginPattern() {
            String source = loginUrlPattern == null || loginUrlPattern.isBlank()
                    ? DEFAULT_LOGIN_URL_PATTERN : loginUrlPattern.trim();
            try {
                return Pattern.compile(source);
            } catch (java.util.regex.PatternSyntaxException e) {
                return Pattern.compile(DEFAULT_LOGIN_URL_PATTERN);
            }
        }

        /** true when a password is stored (regardless of whether auto-login is on). */
        public boolean hasPassword() {
            return password != null && !password.isEmpty();
        }

        /** true when a user name and a password are available for an automatic login. */
        public boolean hasCredentials() {
            return enabled && username != null && !username.isBlank() && hasPassword();
        }
    }

    public static KioskSettings defaults() {
        return new KioskSettings(
                "",
                1536, 600_000,
                360,
                15, 60,
                true,
                LoginSettings.DISABLED);
    }

    /** Thresholds sent with {@code kiosk_open}; the shell's guard runs with them. */
    public record GuardLimits(int heapLimitMb, int nodeLimit, int maxSessionMinutes,
                              int checkIntervalSeconds, int minReloadIntervalSeconds) {}

    /** The same settings pointed at another page ({@code start} may pass a URL). */
    public KioskSettings withUrl(String nextUrl) {
        return new KioskSettings(normalizeUrl(nextUrl), heapLimitMb, nodeLimit, maxSessionMinutes,
                checkIntervalSeconds, minReloadIntervalSeconds, autoRelaunch, autoLogin);
    }

    public GuardLimits limits() {
        return new GuardLimits(heapLimitMb, nodeLimit, maxSessionMinutes, checkIntervalSeconds, minReloadIntervalSeconds);
    }

    /**
     * Merges a (partial) save request over this settings object. A null or blank string field keeps
     * its current value; numeric fields are clamped to their contract range; the stored password is
     * kept unless a new one is supplied, {@code clearPassword} is set, or auto-login is turned off.
     *
     * @throws IllegalArgumentException with a message key ({@code bk.err.*}) when the result is invalid
     */
    public KioskSettings apply(SaveSettingsInput in) {
        String nextUrl = in.url() == null || in.url().isBlank() ? url : in.url().trim();
        if (nextUrl.isEmpty()) {
            throw new IllegalArgumentException(ERR_URL);
        }
        nextUrl = normalizeUrl(nextUrl);

        LoginSettings current = autoLogin == null ? LoginSettings.DISABLED : autoLogin;
        boolean enabled = in.autoLoginEnabled() != null ? in.autoLoginEnabled() : current.enabled();
        String username = blankToEmpty(in.loginUsername(), current.username());
        String pattern = blankToEmpty(in.loginUrlPattern(), current.loginUrlPattern());
        if (!pattern.isBlank()) {
            try {
                Pattern.compile(pattern);
            } catch (PatternSyntaxException e) {
                throw new IllegalArgumentException(ERR_LOGIN_PATTERN);
            }
        }
        String password = in.loginPassword() != null && !in.loginPassword().isBlank()
                ? in.loginPassword()
                : current.password() == null ? "" : current.password();
        if (Boolean.TRUE.equals(in.clearPassword()) || !enabled) {
            password = "";
        }
        LoginSettings nextLogin = new LoginSettings(
                enabled,
                username,
                password,
                blankToEmpty(in.userSelector(), current.userSelector()),
                blankToEmpty(in.passwordSelector(), current.passwordSelector()),
                blankToEmpty(in.submitSelector(), current.submitSelector()),
                pattern);

        return new KioskSettings(
                nextUrl,
                clamp(in.heapLimitMb(), heapLimitMb, 128, 8192),
                clamp(in.nodeLimit(), nodeLimit, 10_000, 5_000_000),
                clamp(in.maxSessionMinutes(), maxSessionMinutes, 0, 10_080),
                clamp(in.checkIntervalSeconds(), checkIntervalSeconds, 5, 600),
                clamp(in.minReloadIntervalSeconds(), minReloadIntervalSeconds, 10, 3600),
                in.autoRelaunch() != null ? in.autoRelaunch() : autoRelaunch,
                nextLogin);
    }

    /** The contract-facing view: identical, minus the password (replaced by {@code hasPassword}). */
    public KioskConfig toConfig() {
        LoginSettings login = autoLogin == null ? LoginSettings.DISABLED : autoLogin;
        LoginConfig loginConfig = new LoginConfig(
                login.enabled(),
                login.username(),
                login.hasPassword(),
                emptyToNull(login.userSelector()),
                emptyToNull(login.passwordSelector()),
                emptyToNull(login.submitSelector()),
                login.loginPattern().pattern());
        return new KioskConfig(
                url, heapLimitMb, nodeLimit, maxSessionMinutes,
                checkIntervalSeconds, minReloadIntervalSeconds, autoRelaunch, loginConfig);
    }

    /**
     * Accepts only absolute http(s) URLs. Non-ASCII characters and spaces in the path, query or
     * fragment are percent-encoded (dashboard URLs routinely carry unencoded Chinese parameters),
     * so the shell receives a well-formed ASCII URL.
     */
    static String normalizeUrl(String raw) {
        java.util.regex.Matcher m = HTTP_URL.matcher(raw.trim());
        if (!m.matches()) {
            throw new IllegalArgumentException(ERR_URL);
        }
        try {
            URI uri = new URI(m.group(1), m.group(2), m.group(3),
                    strip(m.group(4), '?'), strip(m.group(5), '#'));
            return uri.toASCIIString();
        } catch (java.net.URISyntaxException e) {
            throw new IllegalArgumentException(ERR_URL);
        }
    }

    private static final java.util.regex.Pattern HTTP_URL = java.util.regex.Pattern.compile(
            "(?i)^(https?)://([^/?#]+)([^?#]*)(\\?[^#]*)?(#.*)?$");

    private static String strip(String value, char prefix) {
        return value == null ? null : value.substring(1);
    }

    private static int clamp(Integer requested, int current, int min, int max) {
        if (requested == null) {
            return current;
        }
        return Math.max(min, Math.min(max, requested));
    }

    private static String blankToEmpty(String requested, String current) {
        return requested == null || requested.isBlank() ? current == null ? "" : current : requested.trim();
    }

    private static String emptyToNull(String value) {
        return value == null || value.isEmpty() ? null : value;
    }
}
