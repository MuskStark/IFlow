package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.webkiosk.contract.WebKioskContract.EnterStepInput;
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
 * status flows, settings merge, the plugin UI injection lifecycle (registered with kiosk_open,
 * replaced on a settings change while live, degraded notice on a too-old desktop build), the
 * auto-enter report surfaced through status, and the guarantee that the login password leaves the
 * worker only inside {@code kiosk_open}'s {@code login} object and never returns in a response,
 * log or exception message. No browser is ever launched — the fake broker is a plain in-memory
 * list of recorded calls.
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
        return new SaveSettingsInput(url, null, null, null, null, null, null, null, null, null,
                null, null, null, null, null, null, null, null);
    }

    private static SaveSettingsInput saveWithLogin(String url, Boolean enabled, String user, String password) {
        return new SaveSettingsInput(url, null, null, null, null, null, null, enabled, user, password,
                false, null, null, null, null, null, null, null);
    }

    private static SaveSettingsInput saveWithSteps(String url, Boolean enabled) {
        return new SaveSettingsInput(url, null, null, null, null, null, null, null, null, null,
                null, null, null, null, null,
                List.of(new EnterStepInput("#nav", null, true), new EnterStepInput("button.present", 800, null)),
                enabled, "present|bigscreen");
    }

    @Test
    void startForwardsAnOpenWithSavedSettingsAndReportsTheShellState() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(new SaveSettingsInput("https://dash.example.com/screen", 2048, 500_000, 120,
                20, 90, true, true, "alice", "pw1", false, "#user", "#pass", "#go", null,
                List.of(new EnterStepInput("#nav", null, null)), true, "present"), null);

        broker.next = new KioskRuntime(true, "running", "https://dash.example.com/screen", "Dash",
                "yes", 0, null, 120, 50_000, 1.25, null, 42, 1_700_000_000_000L);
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
        assertEquals(42, status.uptimeSeconds(), "the additive uptime field reaches the panel");
        assertEquals(1_700_000_000_000L, status.lastReloadAt(), "the additive reload timestamp reaches the panel");
    }

    @Test
    void openAlwaysCarriesThePluginUiInjection() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(saveWithSteps("https://a.example/", true), null);
        broker.next = KioskRuntime.stopped();
        handlers.start(new StartInput(null), null);

        OpenRequest.Injection injection = broker.opens.get(0).uiInjection();
        assertEquals(KioskUiAssets.INJECTION_NAME, injection.name());
        assertTrue(injection.script().contains("var CFG = {"), "the config literal must be baked in");
        assertTrue(injection.script().contains("\"selector\":\"#nav\""), "the saved steps ride in the config");
        assertTrue(injection.script().contains("\"doneUrlPattern\":\"present|bigscreen\""), injection.script());
        assertFalse(injection.css().isBlank());
        assertTrue(KioskUiAssets.withinInjectionCap(injection.css(), injection.script()),
                "the assembled injection must fit the shell's per-item cap");
    }

    @Test
    void aSettingsChangeWhileRunningReplacesTheInjection() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(save("https://a.example/"), null);
        broker.next = KioskRuntime.stopped();
        handlers.start(new StartInput(null), null);

        broker.next = new KioskRuntime(true, "running", "https://a.example/", "A", "yes", 3, "heap",
                10, 10, 1.1, null, 0, null);
        broker.evalValue = new com.google.gson.JsonPrimitive("ok");
        handlers.saveSettings(saveWithSteps(null, true), null);

        assertEquals(1, broker.injects.size(), "a live kiosk must receive the replaced injection");
        assertEquals(KioskUiAssets.INJECTION_NAME, broker.injects.get(0).name());
        String script = broker.injects.get(0).script();
        assertTrue(script.contains("\"selector\":\"#nav\""), script);
        assertTrue(script.contains("\"reloadCount\":3"), "runtime seeds are baked from the live snapshot");
        assertTrue(script.contains("\"zoomFactor\":1.1"), script);
    }

    @Test
    void aSettingsChangeWhileStoppedDoesNotInject() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(save("https://a.example/"), null);
        handlers.saveSettings(saveWithSteps(null, true), null);
        assertEquals(0, broker.injects.size(), "nothing is injected while no kiosk runs");
    }

    @Test
    void aTooOldDesktopBuildDegradesWithTheNoticeFlagInsteadOfFailing() throws IOException {
        fan.summer.fengyu.sdk.WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(saveWithSteps("https://a.example/", true), null);
        broker.next = KioskRuntime.stopped();
        handlers.start(new StartInput(null), null);

        broker.injectFailure = KioskBrokerException.unsupported("kiosk broker rejected kiosk_inject: FORBIDDEN");
        broker.next = new KioskRuntime(true, "running", "https://a.example/", "A", "unknown", 0, null,
                0, 0, 1.0, null, 0, null);
        var status = handlers.saveSettings(saveWithSteps(null, true), null);
        assertEquals(1, broker.injects.size());
        broker.next = new KioskRuntime(true, "running", "https://a.example/", "A", "unknown", 0, null,
                0, 0, 1.0, null, 0, null);
        var reported = handlers.status(null, null);

        assertTrue(status.enterStepsEnabled(), "the settings themselves saved fine");
        assertFalse(reported.injectionSupported(), "the refusal must surface as the degraded flag");
        assertTrue(reported.running(), "the kiosk still runs — only the page UI features are missing");
    }

    @Test
    void statusSurfacesThePageAutoEnterReport() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(saveWithSteps("https://a.example/", true), null);
        broker.next = KioskRuntime.stopped();
        handlers.start(new StartInput(null), null);

        broker.next = new KioskRuntime(true, "running", "https://a.example/", "A", "unknown", 0, null,
                0, 0, 1.0, null, 0, null);
        broker.evalValue = com.google.gson.JsonParser.parseString(
                "{\"state\":\"failed\",\"step\":1,\"reason\":\"element not found within 15 s\"}");
        var status = handlers.status(null, null);

        assertEquals("failed:1", status.lastEnterResult());
        assertEquals("element not found within 15 s", status.lastEnterReason());

        broker.evalValue = com.google.gson.JsonParser.parseString(
                "{\"state\":\"done\",\"step\":-1,\"reason\":\"\"}");
        assertEquals("done", handlers.status(null, null).lastEnterResult());

        // A stopped kiosk has no page: the report resets.
        broker.next = KioskRuntime.stopped();
        var stopped = handlers.status(null, null);
        assertEquals("not-run", stopped.lastEnterResult());
        assertEquals("", stopped.lastEnterReason());
    }

    @Test
    void aMalformedPageReportKeepsTheCachedValue() throws IOException {
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(save("https://a.example/"), null);
        broker.next = new KioskRuntime(true, "running", "https://a.example/", "A", "unknown", 0, null,
                0, 0, 1.0, null, 0, null);
        broker.evalValue = new com.google.gson.JsonPrimitive("page-text-content");
        var first = handlers.status(null, null);
        assertEquals("not-run", first.lastEnterResult(), "a scalar page answer is not a report");

        broker.evalValue = com.google.gson.JsonParser.parseString(
                "{\"state\":\"done\",\"step\":-1,\"reason\":\"\"}");
        handlers.status(null, null);
        broker.evalValue = new com.google.gson.JsonPrimitive("{\"state\":\"space-invaders\"}");
        var cached = handlers.status(null, null);
        assertEquals("done", cached.lastEnterResult(), "an unknown state keeps the cached report");
    }

    @Test
    void retryEnterStepsTriggersThePageScriptThroughEval() throws IOException {
        fan.summer.fengyu.sdk.WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(save("https://a.example/"), null);
        broker.next = new KioskRuntime(true, "running", "https://a.example/", "A", "unknown", 0, null,
                0, 0, 1.0, null, 0, null);
        broker.evalValue = new com.google.gson.JsonPrimitive("ok");

        var status = handlers.retryEnterSteps(null, null);

        assertTrue(status.success());
        assertEquals("Auto-enter steps re-triggered on the kiosk page", status.summary());
        // Eval 1: the retry trigger. Eval 2: the status refresh reading the page report.
        assertEquals(2, broker.evals.size());
        assertEquals(KioskUiAssets.RETRY_ENTER_SCRIPT, broker.evals.get(0).script());
        assertEquals(KioskUiAssets.READ_ENTER_RESULT_SCRIPT, broker.evals.get(1).script());
        assertTrue(broker.evals.get(0).script().contains("__fengyuKioskUiRetryEnter"),
                "the retry must ride through the page script's global, never page contents");

        broker.evalValue = null; // the script is not installed (old build / page without steps)
        var failed = handlers.retryEnterSteps(null, null);
        assertEquals("Could not re-trigger the auto-enter steps; the kiosk page is not reachable", failed.summary());
    }

    @Test
    void retryEnterStepsWithoutTheDesktopAppIsALocalizedError() throws IOException {
        fan.summer.fengyu.sdk.WorkerLocale.set("en");
        WebKioskRpcHandlers handlers = handlers();
        handlers.saveSettings(save("https://a.example/"), null);
        broker.unavailable = true;

        var failure = assertThrows(fan.summer.fengyu.sdk.RpcException.class,
                () -> handlers.retryEnterSteps(null, null));
        assertEquals(fan.summer.fengyu.sdk.RpcError.Code.INVALID_ARGUMENT, failure.semanticCode());
        assertEquals("The web kiosk is available only in the iFlow desktop app", failure.getMessage());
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

        broker.next = new KioskRuntime(true, "stopped", null, null, "unknown", 3, "manual", 0, 0, 1.0, null, 0, null);
        assertTrue(handlers.stop(null, null).success());
        assertEquals(1, broker.closes.size());
        assertEquals(KioskManager.KIOSK_ID, broker.closes.get(0));

        broker.next = new KioskRuntime(true, "running", "https://a.example/", "A", "unknown", 4, "manual", 10, 10, 1.1, null, 0, null);
        var reload = handlers.reload(new ReloadInput("  "), null);
        assertTrue(reload.success());
        assertEquals("manual", broker.reloads.get(0).reason());
        assertEquals(4, reload.reloadCount());

        broker.next = new KioskRuntime(true, "restarting", "https://a.example/", "A", "no", 5, "crash", 10, 10, 1.0, "window gone", 0, null);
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

        broker.next = new KioskRuntime(true, "running", null, null, "unknown", 0, null, 0, 0, 1.0, null, 0, null);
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

        broker.next = new KioskRuntime(true, "running", "https://a.example/", "A", "yes", 1, "manual", 1, 1, 1.0, null, 0, null);
        var started = handlers.start(new StartInput(null), null);
        var status = handlers.status(null, null);
        var settings = handlers.getSettings(null, null);

        assertTrue(settings.autoLogin().hasPassword());
        for (Object response : new Object[] { started, status, settings }) {
            assertFalse(String.valueOf(response).contains("top-secret"), "password leaked in " + response);
        }
        // The only payloads that carry the password are the kiosk_open login object and —
        // never the responses above. The injection script/css never contain it either.
        for (OpenRequest open : broker.opens) {
            if (open.login() != null) {
                assertEquals("top-secret", open.login().password());
            }
            if (open.uiInjection() != null) {
                assertFalse(open.uiInjection().script().contains("top-secret"));
                assertFalse(open.uiInjection().css().contains("top-secret"));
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
        KioskBrokerException injectFailure;
        boolean unavailable;
        com.google.gson.JsonElement evalValue;
        final List<OpenRequest> opens = new ArrayList<>();
        final List<String> closes = new ArrayList<>();
        final List<String> statuses = new ArrayList<>();
        final List<Reload> reloads = new ArrayList<>();
        final List<InjectCall> injects = new ArrayList<>();
        final List<EvalCall> evals = new ArrayList<>();

        record Reload(String id, String reason) {}

        record InjectCall(String id, String name, String css, String script) {}

        record EvalCall(String id, String script, int timeoutMs) {}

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

        @Override
        public KioskRuntime navigate(String id, String url) throws KioskBrokerException {
            return answer();
        }

        @Override
        public KioskEvalResult eval(String id, String script, int timeoutMs) throws KioskBrokerException {
            evals.add(new EvalCall(id, script, timeoutMs));
            if (unavailable) {
                throw new KioskBrokerException("no desktop shell attached to the backend", true);
            }
            if (injectFailure != null) {
                throw injectFailure;
            }
            return new KioskEvalResult(true, evalValue, "");
        }

        @Override
        public KioskRuntime inject(String id, String name, String css, String script) throws KioskBrokerException {
            injects.add(new InjectCall(id, name, css, script));
            if (unavailable) {
                throw new KioskBrokerException("no desktop shell attached to the backend", true);
            }
            if (injectFailure != null) {
                throw injectFailure;
            }
            return next;
        }

        @Override
        public KioskRuntime removeInject(String id, String name) throws KioskBrokerException {
            return answer();
        }

        @Override
        public KioskRuntime setZoom(String id, double factor) throws KioskBrokerException {
            return answer();
        }
    }
}
