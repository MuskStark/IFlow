package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.webkiosk.contract.WebKioskContract.KioskConfig;
import fan.summer.webkiosk.contract.WebKioskContract.ReloadInput;
import fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput;
import fan.summer.webkiosk.contract.WebKioskContract.StartInput;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Handler-level tests of the thin proxy against a fake {@link KioskBroker}: start/stop/reload/
 * status flows, settings merge, the localized desktop-unavailable error in both locales, and the
 * guarantee that the login password leaves the worker only inside {@code kiosk_open}'s
 * {@code login} object and never returns in a response, log or exception message. No browser is
 * ever launched — the fake broker is a plain in-memory list of recorded calls.
 */
class WebKioskHandlersTest {

    @TempDir
    Path dataDir;

    private final FakeBroker broker = new FakeBroker();

    private WebKioskRpcHandlers handlers() {
        return new WebKioskRpcHandlers(dataDir, broker);
    }

    @AfterEach
    void clear() {
        fan.summer.fengyu.sdk.WorkerLocale.clear();
    }

    private static SaveSettingsInput save(String url) {
        return new SaveSettingsInput(url, null, null, null, null, null, null, null, null, null, null, null, null, null, null);
    }

    private static SaveSettingsInput saveWithLogin(String url, Boolean enabled, String user, String password) {
        return new SaveSettingsInput(url, null, null, null, null, null, null, enabled, user, password,
                false, null, null, null, null);
    }

    @Test
    void startForwardsAnOpenWithSavedSettingsAndReportsTheShellState() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(new SaveSettingsInput("https://dash.example.com/screen", 2048, 500_000, 120,
                20, 90, true, true, "alice", "pw1", false, "#user", "#pass", "#go", null), null);

        broker.next = new KioskRuntime(true, "running", "https://dash.example.com/screen", "Dash",
                "yes", 0, null, 120, 50_000, 1.25, null);
        var status = handlers.start(new StartInput(null), null);

        assertEquals(1, broker.opens.size(), "exactly one kiosk_open expected");
        OpenRequest open = broker.opens.get(0);
        assertEquals(KioskManager.KIOSK_ID, open.id());
        assertEquals("https://dash.example.com/screen", open.url());
        assertEquals(2048, open.limits().heapLimitMb());
        assertEquals(500_000, open.limits().nodeLimit());
        assertEquals(120, open.limits().maxSessionMinutes());
        assertEquals(20, open.limits().checkIntervalSeconds());
        assertEquals(90, open.limits().minReloadIntervalSeconds());
        assertTrue(open.autoRelaunch());
        assertEquals("alice", open.login().username());
        assertEquals("pw1", open.login().password());
        assertEquals("#user", open.login().userSelector());

