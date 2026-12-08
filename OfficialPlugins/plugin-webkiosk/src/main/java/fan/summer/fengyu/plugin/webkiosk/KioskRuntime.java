package fan.summer.fengyu.plugin.webkiosk;

/**
 * The kiosk state as the desktop shell reports it — the {@code kiosk_status} answer, which the
 * broker also returns for the other ops. This is the raw runtime half of a {@code status} reply;
 * the manager merges it with the locally saved settings before responding to the panel.
 *
 * @param success          true when the op itself succeeded
 * @param state            running | stopped | restarting
 * @param url              page currently shown
 * @param title            title of the page currently shown
 * @param loggedIn         yes | no | unknown
 * @param reloadCount      reloads performed by the shell for this kiosk
 * @param lastReloadReason reason of the most recent reload
 * @param heapUsedMb       JavaScript heap currently used by the page, in MB
 * @param nodes            DOM nodes currently held by the page
 * @param lastError        most recent guard/relaunch error reported by the shell
 */
record KioskRuntime(
        boolean success,
        String state,
        String url,
        String title,
        String loggedIn,
        long reloadCount,
        String lastReloadReason,
        int heapUsedMb,
        long nodes,
        String lastError) {

    static final String STATE_RUNNING = "running";
    static final String STATE_STOPPED = "stopped";
    static final String STATE_RESTARTING = "restarting";

    static final String LOGGED_IN_YES = "yes";
    static final String LOGGED_IN_NO = "no";
    static final String LOGGED_IN_UNKNOWN = "unknown";

    static KioskRuntime stopped() {
        return new KioskRuntime(true, STATE_STOPPED, null, null, LOGGED_IN_UNKNOWN, 0, null, 0, 0, null);
    }
}
