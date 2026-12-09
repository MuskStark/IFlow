package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.fengyu.sdk.PluginMessages;
import fan.summer.webkiosk.contract.WebKioskContract.KioskConfig;
import fan.summer.webkiosk.contract.WebKioskContract.ReloadOutput;
import fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput;
import fan.summer.webkiosk.contract.WebKioskContract.StartInput;
import fan.summer.webkiosk.contract.WebKioskContract.StatusOutput;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.nio.file.Path;

/**
 * Owns the saved settings and forwards kiosk operations to the {@link KioskBroker}; the desktop
 * shell owns the actual window, its login profile, the memory guard and the watchdog. At most one
 * kiosk exists per plugin — its id is fixed, and the broker/shell are the source of truth for the
 * runtime state, so there is no local session object left to track.
 *
 * <p>Failure mapping. A broker answer meaning "no desktop shell attached to this backend" becomes
 * the localized {@code bk.err.desktopUnavailable} message key (the handlers turn it into a typed
 * {@code INVALID_ARGUMENT} error); any other broker failure is recorded and reported inside the
 * returned status — a long-lived display treats "could not start" as a state, not an exception.
 */
public final class KioskManager {

    private static final Logger log = LoggerFactory.getLogger(KioskManager.class);

    /** The single kiosk this plugin controls. */
    public static final String KIOSK_ID = "fan.summer.webkiosk";

    private final Object lock = new Object();
    private final SettingsStore store;
    private final KioskBroker broker;
    private final PluginMessages msgs;
    /** Volatile so status() can read the saved settings while another call mutates them. */
    private volatile KioskSettings settings;
    /** Last broker failure message (already payload-free); shown by the next status. */
    private volatile String lastBrokerError;

    public KioskManager(Path dataDir, PluginMessages msgs, KioskBroker broker) {
        this.store = new SettingsStore(dataDir.resolve("settings.json"));
        this.msgs = msgs;
        this.broker = broker;
        this.settings = store.load();
    }

    public KioskConfig getSettings() {
        synchronized (lock) {
            return settings.toConfig();
        }
    }

    /**
     * Validates and persists the settings. They reach the shell with the next {@code kiosk_open}
     * (i.e. the next start of the kiosk window).
     *
     * @throws IllegalArgumentException with a {@code bk.err.*} message key when the input is invalid
     */
    public KioskConfig saveSettings(SaveSettingsInput input) throws IOException {
        KioskSettings next;
        synchronized (lock) {
            next = settings.apply(input);
            store.save(next);
            settings = next;
        }
        return next.toConfig();
    }

    /** Opens the kiosk window. A launch failure is reported in the returned status, not thrown. */
    public StatusOutput start(StartInput input) throws IOException {
        synchronized (lock) {
            if (input != null && input.url() != null && !input.url().isBlank()) {
                KioskSettings next = settings.withUrl(input.url());
                store.save(next);
                settings = next;
            }
            if (settings.url() == null || settings.url().isBlank()) {
                throw new IllegalArgumentException(KioskSettings.ERR_URL);
            }
            try {
                KioskRuntime runtime = broker.open(openRequest(settings));
                lastBrokerError = null;
                return status(runtime, msgs.get("bk.started"));
            } catch (KioskBrokerException failure) {
                if (failure.desktopUnavailable()) {
                    throw new IllegalArgumentException(KioskSettings.ERR_DESKTOP_UNAVAILABLE);
                }
                lastBrokerError = describe(failure);
                log.warn("kiosk open failed: {}", lastBrokerError);
                return status(null, msgs.get("bk.launchFailed"));
            }
        }
    }

    /** Closes the kiosk window. The login profile stays with the shell for the next start. */
    public StatusOutput stop() {
        synchronized (lock) {
            try {
                broker.close(KIOSK_ID);
                lastBrokerError = null;
                return status(null, msgs.get("bk.stopped"));
            } catch (KioskBrokerException failure) {
                if (failure.desktopUnavailable()) {
                    // Nothing the shell could close; report the plain stopped state.
                    return status(null, msgs.get("bk.notRunning"));
                }
                lastBrokerError = describe(failure);
                log.warn("kiosk close failed: {}", lastBrokerError);
                return status(null, msgs.get("bk.failed"));
            }
        }
    }

    public StatusOutput status() {
        return status(null, null);
    }

