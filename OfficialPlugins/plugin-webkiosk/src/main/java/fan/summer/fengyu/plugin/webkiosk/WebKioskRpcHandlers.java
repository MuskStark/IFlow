package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.fengyu.sdk.PluginMessages;
import fan.summer.fengyu.sdk.RpcContext;
import fan.summer.fengyu.sdk.RpcError;
import fan.summer.fengyu.sdk.RpcException;
import fan.summer.webkiosk.contract.WebKioskContract.GetSettingsInput;
import fan.summer.webkiosk.contract.WebKioskContract.KioskConfig;
import fan.summer.webkiosk.contract.WebKioskContract.ReloadInput;
import fan.summer.webkiosk.contract.WebKioskContract.ReloadOutput;
import fan.summer.webkiosk.contract.WebKioskContract.RetryInput;
import fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput;
import fan.summer.webkiosk.contract.WebKioskContract.StartInput;
import fan.summer.webkiosk.contract.WebKioskContract.StatusInput;
import fan.summer.webkiosk.contract.WebKioskContract.StatusOutput;
import fan.summer.webkiosk.contract.WebKioskContract.StopInput;

import java.io.IOException;
import java.nio.file.Path;

/**
 * Typed RPC handlers for the Web Kiosk worker. Each method delegates to the single
 * {@link KioskManager} and turns domain failures into protocol responses: an invalid settings
 * request becomes a localized {@code INVALID_ARGUMENT} error, and a launch failure is reported in
 * the returned status (the display is a long-lived thing, "could not start" is a state, not an
 * exception). The one deliberate exception is the desktop-shell-missing case: without the iFlow
 * desktop app there is no window to open at all, so {@code start} raises the same localized,
 * typed {@code INVALID_ARGUMENT} error.
 *
 * <p>Nothing here ever logs its input: {@link SaveSettingsInput} carries the login password, and
 * the password leaves the worker only inside {@code kiosk_open}'s {@code login} object.
 */
public final class WebKioskRpcHandlers {

    private final KioskManager manager;
    private final PluginMessages msgs;

    /** Production constructor: settings under {@code dataDir}, broker from the worker environment. */
    public WebKioskRpcHandlers(Path dataDir) {
        this(dataDir, HttpKioskBroker.fromEnvironment());
    }

    /** Injection point for tests (and any future transport swap): an explicit broker. */
    public WebKioskRpcHandlers(Path dataDir, KioskBroker broker) {
        this.msgs = PluginMessages.forClassLoader(PluginMessages.DEFAULT_BASE_NAME, WebKioskRpcHandlers.class);
        this.manager = new KioskManager(dataDir, msgs, broker);
    }

    public StatusOutput start(StartInput input, RpcContext ctx) throws IOException {
        try {
            return manager.start(input);
        } catch (IllegalArgumentException invalid) {
            throw invalidArgument(invalid);
        }
    }

    public StatusOutput stop(StopInput input, RpcContext ctx) {
        return manager.stop();
    }

    public StatusOutput status(StatusInput input, RpcContext ctx) {
        return manager.status();
    }

    public ReloadOutput reload(ReloadInput input, RpcContext ctx) {
        return manager.reload(input == null ? null : input.reason());
    }

    /** The panel's "retry the enter steps now" button: re-runs the walk on the live page. */
    public StatusOutput retryEnterSteps(RetryInput input, RpcContext ctx) {
        try {
            return manager.retryEnterSteps();
        } catch (IllegalArgumentException invalid) {
            throw invalidArgument(invalid);
        }
    }

    public KioskConfig getSettings(GetSettingsInput input, RpcContext ctx) {
        return manager.getSettings();
    }

    public KioskConfig saveSettings(SaveSettingsInput input, RpcContext ctx) {
        try {
            return manager.saveSettings(input);
        } catch (IllegalArgumentException invalid) {
            throw invalidArgument(invalid);
        } catch (IOException unreadable) {
            throw new RpcException(RpcError.Code.INTERNAL, unreadable.getMessage());
        }
    }

    /** KioskSettings raises message keys ({@code bk.err.*}); resolve them for the caller. */
    private RpcException invalidArgument(IllegalArgumentException invalid) {
        String message = invalid.getMessage();
        String text = message != null && message.startsWith("bk.") ? msgs.get(message) : String.valueOf(message);
        return new RpcException(RpcError.Code.INVALID_ARGUMENT, text);
    }
}
