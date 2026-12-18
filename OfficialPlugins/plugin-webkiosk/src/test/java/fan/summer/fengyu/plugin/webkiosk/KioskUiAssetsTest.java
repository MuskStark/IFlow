package fan.summer.fengyu.plugin.webkiosk;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Pins the assembled {@code webkiosk.ui} injection: the config literal carries the baked
 * limits/steps/login guard as JSON string literals (quotes and {@code </script>} safely
 * escaped, never raw), the fingerprint makes a re-applied identical config a no-op while a
 * changed one rebuilds, the page report parser maps to the {@code status} wire shape, and the
 * whole payload stays within the shell's per-injection byte cap.
 */
class KioskUiAssetsTest {

    private static final Gson GSON = new Gson();

    private static KioskSettings settingsWithSteps() {
        return KioskSettings.defaults()
                .apply(new fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput(
                        "https://a.example/", null, null, null, null, null, null, true, "alice",
                        "pw", false, null, null, null, null,
                        List.of(
                                new fan.summer.webkiosk.contract.WebKioskContract.EnterStepInput(
                                        "#nav", 1200, true),
                                new fan.summer.webkiosk.contract.WebKioskContract.EnterStepInput(
                                        "button[aria-label='演示']", null, null)),
                        true, "present|bigscreen"));
    }

    private static KioskUiAssets.RuntimeSeed seed() {
        return new KioskUiAssets.RuntimeSeed(7, "heap", 1_700_000_000_000L, 1.1);
    }

    @Test
    void theScriptTemplateShipsAsAResourceWithTheConfigToken() {
        assertTrue(KioskUiAssets.scriptTemplate().contains("var CFG = __FENGYU_UI_CONFIG__;"),
                "the logic lives in the resource file; Java only substitutes the token");
        assertTrue(KioskUiAssets.scriptTemplate().contains("__fengyuKioskUiRetryEnter"));
        assertFalse(KioskUiAssets.css().isBlank());
    }

    @Test
    void theConfigLiteralCarriesLimitsStepsAndLoginGuard() {
        KioskSettings settings = settingsWithSteps();
        String script = KioskUiAssets.script(settings, seed());

        assertTrue(script.contains("\"version\":\"v"), "the fingerprint must be baked");
        assertTrue(script.contains("\"monitorKey\":\"webkiosk.ui.monitor\""), script);
        assertTrue(script.contains("\"heapLimitMb\":1536"), script);
        assertTrue(script.contains("\"nodeLimit\":600000"), script);
        assertTrue(script.contains("\"reloadCount\":7"), "runtime seeds are baked");
        assertTrue(script.contains("\"lastReloadAt\":1700000000000"), script);
        assertTrue(script.contains("\"zoomFactor\":1.1"), script);
        assertTrue(script.contains("\"doneUrlPattern\":\"present|bigscreen\""), script);
        assertTrue(script.contains("\"enabled\":true,\"urlPattern\":\""), "the login guard rides in the config");
        assertTrue(script.contains("\"selector\":\"#nav\""), script);
        assertTrue(script.contains("\"waitMs\":1200"), script);
        assertTrue(script.contains("\"required\":true"), script);
        // Gson's HTML-safe JSON escaping replaces '=' and single quotes with their unicode
        // escape sequences — still valid JSON that round-trips to the original selector.
        assertTrue(script.contains("\"selector\":\"button[aria-label\\u003d\\u0027演示\\u0027]\""), script);
        // The baked login PASSWORD must never ride in the injection — only the enabled flag
        // and the URL pattern cross the boundary.
        assertFalse(script.contains("pw"));
    }

    @Test
    void aDisabledStepListStaysInTheConfigButReportsNotRun() {
        KioskSettings off = settingsWithSteps().apply(new fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput(
                null, null, null, null, null, null, null, null, null, null, null, null, null,
                null, null, null, false, null));
        String script = KioskUiAssets.script(off, KioskUiAssets.RuntimeSeed.EMPTY);
        assertTrue(script.contains("\"enter\":{\"enabled\":false"), script);
        // the saved steps survive a disable (they are used again on re-enable)
        assertTrue(script.contains("\"selector\":\"#nav\""), script);
    }

    @Test
    void quotesAndScriptClosersInTheSelectorStayEscapedJsonLiterals() {
        String hostile = "div[data-x=\"a\"]</script><img src=x onerror=alert(1)>";
        KioskSettings settings = KioskSettings.defaults()
                .apply(new fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput(
                        "https://a.example/", null, null, null, null, null, null, null, null,
                        null, null, null, null, null, null,
                        List.of(new fan.summer.webkiosk.contract.WebKioskContract.EnterStepInput(
                                hostile, null, null)), true, null));
        String script = KioskUiAssets.script(settings, KioskUiAssets.RuntimeSeed.EMPTY);

        // Gson's default (HTML-safe) JSON escaping defuses </script> inside the literal.
        assertFalse(script.contains("</script>"), "a raw script closer must never appear");
        assertTrue(script.contains("\\u003c/script\\u003e"), script);
        assertTrue(script.contains("\\\"a\\\""), "embedded quotes must stay JSON-escaped");
        // The literal round-trips: parsing it back yields the exact selector.
        JsonObject cfg = extractConfig(script);
        assertEquals(hostile, cfg.getAsJsonObject("enter").getAsJsonArray("steps").get(0)
                .getAsJsonObject().get("selector").getAsString());
    }

