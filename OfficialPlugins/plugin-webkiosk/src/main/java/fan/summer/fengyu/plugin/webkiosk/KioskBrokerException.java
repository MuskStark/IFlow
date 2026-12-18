package fan.summer.fengyu.plugin.webkiosk;

/**
 * Failure of a broker round trip. {@code desktopUnavailable} marks the case where the backend has
 * no desktop shell attached (the app runs headless in a plain browser or IDE) — callers translate
 * it into the localized "desktop app only" error instead of a raw transport message.
 *
 * <p>{@code unsupportedOperation} marks the case where the attached backend/shell pair does not
 * know the op at all or refuses the plugin's privileged script ops ({@code FORBIDDEN} /
 * {@code INVALID_METHOD}, or an old shell's "unknown method" plain rejection) — the plugin treats
 * it as "this desktop build is too old for the plugin UI features" and degrades gracefully
 * (the kiosk still runs; only the on-page panel/badge/steps are missing).
 *
 * <p>Messages here are safe by construction: they carry transport facts (op name, HTTP status,
 * root I/O message) and never a request payload, so the login password cannot leak through them.
 */
final class KioskBrokerException extends Exception {

    private final boolean desktopUnavailable;
    private final boolean unsupportedOperation;

    KioskBrokerException(String message, boolean desktopUnavailable) {
        this(message, desktopUnavailable, false);
    }

    KioskBrokerException(String message, Throwable cause, boolean desktopUnavailable) {
        this(message, cause, desktopUnavailable, false);
    }

    private KioskBrokerException(String message, boolean desktopUnavailable, boolean unsupportedOperation) {
        super(message);
        this.desktopUnavailable = desktopUnavailable;
        this.unsupportedOperation = unsupportedOperation;
    }

    private KioskBrokerException(String message, Throwable cause, boolean desktopUnavailable,
            boolean unsupportedOperation) {
        super(message, cause);
        this.desktopUnavailable = desktopUnavailable;
        this.unsupportedOperation = unsupportedOperation;
    }

    /** Failure for an op the attached backend/shell pair cannot execute (too-old build). */
    static KioskBrokerException unsupported(String message) {
        return new KioskBrokerException(message, false, true);
    }

    /** true when the failure means "no desktop shell attached to this backend". */
    boolean desktopUnavailable() {
        return desktopUnavailable;
    }

    /** true when the failure means "this desktop build cannot execute this op at all". */
    boolean unsupportedOperation() {
        return unsupportedOperation;
    }
}
