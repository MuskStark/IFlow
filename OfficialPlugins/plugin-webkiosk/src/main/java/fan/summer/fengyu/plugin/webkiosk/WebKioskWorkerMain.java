package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.fengyu.sdk.JsonRpcWorker;
import fan.summer.fengyu.sdk.PluginEnvironment;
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
import fan.summer.webkiosk.generated.PluginMethods;

import java.nio.file.Path;

/**
 * Web Kiosk worker. Speaks newline-delimited JSON-RPC 2.0 on stdio. Every method is registered
 * through the typed {@link JsonRpcWorker#method} API with the generated {@link PluginMethods}
 * constants. A shutdown hook closes the kiosk browser when the host stops the worker, so the
 * display never keeps running without its memory guard.
 */
public final class WebKioskWorkerMain {

    private WebKioskWorkerMain() {}

    public static void main(String[] args) throws Exception {
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(dataDir());
        Runtime.getRuntime().addShutdownHook(new Thread(handlers::shutdown, "kiosk-shutdown"));
        worker(handlers).run();
    }

    static JsonRpcWorker worker(WebKioskRpcHandlers handlers) {
        return new JsonRpcWorker()
                .method(PluginMethods.START, StartInput.class, StatusOutput.class, handlers::start)
                .method(PluginMethods.STOP, StopInput.class, StatusOutput.class, handlers::stop)
                .method(PluginMethods.STATUS, StatusInput.class, StatusOutput.class, handlers::status)
                .method(PluginMethods.RELOAD, ReloadInput.class, ReloadOutput.class, handlers::reload)
                .method(PluginMethods.GET_SETTINGS, GetSettingsInput.class, KioskConfig.class, handlers::getSettings)
                .method(PluginMethods.SAVE_SETTINGS, SaveSettingsInput.class, KioskConfig.class, handlers::saveSettings)
                .method(PluginMethods.DETECT_BROWSERS, DetectInput.class, DetectOutput.class, handlers::detectBrowsers);
    }

    /**
     * The plugin's private data directory: the host always passes {@code FENGYU_PLUGIN_DATA_DIR}
     * to a packaged worker; the fallbacks only serve an unpackaged run (IDE, tests).
     */
    static Path dataDir() {
        String data = System.getenv(PluginEnvironment.PLUGIN_DATA_DIR);
        if (data != null && !data.isBlank()) {
            return Path.of(data);
        }
        String root = System.getenv(PluginEnvironment.PLUGIN_ROOT);
        if (root != null && !root.isBlank()) {
            return Path.of(root).resolve("data");
        }
        return Path.of(System.getProperty("user.home"), ".fengyu", "plugin-data", "fan.summer.webkiosk");
    }
}
