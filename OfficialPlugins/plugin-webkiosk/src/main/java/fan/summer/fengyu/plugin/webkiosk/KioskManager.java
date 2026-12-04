package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.fengyu.sdk.PluginMessages;
import fan.summer.webkiosk.contract.WebKioskContract.BrowserInfo;
import fan.summer.webkiosk.contract.WebKioskContract.DetectOutput;
import fan.summer.webkiosk.contract.WebKioskContract.KioskConfig;
import fan.summer.webkiosk.contract.WebKioskContract.ReloadOutput;
import fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput;
import fan.summer.webkiosk.contract.WebKioskContract.StartInput;
import fan.summer.webkiosk.contract.WebKioskContract.StatusOutput;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

/**
 * Owns the single kiosk session and the saved settings. At most one kiosk runs per worker;
 * RPC threads reach it only through this class (all transitions are serialized on {@link #lock}).
 *
 * <p>Settings saved while the kiosk runs take effect immediately for the guard thresholds and on
 * the next launch for everything else (URL, browser, extra arguments).
 */
public final class KioskManager {

    private static final Logger log = LoggerFactory.getLogger(KioskManager.class);

    public static final String LOGGED_IN = "logged-in";
    public static final String LOGIN_PAGE = "login-page";
    public static final String UNKNOWN = "unknown";

    private final Object lock = new Object();
    private final SettingsStore store;
    private final Path dataDir;
    private final Path profileDir;
    private final Path stateFile;
    private final PluginMessages msgs;
    /** Volatile so status() can snapshot the current pair off-lock while reload runs. */
    private volatile KioskSettings settings;
    private volatile KioskSession session;
    /** Volatile: status() reads it off-lock while start() writes it under the manager lock. */
    private volatile String lastLaunchError;

    public KioskManager(Path dataDir, PluginMessages msgs) {
        this.dataDir = dataDir;
        this.profileDir = dataDir.resolve("browser-profile");
        this.stateFile = dataDir.resolve("kiosk-state.json");
        this.store = new SettingsStore(dataDir.resolve("settings.json"));
        this.msgs = msgs;
        this.settings = store.load();
    }

    /** The plugin's private directory (browser profile + settings live under it). */
    public Path dataDir() {
        return dataDir;
    }

    public KioskConfig getSettings() {
        synchronized (lock) {
            return settings.toConfig();
        }
    }

    /**
     * Validates and persists the settings. Thresholds of a running kiosk are pushed to it live.
     *
     * @throws IllegalArgumentException with a {@code bk.err.*} message key when the input is invalid
     */
    public KioskConfig saveSettings(SaveSettingsInput input) throws IOException {
        KioskSettings next;
        synchronized (lock) {
            next = settings.apply(input);
            store.save(next);
            settings = next;
            if (session != null) {
                session.updateSettings(next);
            }
        }
        return next.toConfig();
    }

    public DetectOutput detect() {
        List<BrowserInfo> browsers = BrowserResolver.detect().stream().map(BrowserResolver.Candidate::toInfo).toList();
        return new DetectOutput(true, msgs.format("bk.browsersFound", browsers.size()), browsers);
    }

    /** Launches the kiosk. A launch failure is reported in the returned status, not thrown. */
    public StatusOutput start(StartInput input) throws IOException {
        synchronized (lock) {
            if (input != null && input.url() != null && !input.url().isBlank()) {
                KioskSettings next = settings.withUrl(input.url());
                store.save(next);
                settings = next;
            }
            if (session != null && session.state() == KioskSession.State.RUNNING) {
                session.updateSettings(settings);
                return status(msgs.get("bk.alreadyRunning"));
            }
            if (session != null) {
                session.close();
                session = null;
            }
            if (settings.url() == null || settings.url().isBlank()) {
                throw new IllegalArgumentException(KioskSettings.ERR_URL);
            }
            try {
                Files.createDirectories(dataDir);
                BrowserResolver.Candidate browser = BrowserResolver.resolve(settings.browserPath());
                KioskSession created = new KioskSession(settings, browser, profileDir, stateFile);
                try {
                    created.start();
                } catch (Exception launchFailure) {
                    created.close();
                    throw launchFailure;
                }
                session = created;
                lastLaunchError = null;
                return status(msgs.get("bk.started"));
            } catch (Exception launchFailure) {
                if (launchFailure instanceof InterruptedException) {
                    Thread.currentThread().interrupt();
                }
                lastLaunchError = describe(launchFailure);
                log.warn("kiosk launch failed: {}", lastLaunchError);
                return status(msgs.get("bk.launchFailed"));
            }
        }
    }

    public StatusOutput stop() {
        synchronized (lock) {
            if (session == null) {
                return status(msgs.get("bk.notRunning"));
            }
            session.close();
            session = null;
            return status(msgs.get("bk.stopped"));
        }
    }

    public StatusOutput status() {
        return status(null);
    }

    private StatusOutput status(String summaryOverride) {
        KioskSession.Sample sample = session == null ? null : session.sample();
        boolean running = sample != null && sample.state() == KioskSession.State.RUNNING;
        boolean failed = sample != null && sample.state() == KioskSession.State.ERROR;
        String state = running ? "running" : failed ? "error" : "stopped";
        String error = sample != null && sample.lastError() != null ? sample.lastError() : lastLaunchError;
        long uptime = running ? Math.max(0, (System.currentTimeMillis() - sample.launchedAtMs()) / 1000) : 0;
        String summary;
        if (summaryOverride != null) {
            summary = summaryOverride;
        } else if (running) {
            summary = msgs.get("bk.running");
        } else if (failed) {
            summary = msgs.get("bk.failed");
        } else {
            summary = msgs.get("bk.stoppedState");
        }
        return new StatusOutput(
                true,
                summary,
                running,
                state,
                sample == null ? null : emptyToNull(sample.url()),
                sample == null ? null : emptyToNull(sample.title()),
                sample == null ? null : emptyToNull(sample.browserPath()),
                sample == null ? 0 : sample.heapUsedMb(),
                sample == null ? 0 : sample.heapSizeLimitMb(),
                sample == null ? 0 : (int) sample.nodes(),
                uptime,
                sample == null ? 0 : sample.reloadCount(),
                sample == null ? null : emptyToNull(sample.lastReloadReason()),
                sample == null ? null : emptyToNull(sample.lastReloadAt()),
                sample == null ? UNKNOWN : sample.loggedIn(),
                emptyToNull(error),
                settings.toConfig());
    }

    /**
     * Issues a reload. The blocking part runs on the session side without its lock (and this
     * method holds the manager lock only to grab the session), so status and stop answer
     * immediately while the page reloads.
     */
    public ReloadOutput reload(String reason) {
        KioskSession current;
        synchronized (lock) {
            current = session;
        }
        if (current == null || !current.reloadNow(reason == null || reason.isBlank()
                ? KioskSession.REASON_MANUAL : reason.trim())) {
            return new ReloadOutput(false, msgs.get("bk.reloadNoop"), 0);
        }
        return new ReloadOutput(true, msgs.get("bk.reloaded"), current.sample().reloadCount());
    }

    /** Worker shutdown: closes the kiosk so no browser is left orphaned without its guard. */
    public void shutdown() {
        synchronized (lock) {
            if (session != null) {
                session.close();
                session = null;
            }
        }
    }

    private static String describe(Throwable failure) {
        String message = failure.getMessage();
        return message == null || message.isBlank() ? failure.getClass().getSimpleName() : message;
    }

    private static String emptyToNull(String value) {
        return value == null || value.isBlank() ? null : value;
    }
}