    @Test
    void theConfigRoundTripsThroughJsonAndTheScriptStaysWithinTheInjectionCap() {
        String script = KioskUiAssets.script(settingsWithSteps(), seed());
        JsonObject cfg = extractConfig(script);
        assertEquals(1536, cfg.get("heapLimitMb").getAsInt());
        assertEquals(600000, cfg.get("nodeLimit").getAsInt());
        assertEquals("present|bigscreen", cfg.getAsJsonObject("enter").get("doneUrlPattern").getAsString());
        assertTrue(KioskUiAssets.withinInjectionCap(KioskUiAssets.css(), script),
                "css + script must fit the shell's 256 KiB per-item cap");
    }

    @Test
    void theFingerprintIsSettingsOnlyAndChangesWithTheSteps() {
        KioskUiAssets.RuntimeSeed a = new KioskUiAssets.RuntimeSeed(1, "heap", 1L, 1.0);
        KioskUiAssets.RuntimeSeed b = new KioskUiAssets.RuntimeSeed(99, "manual", 2L, 2.0);
        assertEquals(KioskUiAssets.fingerprint(settingsWithSteps()),
                KioskUiAssets.fingerprint(settingsWithSteps()),
                "identical settings → identical fingerprint regardless of runtime seeds");
        String withSteps = KioskUiAssets.script(settingsWithSteps(), a);
        String sameSettingsOtherSeed = KioskUiAssets.script(settingsWithSteps(), b);
        assertEquals(extractVersion(withSteps), extractVersion(sameSettingsOtherSeed),
                "runtime-only differences must NOT rebuild the page UI");
        KioskSettings other = settingsWithSteps().apply(new fan.summer.webkiosk.contract.WebKioskContract.SaveSettingsInput(
                null, null, null, null, null, null, null, null, null, null, null, null, null,
                null, null, List.of(new fan.summer.webkiosk.contract.WebKioskContract.EnterStepInput(
                        "#different", null, null)), null, null));
        assertNotEquals(extractVersion(withSteps), extractVersion(KioskUiAssets.script(other, a)),
                "changed steps must change the fingerprint so the live page rebuilds");
    }

    @Test
    void theReportParserMapsPageStateOntoTheStatusWireShape() {
        JsonObject report = new JsonObject();
        report.addProperty("state", "failed");
        report.addProperty("step", 2);
        report.addProperty("reason", "element not found within 15 s");
        KioskUiAssets.EnterObservation failed = KioskUiAssets.parseEnterResult(report);
        assertNotNull(failed);
        assertEquals("failed:2", failed.result());
        assertEquals("element not found within 15 s", failed.reason());

        report.addProperty("state", "done");
        report.addProperty("step", -1);
        assertEquals("done", KioskUiAssets.parseEnterResult(report).result());

        assertEquals("running", KioskUiAssets.parseEnterResult(
                com.google.gson.JsonParser.parseString("{\"state\":\"running\",\"step\":0}")).result());
        assertEquals("not-run", KioskUiAssets.parseEnterResult(
                com.google.gson.JsonParser.parseString("{\"state\":\"not-run\",\"step\":-1}")).result());

        // Anything malformed or unknown keeps the worker's cached value (null here).
        assertNull(KioskUiAssets.parseEnterResult(null));
        assertNull(KioskUiAssets.parseEnterResult(com.google.gson.JsonParser.parseString("\"text\"")));
        assertNull(KioskUiAssets.parseEnterResult(com.google.gson.JsonParser.parseString("{\"state\":\"weird\"}")));
        assertNull(KioskUiAssets.parseEnterResult(com.google.gson.JsonParser.parseString("{}")));
    }

    @Test
    void evalHelperScriptsNeverCarryPageData() {
        String retry = KioskUiAssets.RETRY_ENTER_SCRIPT;
        assertTrue(retry.contains("__fengyuKioskUiRetryEnter"));
        assertTrue(KioskUiAssets.READ_ENTER_RESULT_SCRIPT.endsWith("window.__fengyuKioskEnterResult || null"));
        assertNull(KioskUiAssets.scalarString(null));
        assertNull(KioskUiAssets.scalarString(com.google.gson.JsonParser.parseString("{\"a\":1}")));
        assertEquals("ok", KioskUiAssets.scalarString(com.google.gson.JsonParser.parseString("\"ok\"")));
    }

    /** Extracts the {@code var CFG = {…};} literal from an assembled script. */
    private static JsonObject extractConfig(String script) {
        int at = script.indexOf("var CFG = ");
        assertTrue(at >= 0, "assembled script must carry the config literal");
        int from = at + "var CFG = ".length();
        int to = script.indexOf(';', from);
        return GSON.fromJson(script.substring(from, to), JsonObject.class);
    }

    private static String extractVersion(String script) {
        return extractConfig(script).get("version").getAsString();
    }
}
