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
        assertEquals("The web kiosk is available only in the iFlow desktop app",
                msgs.get("bk.err.desktopUnavailable"));
        WorkerLocale.set("zh");
        assertEquals("大屏已停止，登录配置已保留", msgs.get("bk.stopped"));
        assertEquals("网页大屏仅在智流平台桌面版中可用", msgs.get("bk.err.desktopUnavailable"));
    }

    @Test
    void invalidSettingsBecomeALocalizedInvalidArgumentError() {
        WorkerLocale.set("zh");
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(dataDir, offlineBroker());
        SaveSettingsInput bad = new SaveSettingsInput("not-a-url", null, null, null, null, null, null,
                null, null, null, null, null, null, null, null);

        RpcException e = assertThrows(RpcException.class, () -> handlers.saveSettings(bad, null));

        assertEquals(RpcError.Code.INVALID_ARGUMENT, e.semanticCode());
        assertEquals("大屏地址必须是完整的 http(s) 链接", e.getMessage());
    }

    @Test
    void startingWithoutAUrlIsRejectedBeforeAnythingIsOpened() {
        WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(dataDir, offlineBroker());

        RpcException e = assertThrows(RpcException.class, () -> handlers.start(new StartInput(null), null));

        assertEquals(RpcError.Code.INVALID_ARGUMENT, e.semanticCode());
        assertEquals("The dashboard URL must be an absolute http(s) address", e.getMessage());
        assertFalse(handlers.status(null, null).running(), "nothing may have been opened");
    }

    @Test
    void savedPasswordNeverComesBackInAResponse() throws Exception {
        WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(dataDir, runningBroker());
        SaveSettingsInput withPassword = new SaveSettingsInput("https://dash.example.com/", null, null,
                null, null, null, null, true, "alice", "top-secret", false, null, null, null, null);

        handlers.saveSettings(withPassword, null);

        String settings = String.valueOf(handlers.getSettings(null, null));
        String status = String.valueOf(handlers.status(null, null));
        String started = String.valueOf(handlers.start(new StartInput(null), null));
        assertTrue(settings.contains("hasPassword=true"));
        assertFalse(settings.contains("top-secret"), "password leaked through getSettings");
        assertFalse(status.contains("top-secret"), "password leaked through status");
        assertFalse(started.contains("top-secret"), "password leaked through start");
        assertTrue(handlers.getSettings(null, null).autoLogin().hasPassword());
    }

    @Test
    void statusReportsStoppedBeforeTheFirstStart() {
        WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(dataDir, offlineBroker());

        var status = handlers.status(null, null);

        assertTrue(status.success());
        assertFalse(status.running());
        assertEquals("stopped", status.state());
        assertEquals("Kiosk is stopped", status.summary());
        assertEquals("unknown", status.loggedIn());
    }

    @Test
    void reloadAndStopWithoutAKioskAreNoOps() {
        WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(dataDir, offlineBroker());

        assertFalse(handlers.reload(new fan.summer.webkiosk.contract.WebKioskContract.ReloadInput("test"), null).success());
        assertFalse(handlers.stop(null, null).running());
    }

    /** A broker that always reports "no desktop shell attached" — the shell-less backend case. */
    private KioskBroker offlineBroker() {
        return new ShelllessBroker();
    }

    /** A broker reporting a running kiosk; its answer payload never carries the password. */
    private KioskBroker runningBroker() {
        return new KioskBroker() {
            private KioskRuntime running() {
                return new KioskRuntime(true, KioskRuntime.STATE_RUNNING, "https://dash.example.com/",
                        "Dash", KioskRuntime.LOGGED_IN_YES, 0, null, 0, 0, 1.0, null);
            }

            @Override
            public KioskRuntime open(OpenRequest request) {
                return running();
            }

            @Override
            public KioskRuntime close(String id) {
                return KioskRuntime.stopped();
            }

            @Override
            public KioskRuntime status(String id) {
                return running();
            }

            @Override
            public KioskRuntime reload(String id, String reason) {
                return running();
            }
        };
    }

    private static class ShelllessBroker implements KioskBroker {
        @Override
        public KioskRuntime open(OpenRequest request) throws KioskBrokerException {
            throw new KioskBrokerException("no desktop shell attached to the backend", true);
        }

        @Override
        public KioskRuntime close(String id) throws KioskBrokerException {
            throw new KioskBrokerException("no desktop shell attached to the backend", true);
        }

        @Override
        public KioskRuntime status(String id) throws KioskBrokerException {
            throw new KioskBrokerException("no desktop shell attached to the backend", true);
        }

        @Override
        public KioskRuntime reload(String id, String reason) throws KioskBrokerException {
            throw new KioskBrokerException("no desktop shell attached to the backend", true);
        }
    }
}
