package fan.summer.fengyu.plugin.webkiosk;

/**
 * The {@code kiosk_open} payload handed to the backend broker. The desktop shell owns the actual
 * window, so this carries everything the shell needs: the page, the memory-guard limits, the
 * watchdog switch and the automatic-login settings.
 *
 * <p>The {@link Login} password travels only inside this object, only in {@code kiosk_open}; it
 * never appears in any other op, response, log line or exception message.
 *
 * @param id           kiosk instance id (the plugin runs exactly one)
 * @param url          absolute http(s) page to display
 * @param limits       memory-guard thresholds
 * @param autoRelaunch relaunch the window when the shell observes it gone or crashed
 * @param login        automatic login settings, or {@code null} when no usable credentials exist
 */
record OpenRequest(
        String id,
        String url,
        Limits limits,
        boolean autoRelaunch,
        Login login) {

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
}
