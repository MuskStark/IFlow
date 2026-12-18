package fan.summer.fengyu.plugin.webkiosk;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Set;

/**
 * Assembles the plugin-owned {@code webkiosk.ui} page injection from the resource files under
 * {@code src/main/resources/kiosk/}: a CSS half (pins the shadow-DOM host elements) and a script
 * half (monitoring panel + zoom badge + auto-enter steps) whose single
 * {@code __FENGYU_UI_CONFIG__} token is replaced with a JSON config literal built from the
 * effective {@link KioskSettings} plus the last known runtime values. No behaviour is
 * concatenated in Java — the logic lives in the resource file, only the config literal varies.
 *
 * <p>The config carries a stable {@code version} fingerprint: the page script re-runs on
 * {@code kiosk_inject} replacement, and a changed fingerprint makes it tear down and rebuild its
 * UI (an unchanged fingerprint is a no-op, which keeps the injection idempotent per load).
 *
 * <p>Two tiny eval scripts ride along for the {@code status}/{@code retryEnterSteps} round trips:
 * reading {@code window.__fengyuKioskEnterResult} (published by the page script) and invoking its
 * {@code window.__fengyuKioskUiRetryEnter()}.
 */
public final class KioskUiAssets {

    /** The one injection this plugin maintains (matches the shell's [A-Za-z0-9._-]{1,64} rule). */
    public static final String INJECTION_NAME = "webkiosk.ui";

    /** Evaluates to the page script's last auto-enter run report (null when not installed). */
    public static final String READ_ENTER_RESULT_SCRIPT = "window.__fengyuKioskEnterResult || null";

    /** Re-runs the auto-enter steps in the live page; answers 'ok' or null. */
    public static final String RETRY_ENTER_SCRIPT =
            "(function () {"
                    + " if (typeof window.__fengyuKioskUiRetryEnter === 'function')"
                    + " { window.__fengyuKioskUiRetryEnter(); return 'ok'; }"
                    + " return null; })()";

    private static final String SCRIPT_RESOURCE = "/kiosk/ui-inject.js";
    private static final String CSS_RESOURCE = "/kiosk/ui-inject.css";
    private static final String CONFIG_TOKEN = "__FENGYU_UI_CONFIG__";

    /** The known page-script report states (anything else is refused as unparseable). */
    private static final Set<String> ENTER_STATES = Set.of("not-run", "running", "done", "failed");

    /** Default Gson: its HTML-safe escaping keeps {@code </script>} out of the literal. */
    private static final Gson GSON = new Gson();

    private static final String SCRIPT_TEMPLATE = readScriptResource();
    private static final String CSS = readResource(CSS_RESOURCE);

    private KioskUiAssets() {}

    /** The css half of the injection (host element pinning). */
    public static String css() {
        return CSS;
    }

    /** The raw script template with the token still in place (tests). */
    static String scriptTemplate() {
        return SCRIPT_TEMPLATE;
    }

    /**
     * The last known runtime values baked into a freshly assembled injection, so the on-page
     * monitoring panel seeds its reload bookkeeping and zoom display with current numbers.
     *
     * @param reloadCount      shell reload counter at assembly time
     * @param lastReloadReason shell reason string at assembly time
     * @param lastReloadAt     epoch ms of the last reload (null = never)
     * @param zoomFactor       effective layout zoom at assembly time (1 = 100 %)
     */
    public record RuntimeSeed(long reloadCount, String lastReloadReason, Long lastReloadAt, double zoomFactor) {
        public static final RuntimeSeed EMPTY = new RuntimeSeed(0, "", null, 1.0);
    }

    /**
     * Assembles the script half with the config literal baked in. Selectors and patterns are
     * embedded as JSON string literals (Gson's HTML-safe escaping also defuses
     * {@code </script>}); the page script uses them only through {@code querySelector}/
     * {@code RegExp.test} and never echoes them.
     */
    public static String script(KioskSettings settings, RuntimeSeed seed) {
        return SCRIPT_TEMPLATE.replace(CONFIG_TOKEN, GSON.toJson(buildConfig(settings, seed)));
    }

    /**
     * Builds the config object the page script consumes. Package-private so tests can pin the
     * exact JSON literal shape (quote/escape handling, clamped steps, baked limits).
     */
    static JsonObject buildConfig(KioskSettings settings, RuntimeSeed seed) {
        JsonObject cfg = configJson(settings, seed);
        cfg.addProperty("version", fingerprint(settings));
        return cfg;
    }

    /**
     * A stable short fingerprint of the baked config (runtime seeds excluded): the page script
     * treats an unchanged value as "already installed" (idempotence) and a changed one as
     * "rebuild with the new settings".
     */
    static String fingerprint(KioskSettings settings) {
        int hash = configJson(settings, RuntimeSeed.EMPTY).toString().hashCode();
        return "v" + Integer.toHexString(hash);
    }