    /**
     * Merges the broker's {@code kiosk_status} with the locally saved settings. When the broker
     * itself is unreachable the kiosk is reported stopped, with the reason in {@code lastError}.
     */
    private StatusOutput status(KioskRuntime runtime, String summaryOverride) {
        KioskRuntime rt = runtime;
        String brokerFailure = null;
        if (runtime == null) {
            try {
                rt = broker.status(KIOSK_ID);
            } catch (KioskBrokerException failure) {
                rt = null;
                brokerFailure = failure.desktopUnavailable()
                        ? msgs.get(KioskSettings.ERR_DESKTOP_UNAVAILABLE)
                        : describe(failure);
            }
        }

        String state = rt == null ? KioskRuntime.STATE_STOPPED : rt.state();
        boolean running = KioskRuntime.STATE_RUNNING.equals(state);
        String error = rt == null || rt.lastError() == null ? null : rt.lastError();
        if (brokerFailure != null) {
            error = brokerFailure;
        } else {
            String remembered = lastBrokerError;
            if (error == null && remembered != null) {
                error = remembered;
            }
        }
        String summary;
        if (summaryOverride != null) {
            summary = summaryOverride;
        } else if (running) {
            summary = msgs.get("bk.running");
        } else if (KioskRuntime.STATE_RESTARTING.equals(state)) {
            summary = msgs.get("bk.restarting");
        } else {
            summary = msgs.get("bk.stoppedState");
        }
        return new StatusOutput(
                true,
                summary,
                running,
                state,
                rt == null ? null : rt.url(),
                rt == null ? null : rt.title(),
                rt == null ? KioskRuntime.LOGGED_IN_UNKNOWN : loggedIn(rt.loggedIn()),
                rt == null ? 0 : rt.heapUsedMb(),
                (int) (rt == null ? 0L : rt.nodes()),
                rt == null ? 1.0 : rt.zoomFactor(),
                rt == null ? 0 : rt.reloadCount(),
                rt == null ? null : rt.lastReloadReason(),
                error,
                settings.toConfig());
    }

    /**
     * Issues a reload through the broker. A reload failure is reported as
     * {@code success=false} plus a localized summary, never as a thrown error.
     */
    public ReloadOutput reload(String reason) {
        String effectiveReason = reason == null || reason.isBlank() ? "manual" : reason.trim();
        try {
            KioskRuntime rt = broker.reload(KIOSK_ID, effectiveReason);
            lastBrokerError = null;
            return new ReloadOutput(true, msgs.get("bk.reloaded"), rt == null ? 0 : rt.reloadCount());
        } catch (KioskBrokerException failure) {
            if (failure.desktopUnavailable()) {
                return new ReloadOutput(false, msgs.get("bk.reloadNoop"), 0);
            }
            lastBrokerError = describe(failure);
            log.warn("kiosk reload failed: {}", lastBrokerError);
            return new ReloadOutput(false, msgs.get("bk.reloadFailed"), 0);
        }
    }

    /** Maps the {@code kiosk_open} request from the saved settings. */
    private OpenRequest openRequest(KioskSettings settings) {
        KioskSettings.GuardLimits limits = settings.limits();
        OpenRequest.Login login = null;
        KioskSettings.LoginSettings autoLogin = settings.autoLogin();
        if (autoLogin != null && autoLogin.hasCredentials()) {
            login = new OpenRequest.Login(
                    true,
                    autoLogin.username(),
                    autoLogin.password(),
                    autoLogin.userSelector(),
                    autoLogin.passwordSelector(),
                    autoLogin.submitSelector(),
                    autoLogin.loginPattern().pattern());
        }
        return new OpenRequest(
                KIOSK_ID,
                settings.url(),
                new OpenRequest.Limits(limits.heapLimitMb(), limits.nodeLimit(), limits.maxSessionMinutes(),
                        limits.checkIntervalSeconds(), limits.minReloadIntervalSeconds()),
                settings.autoRelaunch(),
                login);
    }

    /** Normalizes whatever login state the shell reports onto the fixed yes/no/unknown vocabulary. */
    private static String loggedIn(String reported) {
        if (KioskRuntime.LOGGED_IN_YES.equals(reported) || KioskRuntime.LOGGED_IN_NO.equals(reported)) {
            return reported;
        }
        return KioskRuntime.LOGGED_IN_UNKNOWN;
    }

    /** Broker/transport facts only — never a request payload, so no credential can leak here. */
    private static String describe(Throwable failure) {
        String message = failure.getMessage();
        return message == null || message.isBlank() ? failure.getClass().getSimpleName() : message;
    }
}
