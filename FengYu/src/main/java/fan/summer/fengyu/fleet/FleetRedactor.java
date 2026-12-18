package fan.summer.fengyu.fleet;

import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Redacts secret-bearing environment values at the fleet upload boundary (log tails and
 * diagnostics bundles). Mirrors the worker-boundary redactor in
 * {@code fan.summer.fengyu.plugin.runtime} — that class is deliberately package-private to
 * the plugin runtime, so the fleet package keeps its own copy of the same narrow contract:
 * every value of an env key ending in {@code _PASSWORD}/{@code _SECRET}/{@code _TOKEN}
 * (plus the launch-token property) is replaced with {@code <redacted>} wherever it appears.
 */
final class FleetRedactor {

    static final String REDACTED = "<redacted>";

    private final List<String> sensitiveValues;
    private final Map<String, String> environment;

    private FleetRedactor(List<String> sensitiveValues, Map<String, String> environment) {
        this.sensitiveValues = sensitiveValues;
        this.environment = environment;
    }

    static FleetRedactor fromEnvironment(Map<String, String> environment) {
        List<String> values = environment.entrySet().stream()
                .filter(entry -> isSensitiveKey(entry.getKey()))
                .map(Map.Entry::getValue)
                .filter(value -> value != null && !value.isEmpty())
                .distinct()
                .sorted(Comparator.comparingInt(String::length).reversed())
                .toList();
        return new FleetRedactor(values, environment);
    }

    /** Replaces every known secret occurrence; never returns raw secret text. */
    String redact(String text) {
        if (text == null) {
            return null;
        }
        String redacted = text;
        for (String value : sensitiveValues) {
            redacted = redacted.replace(value, REDACTED);
        }
        return redacted;
    }

    /** True when the value the key maps to is secret-bearing (used for JVM flag filtering). */
    boolean isSensitiveValue(String value) {
        return value != null && sensitiveValues.contains(value);
    }

    private static boolean isSensitiveKey(String key) {
        String normalized = key.toUpperCase(Locale.ROOT);
        return normalized.endsWith("_PASSWORD")
                || normalized.endsWith("_SECRET")
                || normalized.endsWith("_TOKEN")
                || normalized.equals("FENGYU_AUTH_TOKEN")
                || normalized.equals("FENGYU_FLEET_KEY")
                || normalized.equals("FENGYU_KIOSK_BROKER_TOKEN");
    }
}
