package fan.summer.fengyu;

/**
 * Process exit codes used by {@link HeadlessLauncher} to coordinate with the Tauri sidecar
 * supervisor (or Web deployment restart logic).
 */
public final class ExitCodes {

    private ExitCodes() {}

    /** Setup wizard completed successfully — parent process should restart into APP mode. */
    public static final int SETUP_DONE = 0;

    /** Fatal startup error. */
    public static final int FATAL = 1;

    /**
     * The recurring authorization guard terminated the process after an expired grant
     * could not be re-authorized (authorization server unreachable). The desktop shell
     * recognizes this code and quits silently — no error dialog — matching the guard's
     * no-report contract; any other supervisor treats it as an ordinary fatal exit.
     */
    public static final int LICENSE_TERMINATED = 3;
}