        assertTrue(status.success());
        assertTrue(status.running());
        assertEquals("running", status.state());
        assertEquals("Dash", status.title());
        assertEquals("yes", status.loggedIn());
        assertEquals(1.25, status.zoomFactor(), 1e-9, "the additive shell zoom field reaches the panel");
        assertEquals(2048, status.config().heapLimitMb());
    }

    @Test
    void startWithoutCredentialsSendsLoginNull() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(save("https://a.example/"), null);

        broker.next = KioskRuntime.stopped();
        handlers.start(new StartInput(null), null);

        assertNull(broker.opens.get(0).login(), "no usable credentials: login must stay null");
    }

    @Test
    void stopCloseReloadAndStatusAreForwardedWithTheFixedId() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(save("https://a.example/"), null);
        broker.next = KioskRuntime.stopped();
        handlers.start(new StartInput(null), null);

        broker.next = new KioskRuntime(true, "stopped", null, null, "unknown", 3, "manual", 0, 0, 1.0, null);
        assertTrue(handlers.stop(null, null).success());
        assertEquals(1, broker.closes.size());
        assertEquals(KioskManager.KIOSK_ID, broker.closes.get(0));

        broker.next = new KioskRuntime(true, "running", "https://a.example/", "A", "unknown", 4, "manual", 10, 10, 1.1, null);
        var reload = handlers.reload(new ReloadInput("  "), null);
        assertTrue(reload.success());
        assertEquals("manual", broker.reloads.get(0).reason());
        assertEquals(4, reload.reloadCount());

        broker.next = new KioskRuntime(true, "restarting", "https://a.example/", "A", "no", 5, "crash", 10, 10, 1.0, "window gone");
        var status = handlers.status(null, null);
        assertEquals("restarting", status.state());
        assertFalse(status.running());
        assertEquals("no", status.loggedIn());
        assertEquals("window gone", status.lastError());
        assertEquals(5, status.reloadCount());
        assertEquals("crash", status.lastReloadReason());
    }

    @Test
    void statusMergesLocallySavedSettingsWithTheRuntimeAnswer() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(save("https://a.example/"), null);

        broker.next = new KioskRuntime(true, "running", null, null, "unknown", 0, null, 0, 0, 1.0, null);
        var status = handlers.status(null, null);

        assertEquals("https://a.example/", status.config().url(), "config comes from the saved settings");
        assertEquals(1536, status.config().heapLimitMb());
    }

    @Test
    void desktopUnavailableBecomesALocalizedInvalidArgumentError() throws IOException {
        fan.summer.fengyu.sdk.WorkerLocale.set("en");
        WebKioskRpcHandlers en = handlers();
        en.saveSettings(save("https://a.example/"), null);
        broker.unavailable = true;

        var failure = assertThrows(fan.summer.fengyu.sdk.RpcException.class,
                () -> en.start(new StartInput(null), null));
        assertEquals(fan.summer.fengyu.sdk.RpcError.Code.INVALID_ARGUMENT, failure.semanticCode());
        assertEquals("The web kiosk is available only in the iFlow desktop app", failure.getMessage());

        fan.summer.fengyu.sdk.WorkerLocale.set("zh");
        WebKioskRpcHandlers zh = handlers();
        zh.saveSettings(save("https://a.example/"), null);
        failure = assertThrows(fan.summer.fengyu.sdk.RpcException.class,
                () -> zh.start(new StartInput(null), null));
        assertEquals(fan.summer.fengyu.sdk.RpcError.Code.INVALID_ARGUMENT, failure.semanticCode());
        assertEquals("网页大屏仅在智流平台桌面版中可用", failure.getMessage());
    }

    @Test
    void desktopUnavailableStopAndReloadAreGracefulNoOps() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(save("https://a.example/"), null);
        broker.unavailable = true;

        var stopped = handlers.stop(null, null);
        assertTrue(stopped.success());
        assertFalse(stopped.running());
        assertEquals("stopped", stopped.state());

        var reload = handlers.reload(new ReloadInput("manual"), null);
        assertFalse(reload.success());
        assertEquals("manual", broker.reloads.get(0).reason(), "the op went out; only the answer is a graceful no-op");
    }

    @Test
    void aGenericBrokerFailureIsReportedInTheStatusNotThrown() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(save("https://a.example/"), null);
        broker.failure = new KioskBrokerException("kiosk broker returned HTTP 500 for kiosk_open", false);

        var status = handlers.start(new StartInput(null), null);

        assertTrue(status.success());
        assertFalse(status.running());
        assertEquals("stopped", status.state());
        assertEquals("kiosk broker returned HTTP 500 for kiosk_open", status.lastError());
    }

    @Test
    void thePasswordNeverAppearsInAnyResponseOrExceptionMessage() throws IOException {
        fan.summer.fengyu.sdk.WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(saveWithLogin("https://a.example/", true, "alice", "top-secret"), null);

        broker.next = new KioskRuntime(true, "running", "https://a.example/", "A", "yes", 1, "manual", 1, 1, 1.0, null);
        var started = handlers.start(new StartInput(null), null);
        var status = handlers.status(null, null);
        var settings = handlers.getSettings(null, null);

        assertTrue(settings.autoLogin().hasPassword());
        for (Object response : new Object[] { started, status, settings }) {
            assertFalse(String.valueOf(response).contains("top-secret"), "password leaked in " + response);
        }
        // The only payload that carries the password is the kiosk_open login object.
        for (OpenRequest open : broker.opens) {
            if (open.login() != null) {
                assertEquals("top-secret", open.login().password());
            }
        }
    }

    @Test
    void brokerFailuresCarryNoPayload() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(saveWithLogin("https://a.example/", true, "alice", "top-secret"), null);
        broker.failure = new KioskBrokerException("kiosk broker rejected kiosk_open: denied", false);

        var status = handlers.start(new StartInput(null), null);

        assertEquals("kiosk broker rejected kiosk_open: denied", status.lastError());
        assertFalse(status.lastError().contains("top-secret"));
    }

    /** In-memory KioskBroker double: records the ops and replays a canned answer. */
    private static final class FakeBroker implements KioskBroker {
        KioskRuntime next = KioskRuntime.stopped();
        KioskBrokerException failure;
        boolean unavailable;
        final List<OpenRequest> opens = new ArrayList<>();
        final List<String> closes = new ArrayList<>();
        final List<String> statuses = new ArrayList<>();
        final List<Reload> reloads = new ArrayList<>();

        record Reload(String id, String reason) {}

        private KioskRuntime answer() throws KioskBrokerException {
            if (unavailable) {
                throw new KioskBrokerException("no desktop shell attached to the backend", true);
            }
            if (failure != null) {
                throw failure;
            }
            return next;
        }

        @Override
        public KioskRuntime open(OpenRequest request) throws KioskBrokerException {
            opens.add(request);
            return answer();
        }

        @Override
        public KioskRuntime close(String id) throws KioskBrokerException {
            closes.add(id);
            return answer();
        }

        @Override
        public KioskRuntime status(String id) throws KioskBrokerException {
            statuses.add(id);
            return answer();
        }

        @Override
        public KioskRuntime reload(String id, String reason) throws KioskBrokerException {
            reloads.add(new Reload(id, reason));
            return answer();
        }
    }
}
