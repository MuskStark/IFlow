package fan.summer.fengyu.plugin.webkiosk;

/**
 * The one seam between this worker and the backend kiosk broker. The worker is a thin proxy: every
 * panel call ends up as one of these four ops, and the desktop shell executes them.
 *
 * <p>Implementations own the transport and any credential handling. {@link HttpKioskBroker} is the
 * single production implementation (loopback HTTP JSON); tests use an in-memory fake, and a real
 * transport change means replacing one constructor call — nothing else in the plugin touches the
 * broker.
 */
interface KioskBroker {

    /**
     * Opens (or re-applies the configuration of) the kiosk window. Idempotent for an already
     * running kiosk with the same id.
     */
    KioskRuntime open(OpenRequest request) throws KioskBrokerException;

    /** Closes the kiosk window. A no-op when nothing runs. */
    KioskRuntime close(String id) throws KioskBrokerException;

    /** Snapshots the kiosk state for the given id. */
    KioskRuntime status(String id) throws KioskBrokerException;

    /** Reloads the kiosk page, recording {@code reason} with it. */
    KioskRuntime reload(String id, String reason) throws KioskBrokerException;
}
