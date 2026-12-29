package fan.summer.fengyu.license;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.core.read.ListAppender;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.LoggerFactory;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayDeque;
import java.util.List;
import java.util.Optional;
import java.util.Queue;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Decision coverage for the recurring guard: refresh cadence, grant clamping, offline
 * tolerance while a grant is valid, silent termination only when expired AND unreachable,
 * and total silence (no fetch, no termination) while disabled.
 */
class LicenseGuardTest {

    private static final byte[] KEY = "guard-test-key-0123456789abcdef".getBytes(StandardCharsets.UTF_8);

    @TempDir
    Path temp;

    private MutableClock clock;
    private LicenseState state;
    private AtomicInteger terminations;
    private ListAppender<ch.qos.logback.classic.spi.ILoggingEvent> logEvents;

    @BeforeEach
    void setUp() {
        clock = new MutableClock(Instant.parse("2026-11-27T00:00:00Z"));
        state = new LicenseState(temp.resolve("license.state"), KEY);
        terminations = new AtomicInteger();
        logEvents = new ListAppender<>();
        logEvents.start();
        ((Logger) LoggerFactory.getLogger(LicenseGuard.class)).addAppender(logEvents);
    }

    @AfterEach
    void detachLogCapture() {
        ((Logger) LoggerFactory.getLogger(LicenseGuard.class)).detachAppender(logEvents);
    }

    /** Controllable client: returns queued responses and counts attempts. */
    private static final class StubClient extends LicenseClient {
        private final Queue<Optional<Instant>> responses;
        int fetches;

        StubClient(List<Optional<Instant>> responses) {
            super("", new byte[0]);
            this.responses = new ArrayDeque<>(responses);
        }

        StubClient(String endpoint, List<Optional<Instant>> responses) {
            super(endpoint, new byte[0]);
            this.responses = new ArrayDeque<>(responses);
        }

        @Override
        Optional<Instant> fetch(Instant now) {
            fetches++;
            return responses.isEmpty() ? Optional.empty() : responses.poll();
        }
    }

    private static final class MutableClock extends Clock {
        private Instant now;

        MutableClock(Instant start) {
            this.now = start;
        }

        void advance(Duration duration) {
            now = now.plus(duration);
        }

        @Override
        public Instant instant() {
            return now;
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }
    }

    private LicenseGuard guard(StubClient client) {
        return new LicenseGuard(true, client, state, clock, terminations::incrementAndGet);
    }

    @Test
    void disabledGuardDoesNothing() {
        StubClient client = new StubClient(List.of());
        LicenseGuard guard = new LicenseGuard(false, client, state, clock, terminations::incrementAndGet);

        guard.evaluate();

        assertEquals(0, client.fetches);
        assertEquals(0, terminations.get());
        assertTrue(state.load().isEmpty());
    }

    @Test
    void firstSuccessfulFetchPersistsTheGrant() {
        Instant granted = clock.instant().plus(Duration.ofDays(30));
        StubClient client = new StubClient(List.of(Optional.of(granted)));

        guard(client).evaluate();

        assertEquals(1, client.fetches);
        assertEquals(Optional.of(granted), state.load());
        assertEquals(0, terminations.get());
    }

    @Test
    void validGrantBeyondTheRefreshWindowSkipsTheNetwork() {
        state.save(clock.instant().plus(Duration.ofDays(20)));
        StubClient client = new StubClient(List.of());

        guard(client).evaluate();

        assertEquals(0, client.fetches);
        assertEquals(0, terminations.get());
    }

    @Test
    void grantInsideTheRefreshWindowIsRefreshedAndClampedToOneMonth() {
        state.save(clock.instant().plus(Duration.ofDays(3)));
        // Server grants far more than the policy ceiling — the client clamps to MAX_GRANT.
        StubClient client = new StubClient(List.of(Optional.of(clock.instant().plus(Duration.ofDays(365)))));

        guard(client).evaluate();

        assertEquals(1, client.fetches);
        assertEquals(Optional.of(clock.instant().plus(LicenseGuard.MAX_GRANT)), state.load());
        assertEquals(0, terminations.get());
    }

    @Test
    void failedFetchWhileTheGrantIsValidIsTolerated() {
        state.save(clock.instant().plus(Duration.ofDays(3)));
        StubClient client = new StubClient(List.of());

        guard(client).evaluate();

        assertEquals(1, client.fetches);
        assertEquals(0, terminations.get());
        assertEquals(Optional.of(clock.instant().plus(Duration.ofDays(3))), state.load());
    }

    @Test
    void expiredGrantWithUnreachableServerTerminatesSilently() {
        state.save(clock.instant().plus(Duration.ofDays(1)));
        clock.advance(Duration.ofDays(2));
        StubClient client = new StubClient(List.of());

        guard(client).evaluate();

        assertEquals(1, client.fetches);
        assertEquals(1, terminations.get());
    }

    @Test
    void terminationLogsExactlyOneDiagnosabilityLineWithHostAndPort() {
        state.save(clock.instant().plus(Duration.ofDays(1)));
        clock.advance(Duration.ofDays(2));
        StubClient client = new StubClient("https://guard.example:8443", List.of());

        guard(client).evaluate();

        assertEquals(1, terminations.get());
        assertEquals(1, logEvents.list.size());
        var event = logEvents.list.getFirst();
        assertEquals(Level.WARN, event.getLevel());
        assertEquals("license endpoint unreachable — halting (guard.example:8443)",
                event.getFormattedMessage());
    }

    @Test
    void toleratedFailureWhileTheGrantIsValidLogsNothing() {
        state.save(clock.instant().plus(Duration.ofDays(3)));
        StubClient client = new StubClient("https://guard.example:8443", List.of());

        guard(client).evaluate();

        assertEquals(0, terminations.get());
        assertEquals(List.of(), logEvents.list);
    }

    @Test
    void neverGrantedInstallWithUnreachableServerTerminates() {
        StubClient client = new StubClient(List.of());

        guard(client).evaluate();

        assertEquals(1, client.fetches);
        assertEquals(1, terminations.get());
    }

    @Test
    void evaluateSwallowsAnythingAndNeverThrows() {
        LicenseClient throwing = new LicenseClient("", new byte[0]) {
            @Override
            Optional<Instant> fetch(Instant now) {
                throw new IllegalStateException("boom");
            }
        };
        state.save(clock.instant().minusSeconds(1));

        assertDoesNotThrow(() ->
                new LicenseGuard(true, throwing, state, clock, terminations::incrementAndGet).evaluate());
        assertEquals(0, terminations.get());
    }
}
