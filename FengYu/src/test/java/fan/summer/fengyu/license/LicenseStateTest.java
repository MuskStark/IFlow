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
 * Persistence and integrity coverage for the grant state file: round-trips succeed,
 * tampered or cross-key files are indistinguishable from "no grant", and garbage input
 * never throws.
 */
class LicenseStateTest {

    private static final byte[] KEY = "state-test-key-0123456789abcdef".getBytes(StandardCharsets.UTF_8);

    @TempDir
    Path temp;

    private LicenseState state() {
        return new LicenseState(temp.resolve("license.state"), KEY);
    }

    private Path stateFile() {
        return temp.resolve("license.state");
    }

    @Test
    void saveThenLoadRoundTripsTheGrant() {
        Instant expiry = Instant.parse("2026-12-27T12:00:00Z");
        state().save(expiry);
        assertEquals(Optional.of(expiry), state().load());
    }

    @Test
    void missingFileLoadsAsNoGrant() {
        assertTrue(state().load().isEmpty());
    }

    @Test
    void tamperedExpiryLoadsAsNoGrant() throws Exception {
        state().save(Instant.now().plus(Duration.ofDays(30)));
        String content = Files.readString(stateFile(), StandardCharsets.UTF_8);
        String tampered = content.replaceAll("expiry=\\d+", "expiry=" + (Instant.now().plus(Duration.ofDays(60)).toEpochMilli()));
        Files.writeString(stateFile(), tampered, StandardCharsets.UTF_8);
        assertTrue(state().load().isEmpty());
    }

    @Test
    void tamperedMacLoadsAsNoGrant() throws Exception {
        state().save(Instant.now().plus(Duration.ofDays(30)));
        String content = Files.readString(stateFile(), StandardCharsets.UTF_8);
        String tampered = content.replaceAll("mac=[0-9a-f]+", "mac=" + "00".repeat(32));
        Files.writeString(stateFile(), tampered, StandardCharsets.UTF_8);
        assertTrue(state().load().isEmpty());
    }

    @Test
    void garbageFileLoadsAsNoGrant() throws Exception {
        Files.writeString(stateFile(), "hello world\n\u0000\u0001", StandardCharsets.UTF_8);
        assertTrue(state().load().isEmpty());
    }

    @Test
    void stateWrittenUnderADifferentKeyLoadsAsNoGrant() {
        state().save(Instant.now().plus(Duration.ofDays(30)));
        LicenseState otherKey = new LicenseState(stateFile(), "a-different-key".getBytes(StandardCharsets.UTF_8));
        assertTrue(otherKey.load().isEmpty());
    }
}
