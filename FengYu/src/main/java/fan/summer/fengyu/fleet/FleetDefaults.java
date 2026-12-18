package fan.summer.fengyu.fleet;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Cloud defaults + locks (fleet-protocol.md §2.4).
 *
 * <p><b>Semantics.</b> A cloud default applies to a platform key only while the key is in
 * state {@code default} (never changed locally by the user) — unless the key is listed in
 * {@code locks}, in which case the cloud value always wins and the key is reported as
 * {@code locked}. A key the user changed locally is in state {@code local} and cloud
 * defaults never overwrite it. The operator's explicit {@code settings.apply} command is
 * honored unconditionally (it is a targeted instruction, not a broadcast default) and
 * marks the key {@code local} afterwards unless it is locked.
 *
 * <p><b>Local-change detection without UI hooks.</b> The agent cannot intercept Settings
 * UI writes, so states are maintained observationally: after a cloud value was applied,
 * any check-in that finds the live value differing from the last applied value flips the
 * key to {@code local}. On first sighting, a key still holding its built-in factory value
 * counts as {@code default}; anything else counts as {@code local}.
 *
 * <p><b>Platform keys</b> are applied through {@link PlatformSettings} — {@code logLevel}
 * via {@code LoggingLevelService} (persisted under {@code logging.level} and applied to
 * the live logback context), {@code autoStart} and {@code checkIntervalSeconds} via
 * {@code AiConfigServiceHeadless.getSetting/setSetting} under the {@code fleet.auto_start}
 * / {@code fleet.check_interval_seconds} keys. Unknown platform keys are ignored (the
 * terminal stores and reports only what it understands; the server extends the vocabulary
 * with a terminal update).
 *
 * <p><b>Plugin defaults</b> are merged into {@code <pluginData>/<pluginId>/cloud-defaults.json}
 * as {@code {"revision":n,"defaults":{…},"appliedAt":…}} and the plugin reads the file on
 * its next worker start — the documented contract (the webkiosk plugin consumes it in a
 * later task; there is no live worker notification channel today, by design: plugin
 * workers are out-of-process and only read their data dir at startup).
 */
final class FleetDefaults {

    /** Settings-state vocabulary (status.settings values, §2.4). */
    static final String STATE_DEFAULT = "default";
    static final String STATE_LOCAL = "local";
    static final String STATE_LOCKED = "locked";

    /** Platform keys the agent knows how to apply locally (§2.4). */
    static final java.util.List<String> PLATFORM_KEYS =
            java.util.List.of("logLevel", "autoStart", "checkIntervalSeconds");

    /** Settings-service keys backing the platform defaults. */
    static final String KEY_LOG_LEVEL = "logging.level";
    static final String KEY_AUTO_START = "fleet.auto_start";
    static final String KEY_CHECK_INTERVAL = "fleet.check_interval_seconds";

    /** Factory values a fresh install holds; first sighting compares against these. */
    private static final Map<String, String> FACTORY_VALUES = Map.of(
            "logLevel", "INFO",
            "autoStart", "",
            "checkIntervalSeconds", "");

    /** Write/read seam over the persisted platform settings (unit-testable). */
    interface PlatformSettings {
        String read(String settingsKey, String defaultValue);

        void write(String settingsKey, String value);
    }

    private final PlatformSettings settings;
    private final Path pluginDataRoot;
    private final Map<String, String> appliedValues = new LinkedHashMap<>();
    private final Map<String, String> states = new LinkedHashMap<>();

    FleetDefaults(PlatformSettings settings, Path pluginDataRoot) {
        this.settings = settings;
        this.pluginDataRoot = pluginDataRoot;
    }

    /**
     * Applies a defaults document. {@code defaults} is the two-level map
     * {@code {"platform":{…},"plugins":{<pluginId>:{…}}}}; {@code locks} carries dotted key
     * names ({@code "platform.logLevel"}) whose cloud value always wins. Returns the
     * effective per-key states (for {@code status.settings}).
     */
    Map<String, String> apply(Map<String, Object> defaults, java.util.List<String> locks, long revision) {
        java.util.List<String> lockList = locks == null ? java.util.List.of() : locks;
        Map<String, Object> platform = section(defaults, "platform");
        Map<String, Object> plugins = section(defaults, "plugins");

        for (Map.Entry<String, Object> entry : platform.entrySet()) {
            applyPlatformKey(entry.getKey(), entry.getValue(),
                    lockList.contains("platform." + entry.getKey()));
        }
        for (Map.Entry<String, Object> entry : plugins.entrySet()) {
            if (entry.getValue() instanceof Map<?, ?> pluginDefaults) {
                writePluginDefaults(entry.getKey(), unchecked(pluginDefaults), revision);
            }
        }
        return new LinkedHashMap<>(states);
    }

    private void applyPlatformKey(String key, Object value, boolean locked) {
        String settingsKey = settingsKeyFor(key);
        if (settingsKey == null || value == null) {
            return;
        }
        String cloudValue = String.valueOf(value);
        String current = settings.read(settingsKey, "");
        String state = states.get(key);
        if (state == null) {
            state = guessState(key, current);
        }
        boolean apply = locked || STATE_DEFAULT.equals(state);
        if (apply && !cloudValue.equals(current)) {
            settings.write(settingsKey, cloudValue);
            current = cloudValue;
        }
        states.put(key, locked ? STATE_LOCKED : state);
        appliedValues.put(key, current);
    }

