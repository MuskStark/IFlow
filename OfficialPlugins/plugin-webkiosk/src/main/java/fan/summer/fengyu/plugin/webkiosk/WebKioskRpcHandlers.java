package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.fengyu.sdk.PluginMessages;
import fan.summer.fengyu.sdk.RpcContext;
import fan.summer.fengyu.sdk.RpcError;
import fan.summer.fengyu.sdk.RpcException;
import fan.summer.webkiosk.contract.WebKioskContract.DetectInput;
import fan.summer.webkiosk.contract.WebKioskContract.DetectOutput;
import fan.summer.webkiosk.contract.WebKioskContract.GetSettingsInput;
import fan.summer.webkiosk.contract.WebKioskContract.KioskConfig;
import fan.summer.webkiosk.contract.WebKioskContract.ReloadInput;
import fan.summer.webkiosk.contract.WebKioskContract.ReloadOutput;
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
 * exception).
 *
 * <p>Nothing here ever logs the input: {@link SaveSettingsInput} carries the login password.
 */
public final class WebKioskRpcHandlers {

    private final KioskManager manager;
    private final PluginMessages msgs;

    public WebKioskRpcHandlers(Path dataDir) {
        this.msgs = PluginMessages.forClassLoader(PluginMessages.DEFAULT_BASE_NAME, WebKioskRpcHandlers.class);
        this.manager = new KioskManager(dataDir, msgs);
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

    public DetectOutput detectBrowsers(DetectInput input, RpcContext ctx) {
        return manager.detect();
    }

    /** KioskSettings raises message keys ({@code bk.err.*}); resolve them for the caller. */
    private RpcException invalidArgument(IllegalArgumentException invalid) {
        String message = invalid.getMessage();
        String text = message != null && message.startsWith("bk.") ? msgs.get(message) : String.valueOf(message);
        return new RpcException(RpcError.Code.INVALID_ARGUMENT, text);
    }

    /** Worker shutdown hook target: closes the kiosk without touching the saved profile. */
    public void shutdown() {
        manager.shutdown();
    }

    /** The data directory this worker persists into (settings + browser profile). */
    public Path dataDir() {
        return manager.dataDir();
    }
}