    /** The config body WITHOUT the version fingerprint (which is derived from this shape). */
    private static JsonObject configJson(KioskSettings settings, RuntimeSeed seed) {
        JsonObject cfg = new JsonObject();
        cfg.addProperty("monitorKey", "webkiosk.ui.monitor");
        KioskSettings.LoginSettings login = settings.autoLogin();
        JsonObject loginJson = new JsonObject();
        loginJson.addProperty("enabled", login != null && login.enabled());
        loginJson.addProperty("urlPattern", login == null
                ? KioskSettings.DEFAULT_LOGIN_URL_PATTERN : login.loginPattern().pattern());
        cfg.add("login", loginJson);
        cfg.addProperty("heapLimitMb", settings.heapLimitMb());
        cfg.addProperty("nodeLimit", settings.nodeLimit());
        cfg.addProperty("reloadCount", seed.reloadCount());
        cfg.addProperty("lastReloadReason", seed.lastReloadReason() == null ? "" : seed.lastReloadReason());
        cfg.addProperty("lastReloadAt", seed.lastReloadAt() == null ? 0L : seed.lastReloadAt());
        cfg.addProperty("zoomFactor", seed.zoomFactor());
        JsonObject enter = new JsonObject();
        enter.addProperty("enabled", settings.enterStepsEnabled());
        JsonArray steps = new JsonArray();
        for (KioskSettings.EnterStep step : settings.enterSteps()) {
            JsonObject item = new JsonObject();
            item.addProperty("selector", step.selector());
            item.addProperty("waitMs", step.waitMs());
            item.addProperty("required", step.required());
            steps.add(item);
        }
        enter.add("steps", steps);
        enter.addProperty("doneUrlPattern", settings.enterDoneUrlPattern() == null
                ? "" : settings.enterDoneUrlPattern());
        cfg.add("enter", enter);
        return cfg;
    }

    /**
     * The auto-enter run report published by the page script:
     * {@code {state: not-run|running|done|failed, step: <index>, reason: <short text>}}.
     * Anything malformed or with an unknown state yields null (the worker keeps its cached value).
     */
    public static EnterObservation parseEnterResult(Object value) {
        if (!(value instanceof JsonElement element) || !element.isJsonObject()) {
            return null;
        }
        JsonObject obj = element.getAsJsonObject();
        String state = stringMember(obj, "state");
        if (state == null || !ENTER_STATES.contains(state)) {
            return null;
        }
        int step = -1;
        JsonElement stepEl = obj.get("step");
        if (stepEl != null && stepEl.isJsonPrimitive()) {
            try {
                step = Math.max(-1, stepEl.getAsInt());
            } catch (NumberFormatException malformed) {
                step = -1;
            }
        }
        return new EnterObservation(state, step, stringMember(obj, "reason"));
    }

    private static String stringMember(JsonObject obj, String member) {
        JsonElement el = obj.get(member);
        return el != null && el.isJsonPrimitive() ? el.getAsString() : null;
    }

    /** The worker-side view of one page report; {@link #result()} is the status string. */
    public record EnterObservation(String state, int step, String reason) {
        /** not-run | running | done | failed:&lt;step index&gt; — the {@code status} wire shape. */
        public String result() {
            return "failed".equals(state) ? "failed:" + Math.max(0, step) : state;
        }
    }

    private static String readScriptResource() {
        String text = readResource(SCRIPT_RESOURCE);
        if (!text.contains(CONFIG_TOKEN)) {
            throw new IllegalStateException("resource " + SCRIPT_RESOURCE + " lacks the " + CONFIG_TOKEN + " token");
        }
        return text;
    }

    private static String readResource(String path) {
        try (InputStream in = KioskUiAssets.class.getResourceAsStream(path)) {
            if (in == null) {
                throw new IllegalStateException("missing plugin resource: " + path);
            }
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        } catch (IOException e) {
            throw new IllegalStateException("unreadable plugin resource: " + path, e);
        }
    }

    /** Guard against accidental oversized payloads (the shell caps each injection item). */
    public static boolean withinInjectionCap(String css, String script) {
        return css.getBytes(StandardCharsets.UTF_8).length
                + script.getBytes(StandardCharsets.UTF_8).length <= 256 * 1024;
    }

    /** Scalar string of an eval answer value ('ok' checks); null for anything non-scalar. */
    public static String scalarString(JsonElement value) {
        return value != null && value.isJsonPrimitive() ? value.getAsString() : null;
    }

    /** Convenience: the injected pair for the current settings with empty runtime seeds. */
    public static OpenRequest.Injection openInjection(KioskSettings settings) {
        return new OpenRequest.Injection(INJECTION_NAME, CSS, script(settings, RuntimeSeed.EMPTY));
    }

    /** Test seam mirroring {@link List#of} for readable specs. */
    static List<KioskSettings.EnterStep> steps(KioskSettings.EnterStep... items) {
        return List.of(items);
    }
}
