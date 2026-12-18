package fan.summer.fengyu.plugin.webkiosk;

/**
 * The {@code kiosk_open} payload handed to the backend broker. The desktop shell owns the actual
 * window, so this carries everything the shell needs: the page, the memory-guard limits, the
 * watchdog switch, the automatic-login settings and the plugin's persistent UI injection.
 *
 * <p>The {@link Login} password travels only inside this object, only in {@code kiosk_open}; it
 * never appears in any other op, response, log line or exception message. The {@link Injection}
 * css/script are likewise never logged anywhere.
 *
 * @param id           kiosk instance id (the plugin runs exactly one)
 * @param url          absolute http(s) page to display
 * @param limits       memory-guard thresholds
 * @param autoRelaunch relaunch the window when the shell observes it gone or crashed
 * @param login        automatic login settings, or {@code null} when no usable credentials exist
 * @param uiInjection  the plugin-owned {@code webkiosk.ui} injection (monitoring panel, zoom
 *                     badge, auto-enter steps), applied by the shell on every real page load
 */
record OpenRequest(
        String id,
        String url,
        Limits limits,
        boolean autoRelaunch,
        Login login,
        Injection uiInjection) {

    /** Memory-guard thresholds; the shell reloads the page before any of them trips. */
    record Limits(
            int heapLimitMb,
            int nodeLimit,
            int maxSessionMinutes,
            int checkIntervalSeconds,
            int minReloadIntervalSeconds) {}

    /**
     * Automatic login form settings; selectors may be empty (= the shell auto-detects). Sent only
     * when automatic login is enabled and both a user name and a stored password exist.
     */
    record Login(
            boolean enabled,
            String username,
            String password,
            String userSelector,
            String passwordSelector,
            String submitSelector,
            String urlPattern) {}

    /**
     * One persistent injection: the shell re-applies it (css into a keyed {@code <style>}
     * element, script into the page's main world) on every real page load. Always the single
     * {@code webkiosk.ui} item assembled by {@link KioskUiAssets}.
     */
    record Injection(String name, String css, String script) {}
}
