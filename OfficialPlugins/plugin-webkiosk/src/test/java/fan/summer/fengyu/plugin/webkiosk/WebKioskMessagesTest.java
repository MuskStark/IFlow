package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.fengyu.sdk.PluginMessages;
import fan.summer.fengyu.sdk.RpcError;
import fan.summer.fengyu.sdk.RpcException;
import fan.summer.fengyu.sdk.WorkerLocale;
import fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput;
import fan.summer.webkiosk.contract.WebKioskContract.StartInput;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.util.ResourceBundle;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Pins that the Web Kiosk worker message bundles ship complete, matching key sets in both
 * locales, and that the RPC layer reports invalid input as a localized, typed error while never
 * leaking the stored password into a response.
 */
class WebKioskMessagesTest {

    @TempDir
    java.nio.file.Path dataDir;

    private final PluginMessages msgs =
            PluginMessages.forClassLoader(PluginMessages.DEFAULT_BASE_NAME, WebKioskRpcHandlers.class);

    @AfterEach
    void clear() {
        WorkerLocale.clear();
    }

    @Test
    void enAndZhBundlesHaveIdenticalKeys() {
        ResourceBundle en = ResourceBundle.getBundle("i18n.messages", java.util.Locale.ENGLISH,
                WebKioskRpcHandlers.class.getClassLoader());
        ResourceBundle zh = ResourceBundle.getBundle("i18n.messages", java.util.Locale.SIMPLIFIED_CHINESE,
                WebKioskRpcHandlers.class.getClassLoader());
        assertEquals(en.keySet(), zh.keySet(), "en/zh webkiosk bundles must keep identical key sets");
    }

    @Test
    void summariesAreLocalized() {
        WorkerLocale.set("en");
        assertEquals("Kiosk stopped; the login profile is kept", msgs.get("bk.stopped"));
        WorkerLocale.set("zh");
        assertEquals("大屏已停止，登录配置已保留", msgs.get("bk.stopped"));
        assertEquals("找到 2 个浏览器", msgs.format("bk.browsersFound", 2));
    }

    @Test
    void invalidSettingsBecomeALocalizedInvalidArgumentError() throws Exception {
        WorkerLocale.set("zh");
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(dataDir);
        SaveSettingsInput bad = new SaveSettingsInput("not-a-url", null, null, null, null, null, null, null,
                null, null, null, null, null, null, null, null, null);

        RpcException e = assertThrows(RpcException.class, () -> handlers.saveSettings(bad, null));

        assertEquals(RpcError.Code.INVALID_ARGUMENT, e.semanticCode());
        assertEquals("大屏地址必须是完整的 http(s) 链接", e.getMessage());
    }

    @Test
    void startingWithoutAUrlIsRejectedBeforeAnythingLaunches() throws Exception {
        WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(dataDir);

        RpcException e = assertThrows(RpcException.class, () -> handlers.start(new StartInput(null), null));

        assertEquals(RpcError.Code.INVALID_ARGUMENT, e.semanticCode());
        assertEquals("The dashboard URL must be an absolute http(s) address", e.getMessage());
        assertFalse(handlers.status(null, null).running(), "nothing may have been launched");
    }

    @Test
    void savedPasswordNeverComesBackInAResponse() throws Exception {
        WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(dataDir);
        SaveSettingsInput withPassword = new SaveSettingsInput("https://dash.example.com/", null, null, null, null,
                null, null, null, true, "alice", "top-secret", false, null, null, null, null, null);

        handlers.saveSettings(withPassword, null);

        String settings = String.valueOf(handlers.getSettings(null, null));
        String status = String.valueOf(handlers.status(null, null));
        assertTrue(settings.contains("hasPassword=true"));
        assertFalse(settings.contains("top-secret"));
        assertFalse(status.contains("top-secret"));
        assertTrue(handlers.getSettings(null, null).autoLogin().hasPassword());
        assertNull(handlers.getSettings(null, null).browserPath());
    }

    @Test
    void statusReportsStoppedBeforeTheFirstLaunch() {
        WorkerLocale.set("en");
        var status = new WebKioskRpcHandlers(dataDir).status(null, null);

        assertTrue(status.success());
        assertFalse(status.running());
        assertEquals("stopped", status.state());
        assertEquals("Kiosk is stopped", status.summary());
        assertEquals("unknown", status.loggedIn());
    }

    @Test
    void reloadAndStopWithoutAKioskAreNoOps() {
        WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(dataDir);

        assertFalse(handlers.reload(new fan.summer.webkiosk.contract.WebKioskContract.ReloadInput("test"), null).success());
        assertFalse(handlers.stop(null, null).running());
    }
}
