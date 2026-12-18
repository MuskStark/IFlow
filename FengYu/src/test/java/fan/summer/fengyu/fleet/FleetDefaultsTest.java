package fan.summer.fengyu.fleet;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Defaults + locks precedence (§2.4): local overrides win unless locked, factory-value keys
 * follow the cloud, drift detection flips managed keys to local, and plugin defaults land
 * in the plugin's data dir as cloud-defaults.json.
 */
class FleetDefaultsTest {

    @TempDir
    Path temp;

    private static Map<String, String> store(Map<String, String> initial) {
        return new LinkedHashMap<>(initial);
    }

    private FleetDefaults defaults(Map<String, String> backing) {
        return new FleetDefaults(new FleetDefaults.PlatformSettings() {
            @Override
            public String read(String settingsKey, String defaultValue) {
                return backing.getOrDefault(settingsKey, defaultValue);
            }

            @Override
            public void write(String settingsKey, String value) {
                backing.put(settingsKey, value);
            }
        }, temp.resolve("plugin-data"));
    }

    @Test
    void factoryValueKeysFollowTheCloudDefault() {
        Map<String, String> backing = store(Map.of("logging.level", "INFO"));
        FleetDefaults defaults = defaults(backing);
        Map<String, Object> document = Map.of(
                "platform", Map.of("logLevel", "WARN"), "plugins", Map.of());

        Map<String, String> states = defaults.apply(document, List.of(), 1);

        assertEquals("WARN", backing.get("logging.level"));
        assertEquals(FleetDefaults.STATE_DEFAULT, states.get("logLevel"));
    }

    @Test
    void locallyChangedKeysAreNeverOverwrittenByADefault() {
        Map<String, String> backing = store(Map.of("logging.level", "DEBUG")); // user set it
        FleetDefaults defaults = defaults(backing);
        Map<String, Object> document = Map.of(
                "platform", Map.of("logLevel", "WARN"), "plugins", Map.of());

        Map<String, String> states = defaults.apply(document, List.of(), 1);

        assertEquals("DEBUG", backing.get("logging.level")); // unchanged
        assertEquals(FleetDefaults.STATE_LOCAL, states.get("logLevel"));
    }

    @Test
    void lockedKeysAlwaysTakeTheCloudValue() {
        Map<String, String> backing = store(Map.of("logging.level", "DEBUG"));
        FleetDefaults defaults = defaults(backing);
        Map<String, Object> document = Map.of(
                "platform", Map.of("logLevel", "ERROR"), "plugins", Map.of());

        Map<String, String> states = defaults.apply(document, List.of("platform.logLevel"), 1);

        assertEquals("ERROR", backing.get("logging.level"));
        assertEquals(FleetDefaults.STATE_LOCKED, states.get("logLevel"));
    }

    @Test
    void autoStartAndCheckIntervalUseTheFleetSettingKeys() {
        Map<String, String> backing = store(new HashMap<>());
        FleetDefaults defaults = defaults(backing);
        Map<String, Object> document = Map.of(
                "platform", Map.of("autoStart", "true", "checkIntervalSeconds", "600"),
                "plugins", Map.of());

        defaults.apply(document, List.of(), 1);

        assertEquals("true", backing.get("fleet.auto_start"));
        assertEquals("600", backing.get("fleet.check_interval_seconds"));
    }

    @Test
    void driftDetectionFlipsManagedKeysToLocal() {
        Map<String, String> backing = store(Map.of("logging.level", "INFO"));
        FleetDefaults defaults = defaults(backing);
        defaults.apply(Map.of("platform", Map.of("logLevel", "WARN"), "plugins", Map.of()),
                List.of(), 1);
        assertEquals("WARN", backing.get("logging.level"));

        // The user then flips the level in the UI; the agent cannot hook the write, but the
        // next check-in must notice the drift.
        backing.put("logging.level", "DEBUG");
        defaults.detectLocalDrift();
        assertEquals(FleetDefaults.STATE_LOCAL, defaults.statesSnapshot().get("logLevel"));
    }

    @Test
    void unknownPlatformKeysAreIgnored() {
        Map<String, String> backing = store(new HashMap<>());
        FleetDefaults defaults = defaults(backing);
        defaults.apply(Map.of("platform", Map.of("futureKey", "x"), "plugins", Map.of()),
                List.of(), 1);
        assertFalse(backing.containsKey("fleet.futureKey"));
        assertNull(defaults.statesSnapshot().get("futureKey"));
    }

    @Test
    void pluginDefaultsAreWrittenToThePluginDataDir() throws Exception {
        FleetDefaults defaults = defaults(new HashMap<>());
        defaults.apply(Map.of(
                "platform", Map.of(),
                "plugins", Map.of("fan.summer.webkiosk", Map.of("url", "https://board.example"))), List.of(), 7);

        Path file = temp.resolve("plugin-data").resolve("fan.summer.webkiosk")
                .resolve("cloud-defaults.json");
        assertTrue(Files.isRegularFile(file));
        String json = Files.readString(file, StandardCharsets.UTF_8);
        assertTrue(json.contains("\"revision\":7"));
        assertTrue(json.contains("https://board.example"));
    }

    @Test
    void settingsApplyMergesIntoThePluginDefaultsFile() throws Exception {
        FleetDefaults defaults = defaults(new HashMap<>());
        defaults.writePluginDefaults("fan.summer.webkiosk",
                Map.of("url", "https://board.example"), 3);
        defaults.mergePluginDefault("fan.summer.webkiosk", "reloadMinutes", "30", 4);

        String json = Files.readString(
                temp.resolve("plugin-data").resolve("fan.summer.webkiosk").resolve("cloud-defaults.json"),
                StandardCharsets.UTF_8);
        assertTrue(json.contains("https://board.example"));
        assertTrue(json.contains("\"revision\":4"));
    }

    @Test
    void applyOneMarksTheKeyLocalUnlessLocked() {
        Map<String, String> backing = store(Map.of("logging.level", "INFO"));
        FleetDefaults defaults = defaults(backing);

        assertNull(defaults.applyOne(false, "logLevel", "ERROR"));
        assertEquals("ERROR", backing.get("logging.level"));
        assertEquals(FleetDefaults.STATE_LOCAL, defaults.statesSnapshot().get("logLevel"));

        assertEquals("unknown-key", defaults.applyOne(false, "notAKey", "x"));
    }

    @Test
    void snapshotsCoverExactlyTheKnownPlatformKeys() {
        // A fresh install holds the factory log level (LoggingLevelService writes it at boot).
        Map<String, String> backing = store(Map.of("logging.level", "INFO"));
        FleetDefaults defaults = defaults(backing);
        assertEquals(FleetDefaults.PLATFORM_KEYS, List.copyOf(defaults.statesSnapshot().keySet()));
        assertEquals(FleetDefaults.PLATFORM_KEYS, List.copyOf(defaults.valuesSnapshot().keySet()));
        assertEquals(FleetDefaults.STATE_DEFAULT, defaults.statesSnapshot().get("logLevel"));
        assertEquals(FleetDefaults.STATE_DEFAULT, defaults.statesSnapshot().get("autoStart"));
    }
}
