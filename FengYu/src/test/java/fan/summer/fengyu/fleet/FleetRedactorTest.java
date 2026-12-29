package fan.summer.fengyu.fleet;

import org.junit.jupiter.api.Test;

import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** The fleet upload-boundary redactor: env-value matching plus credential-shaped text. */
class FleetRedactorTest {

    @Test
    void sensitiveEnvironmentValuesAreReplacedWhereverTheyAppear() {
        FleetRedactor redactor = FleetRedactor.fromEnvironment(Map.of(
                "FENGYU_AUTH_TOKEN", "abc123secretvalue",
                "FENGYU_FLEET_KEY", "4ac5a781ccf1b6c9"));
        assertEquals("login with <redacted> failed",
                redactor.redact("login with abc123secretvalue failed"));
        assertEquals("key <redacted> never leaks",
                redactor.redact("key 4ac5a781ccf1b6c9 never leaks"));
    }

    @Test
    void credentialAssignmentsAreMaskedEvenWithoutAKnownEnvValue() {
        // The console promises password masking; env-value matching alone missed literal
        // credential assignments in free log text (observed live: "password S3cretValue").
        FleetRedactor redactor = FleetRedactor.fromEnvironment(Map.of());
        assertEquals("user logged in with password=<redacted>",
                redactor.redact("user logged in with password=S3cretValue"));
        assertEquals("token: <redacted> accepted",
                redactor.redact("token: hunter2 accepted"));
        assertEquals("apiKey = <redacted> rotated",
                redactor.redact("apiKey = hunter2 rotated"));
        assertEquals("Authorization: <redacted>",
                redactor.redact("Authorization: Bearer eyJhbGciOi"));
    }

    @Test
    void proseContainingSensitiveWordsIsPreserved() {
        FleetRedactor redactor = FleetRedactor.fromEnvironment(Map.of());
        assertEquals("the token bucket refilled to capacity",
                redactor.redact("the token bucket refilled to capacity"));
        assertEquals("set your password policy next",
                redactor.redact("set your password policy next"));
    }
}
