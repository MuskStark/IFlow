package fan.summer.fengyu.fleet;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Durable state: the client sequence is monotonic across restarts, ack ids are idempotent
 * (persisted BEFORE execution survives a crash), and both files round-trip.
 */
class FleetStateStoreTest {

    @TempDir
    Path temp;

    @Test
    void clientSeqIsMonotonicAcrossReloads() {
        FleetStateStore first = new FleetStateStore(temp);
        assertEquals(1, first.nextSeq());
        assertEquals(2, first.nextSeq());

        FleetStateStore reloaded = new FleetStateStore(temp);
        assertEquals(3, reloaded.nextSeq());
    }

    @Test
    void pendingAckIsDurableBeforeExecutionSoRedeliveryNeverRunsTwice() {
        FleetStateStore store = new FleetStateStore(temp);
        assertFalse(store.isAcked("c_1"));
        // Simulate the crash window: the placeholder is persisted, then the process dies.
        store.recordPending("c_1");

        FleetStateStore afterCrash = new FleetStateStore(temp);
        assertTrue(afterCrash.isAcked("c_1"), "the id must stay acked across a restart");
    }

    @Test
    void completeOverwritesThePlaceholderWithTheOutcome() {
        FleetStateStore store = new FleetStateStore(temp);
        store.recordPending("c_1");
        store.complete("c_1", true, Map.of("level", "WARN"), null, 1734000000000L);

        List<FleetStateStore.AckEntry> pending = store.pendingAcks();
        assertEquals(1, pending.size());
        assertTrue(pending.get(0).ok());
        assertEquals(null, pending.get(0).error());
        assertEquals(Map.of("level", "WARN"), pending.get(0).result());

        FleetStateStore reloaded = new FleetStateStore(temp);
        assertEquals(1, reloaded.pendingAcks().size());
    }

    @Test
    void recordPendingIsIdempotent() {
        FleetStateStore store = new FleetStateStore(temp);
        store.recordPending("c_1");
        store.recordPending("c_1");
        assertEquals(1, store.pendingAcks().size());
    }

    @Test
    void clearAcksDropsOnlyWhatWasSent() {
        FleetStateStore store = new FleetStateStore(temp);
        store.recordPending("c_1");
        store.recordPending("c_2");
        store.complete("c_1", true, Map.of(), null, 1L);
        store.clearAcks(store.pendingAcks().stream()
                .filter(a -> a.commandId().equals("c_1")).toList());
        assertEquals(1, store.pendingAcks().size());
        assertEquals("c_2", store.pendingAcks().get(0).commandId());
    }

    @Test
    void trimAcksBoundsTheQueue() {
        FleetStateStore store = new FleetStateStore(temp);
        for (int i = 0; i < 5; i++) {
            store.recordPending("c_" + i);
        }
        store.trimAcks(2);
        List<FleetStateStore.AckEntry> pending = store.pendingAcks();
        assertEquals(2, pending.size());
        assertEquals("c_3", pending.get(0).commandId()); // oldest dropped
    }

    @Test
    void serverDocumentAndSessionRoundTrip() {
        FleetStateStore store = new FleetStateStore(temp);
        store.applyServerDocument(12, 3,
                Map.of("platform", Map.of("logLevel", "WARN"), "plugins", Map.of()), List.of("platform.logLevel"));
        store.setServerInterval(120);
        store.setSession(new FleetStateStore.Session("s_1", 10, 1734001800000L));
        store.recordSettings(Map.of("logLevel", "locked"), Map.of("logLevel", "WARN"));

        FleetStateStore reloaded = new FleetStateStore(temp);
        assertEquals(12, reloaded.defaultsRevision());
        assertEquals(3, reloaded.policyRevision());
        assertEquals(120, reloaded.intervalOverrideSeconds());
        assertEquals("WARN", ((Map<?, ?>) reloaded.defaults().get("platform")).get("logLevel"));
        assertEquals(List.of("platform.logLevel"), reloaded.locks());
        assertEquals("s_1", reloaded.session().id());
        assertEquals(Map.of("logLevel", "locked"), reloaded.settingsStates());
    }

    @Test
    void sessionExpiryCheck() {
        FleetStateStore.Session past = new FleetStateStore.Session("s", 10, 1000L);
        FleetStateStore.Session future = new FleetStateStore.Session("s", 10, Long.MAX_VALUE);
        assertFalse(past.active(Long.MAX_VALUE));
        assertTrue(future.active(1000L));
    }

    @Test
    void updateInProgressFlagPersistsWhileTheProcessRuns() throws Exception {
        FleetStateStore store = new FleetStateStore(temp);
        store.setUpdateInProgress("pkg_app", "4.0.9", 1734000000000L);
        assertEquals("pkg_app", store.updateInProgress().packageId());
        assertEquals("4.0.9", store.updateInProgress().targetVersion());
        // The flag must survive a crash of the backend process that armed the update,
        // so the NEW state store reads it from disk before clearing it (§5.4).
        com.fasterxml.jackson.databind.JsonNode persisted = FleetJson.mapper().readTree(
                java.nio.file.Files.readString(temp.resolve("fleet").resolve("state.json")));
        assertEquals("pkg_app", persisted.path("updateInProgress").path("packageId").asText());
        assertEquals("4.0.9", persisted.path("updateInProgress").path("targetVersion").asText());
    }

    @Test
    void updateInProgressFlagClearsOnTheNextStart() throws Exception {
        FleetStateStore armed = new FleetStateStore(temp);
        armed.setUpdateInProgress("pkg_app", "4.0.9", 1734000000000L);

        // "Next start": the new process's state store loads the flag, clears it and
        // persists the removal — scheduling resumes, no re-apply window remains.
        FleetStateStore restarted = new FleetStateStore(temp);
        assertNull(restarted.updateInProgress());
        com.fasterxml.jackson.databind.JsonNode persisted = FleetJson.mapper().readTree(
                java.nio.file.Files.readString(temp.resolve("fleet").resolve("state.json")));
        assertFalse(persisted.has("updateInProgress"));
    }
}
