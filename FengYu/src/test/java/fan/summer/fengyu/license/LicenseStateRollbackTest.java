package fan.summer.fengyu.license;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Coverage for the grant state file v2: round-trips, the clock-rollback high-water mark
 * (a state file whose last-seen timestamp lies beyond the tolerance counts as "no grant"),
 * and the v1→v2 discard.
 */
class LicenseStateRollbackTest {

    private static final byte[] KEY = "rollback-test-key-0123456789ab".getBytes(StandardCharsets.UTF_8);

    @TempDir
    Path temp;

    private LicenseState state() {
        return new LicenseState(temp.resolve("license.state"), KEY);
    }

    private Path stateFile() {
        return temp.resolve("license.state");
    }

    @Test
    void saveThenLoadRoundTripsWithHighWaterMark() {
        Instant expiry = Instant.parse("2026-12-27T12:00:00Z");
        state().save(expiry);
        assertEquals(Optional.of(expiry), state().load());
    }

    @Test
    void clockRolledBackBeyondToleranceInvalidatesTheGrant() {
        // Simulate a rollback: last-seen lies 48h in the future while "now" is real —
        // beyond the 24h tolerance, so the grant must count as absent.
        state().save(Instant.now().plus(Duration.ofDays(30)), Instant.now().plus(Duration.ofHours(48)));
        assertTrue(state().load().isEmpty(), "rolled-back clock must invalidate the grant");
    }

    @Test
    void smallClockAdjustmentsWithinToleranceKeepTheGrant() {
        state().save(Instant.now().plus(Duration.ofDays(30)), Instant.now().plus(Duration.ofHours(1)));
        Optional<Instant> loaded = state().load();
        assertTrue(loaded.isPresent(), "a one-hour clock correction must not invalidate the grant");
        assertTrue(loaded.get().isAfter(Instant.now()), "the persisted expiry must still be in the future");
    }

    @Test
    void saveKeepsTheHighestSeenTimestamp() throws Exception {
        Instant future = Instant.now().plus(Duration.ofHours(2));
        state().save(Instant.now().plus(Duration.ofDays(30)), future);
        // A later save with an earlier wall clock must not lower the high-water mark.
        state().save(Instant.now().plus(Duration.ofDays(31)));

        String content = Files.readString(stateFile(), StandardCharsets.UTF_8);
        long persisted = Long.parseLong(content.lines()
                .filter(line -> line.startsWith("last=")).findFirst().orElseThrow().substring("last=".length()));
        assertTrue(persisted >= future.toEpochMilli() - 1000, "high-water must survive later saves: " + persisted);
    }

    @Test
    void legacyV1StateFilesAreDiscarded() throws Exception {
        Files.writeString(stateFile(), "v=1\nexpiry=1767225600000\nmac=00\n", StandardCharsets.UTF_8);
        assertTrue(state().load().isEmpty(), "pre-sealing state files must be discarded");
    }
}