    /**
     * Detects user changes on tracked {@code default}-state keys: a live value that no
     * longer matches the last cloud-applied value was changed locally.
     */
    void detectLocalDrift() {
        for (Map.Entry<String, String> applied : appliedValues.entrySet()) {
            if (!STATE_DEFAULT.equals(states.get(applied.getKey()))) {
                continue;
            }
            String settingsKey = settingsKeyFor(applied.getKey());
            if (settingsKey == null) {
                continue;
            }
            String current = settings.read(settingsKey, "");
            if (!current.equals(applied.getValue())) {
                states.put(applied.getKey(), STATE_LOCAL);
            }
        }
    }

    /** Per-key states for {@code status.settings} — exactly the known platform keys. */
    Map<String, String> statesSnapshot() {
        LinkedHashMap<String, String> snapshot = new LinkedHashMap<>();
        for (String key : PLATFORM_KEYS) {
            String state = states.get(key);
            if (state == null) {
                state = guessState(key, settings.read(settingsKeyFor(key), ""));
            }
            snapshot.put(key, state);
        }
        return snapshot;
    }

    /** Effective values for {@code status.settingsValues}. */
    Map<String, String> valuesSnapshot() {
        LinkedHashMap<String, String> snapshot = new LinkedHashMap<>();
        for (String key : PLATFORM_KEYS) {
            snapshot.put(key, settings.read(settingsKeyFor(key), ""));
        }
        return snapshot;
    }

    /** Applies one explicit {@code settings.apply} command; returns an error code or null. */
    String applyOne(boolean locked, String key, String value) {
        String settingsKey = settingsKeyFor(key);
        if (settingsKey == null) {
            return "unknown-key";
        }
        settings.write(settingsKey, value);
        states.put(key, locked ? STATE_LOCKED : STATE_LOCAL);
        appliedValues.put(key, value);
        return null;
    }

    private String guessState(String key, String current) {
        String applied = appliedValues.get(key);
        if (applied != null) {
            return applied.equals(current) ? STATE_DEFAULT : STATE_LOCAL;
        }
        String factory = FACTORY_VALUES.getOrDefault(key, "");
        return factory.equals(current == null ? "" : current) ? STATE_DEFAULT : STATE_LOCAL;
    }

    /** Settings-service key backing a platform default (null = unknown key). */
    static String settingsKeyFor(String platformKey) {
        return switch (platformKey) {
            case "logLevel" -> KEY_LOG_LEVEL;
            case "autoStart" -> KEY_AUTO_START;
            case "checkIntervalSeconds" -> KEY_CHECK_INTERVAL;
            default -> null;
        };
    }

    /**
     * Writes one plugin's defaults file: {@code {"revision":n,"defaults":{…},"appliedAt":…}}.
     * JSON merge is the plugin's job at worker start; the agent never inspects plugin keys
     * (§2.4). The write is tmp + replace so a worker starting concurrently never reads a
     * torn file. A failed write never fails the check-in — the server redelivers defaults
     * on the next contact anyway.
     */
    void writePluginDefaults(String pluginId, Map<String, Object> defaults, long revision) {
        if (pluginId == null || pluginId.isBlank() || defaults == null || defaults.isEmpty()) {
            return;
        }
        Path target = pluginDataRoot.resolve(pluginId).resolve("cloud-defaults.json");
        try {
            Files.createDirectories(target.getParent());
            Map<String, Object> document = new LinkedHashMap<>();
            document.put("revision", revision);
            document.put("defaults", defaults);
            document.put("appliedAt", Instant.now().toEpochMilli());
            String json = FleetJson.mapper().writeValueAsString(document);
            Path tmp = target.resolveSibling("cloud-defaults.json.tmp");
            Files.writeString(tmp, json, StandardCharsets.UTF_8);
            Files.move(tmp, target, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException | RuntimeException ignored) {
            // best effort; see Javadoc
        }
    }

    /** Merges a single {@code settings.apply} value for one plugin into its defaults file. */
    void mergePluginDefault(String pluginId, String key, String value, long revision) {
        Path target = pluginDataRoot.resolve(pluginId).resolve("cloud-defaults.json");
        Map<String, Object> existing = new LinkedHashMap<>();
        try {
            if (Files.isRegularFile(target)) {
                var node = FleetJson.mapper().readTree(Files.readString(target, StandardCharsets.UTF_8));
                var defaults = node.get("defaults");
                if (defaults != null && defaults.isObject()) {
                    defaults.properties().forEach(entry -> existing.put(entry.getKey(),
                            jsonScalar(entry.getValue())));
                }
            }
        } catch (IOException | RuntimeException ignored) {
            // start from scratch on a torn/unreadable file
        }
        existing.put(key, value);
        writePluginDefaults(pluginId, existing, revision);
    }

    private static Object jsonScalar(com.fasterxml.jackson.databind.JsonNode node) {
        if (node.isBoolean()) {
            return node.booleanValue();
        }
        if (node.isNumber()) {
            return node.decimalValue();
        }
        return node.asText();
    }

    private static Map<String, Object> section(Map<String, Object> defaults, String name) {
        Object value = defaults == null ? null : defaults.get(name);
        return value instanceof Map<?, ?> map ? unchecked(map) : new LinkedHashMap<>();
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> unchecked(Map<?, ?> map) {
        return (Map<String, Object>) map;
    }
}
