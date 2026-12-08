package fan.summer.fengyu.plugin.webkiosk;

/**
 * Failure of a broker round trip. {@code desktopUnavailable} marks the case where the backend has
 * no desktop shell attached (the app runs headless in a plain browser or IDE) — callers translate
 * it into the localized "desktop app only" error instead of a raw transport message.
 *
 * <p>Messages here are safe by construction: they carry transport facts (op name, HTTP status,
 * root I/O message) and never a request payload, so the login password cannot leak through them.
 */
final class KioskBrokerException extends Exception {

    private final boolean desktopUnavailable;

    KioskBrokerException(String message, boolean desktopUnavailable) {
        super(message);
        this.desktopUnavailable = desktopUnavailable;
    }

    KioskBrokerException(String message, Throwable cause, boolean desktopUnavailable) {
        super(message, cause);
        this.desktopUnavailable = desktopUnavailable;
    }

    /** true when the failure means "no desktop shell attached to this backend". */
    boolean desktopUnavailable() {
        return desktopUnavailable;
    }
}
