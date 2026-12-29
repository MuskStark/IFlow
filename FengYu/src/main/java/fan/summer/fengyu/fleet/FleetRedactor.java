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
 * (plus the launch-token property) is replaced with {@code <redacted>} wherever it appears,
 * and credential-shaped text ({@code password=…}, {@code token: …}, {@code Bearer <jwt>})
 * is masked even when the secret never appeared in the environment.
 */
final class FleetRedactor {

    static final String REDACTED = "<redacted>";

    /**
     * Credential ASSIGNMENTS in free log text ({@code password=…}, {@code token: …}).
     * The console promises password masking, and env-value matching alone only covers
     * values that appear verbatim — a login line carrying a literal password leaked.
     * Conservative on purpose: only key-anchored assignments are masked, never prose.
     */
    private static final java.util.regex.Pattern CREDENTIAL_ASSIGNMENT = java.util.regex.Pattern.compile(
            "(?i)\\b(password|passwd|pwd|token|secret|api[-_]?key|authorization)\\b"
                    + "(\\s*[=:]\\s*)(bearer\\s+)?(\"?)[^\\s\",;]+");

    /** {@code Authorization: Bearer <jwt>} — the scheme word itself is not the secret. */
    private static final java.util.regex.Pattern BEARER_TOKEN = java.util.regex.Pattern.compile(
            "(?i)\\b(bearer)\\s+[^\\s\",;]+");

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

    /**
     * Replaces every known secret occurrence AND credential-shaped assignments;
     * never returns raw secret text.
     */
    String redact(String text) {
        if (text == null) {
            return null;
        }
        String redacted = text;
        for (String value : sensitiveValues) {
            redacted = redacted.replace(value, REDACTED);
        }
        redacted = CREDENTIAL_ASSIGNMENT.matcher(redacted)
                .replaceAll("$1$2$4" + java.util.regex.Matcher.quoteReplacement(REDACTED));
        return BEARER_TOKEN.matcher(redacted)
                .replaceAll("$1 " + java.util.regex.Matcher.quoteReplacement(REDACTED));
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
