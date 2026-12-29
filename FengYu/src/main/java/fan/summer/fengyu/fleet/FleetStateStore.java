package fan.summer.fengyu.fleet;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Durable fleet-agent state under {@code <runtimeRoot>/fleet/}: {@code state.json} (the
 * monotonic client sequence number, the last applied defaults/policy revisions, the cloud
 * defaults + locks, the per-key settings states, and the active maintenance session) and
 * {@code acks.json} (command acknowledgements waiting to reach the server). Both files are
 * rewritten atomically (tmp + atomic move) on every mutation; a torn or missing file
 * simply resets to defaults — every value here is recoverable from the next check-in.
 */
final class FleetStateStore {

    /** One queued acknowledgement (fleet-protocol.md §2.2 {@code acks[]}). */
    record AckEntry(String commandId, boolean ok, Object result, String error, long finishedAt) {}

    /** The active maintenance session as learned from the server (§2.2 {@code session}). */
    record Session(String id, int pollSeconds, long endsAt) {
        boolean active(long nowMillis) {
            return id != null && !id.isBlank() && nowMillis < endsAt;
        }
    }

    /**
     * The armed-but-not-yet-applied app update (§5.4): set when the shell accepted
     * {@code update.apply}, cleared at the next backend start. While set, the agent pauses
     * all fleet traffic and refuses further {@code update.apply} commands
     * ({@code shell-busy}) so a crash-loop can never re-apply the same archive.
     */
    record UpdateInProgress(String packageId, String targetVersion, long startedAt) {}

    private static final org.slf4j.Logger log =
            org.slf4j.LoggerFactory.getLogger(FleetStateStore.class);

    private final Path stateFile;
    private final Path acksFile;
    private final Object lock = new Object();

    private long clientSeq;
    private long defaultsRevision = -1;
    private long policyRevision = -1;
    private int intervalOverrideSeconds = -1;
    private Map<String, Object> defaults = new LinkedHashMap<>();
    private List<String> locks = new ArrayList<>();
    private Map<String, String> settingsStates = new LinkedHashMap<>();
    private Map<String, String> settingsValues = new LinkedHashMap<>();
    private Session session;
    private UpdateInProgress updateInProgress;
    private List<AckEntry> acks = new ArrayList<>();
    /** Hash of the last APPLIED defaults document — a stale revision from an older server
     * generation must not silently ignore a different document (E2E-verified: after a server
     * state reset every terminal skipped cloud defaults+locks until the counter caught up). */
    private String defaultsDocumentHash = "";

    FleetStateStore(Path runtimeRoot) {
        Path dir = runtimeRoot.resolve("fleet");
        this.stateFile = dir.resolve("state.json");
        this.acksFile = dir.resolve("acks.json");
        load();
        // "Next start": the backend process that armed the update has ended (win or crash).
        // The new process either runs the new version (the server's rollout derivation
        // compares appVersion) or the apply failed — either way scheduling resumes and the
        // crash-loop protection falls back to the command-level not-newer/acked-id gates.
        UpdateInProgress stale = updateInProgress;
        if (stale != null) {
            updateInProgress = null;
            save();
            log.info("Fleet update-in-progress flag cleared at startup (armed target version "
                    + "{} was never observed applying in this process)", stale.targetVersion());
        }
    }

    // ── sequence ────────────────────────────────────────────────────────────────

    long nextSeq() {
        synchronized (lock) {
            clientSeq++;
            save();
            return clientSeq;
        }
    }

    // ── revisions / defaults / locks ────────────────────────────────────────────

    long defaultsRevision() {
        synchronized (lock) {
            return defaultsRevision;
        }
    }

    long policyRevision() {
        synchronized (lock) {
            return policyRevision;
        }
    }

    Map<String, Object> defaults() {
        synchronized (lock) {
            return deepCopy(defaults);
        }
    }

    List<String> locks() {
        synchronized (lock) {
            return List.copyOf(locks);
        }
    }

    /**
     * Stores the server's defaults document. {@code null} sections keep the previous ones —
     * the server sends a full snapshot when it sends anything (§2.4), but a conservative
     * read beats losing state over a partial body.
     */
    void applyServerDocument(long defaultsRevision, long policyRevision,
            Map<String, Object> defaults, List<String> locks) {
        synchronized (lock) {
            if (defaultsRevision >= 0) {
                this.defaultsRevision = defaultsRevision;
            }
            this.defaultsDocumentHash = documentHash(defaults, locks);
            if (policyRevision >= 0) {
                this.policyRevision = policyRevision;
            }
            if (defaults != null) {
                this.defaults = defaults;
            }
            if (locks != null) {
                this.locks = locks;
            }
            save();
        }
    }

    /** The hash of the last applied defaults document ("" for never-applied). */
    String defaultsDocumentHash() {
        synchronized (lock) {
            return defaultsDocumentHash;
        }
    }

    /** Canonical sha256 over the defaults+locks document content. */
    static String documentHash(Map<String, Object> defaults, List<String> locks) {
        try {
            java.util.LinkedHashMap<String, Object> canonical = new java.util.LinkedHashMap<>();
            canonical.put("defaults", defaults == null ? Map.of() : defaults);
            java.util.List<String> sorted = locks == null ? java.util.List.of() : locks.stream().sorted().toList();
            canonical.put("locks", sorted);
            byte[] raw = FleetJson.mapper().writeValueAsBytes(canonical);
            return java.util.HexFormat.of().formatHex(
                    java.security.MessageDigest.getInstance("SHA-256").digest(raw));
        } catch (Exception e) {
            return "";
        }
    }

    void setServerInterval(int seconds) {
        synchronized (lock) {
            this.intervalOverrideSeconds = seconds;
            save();
        }
    }

    int intervalOverrideSeconds() {
        synchronized (lock) {
            return intervalOverrideSeconds;
        }
    }

    // ── settings states (status.settings / status.settingsValues) ───────────────

    Map<String, String> settingsStates() {
        synchronized (lock) {
            return new LinkedHashMap<>(settingsStates);
        }
    }

    Map<String, String> settingsValues() {
        synchronized (lock) {
            return new LinkedHashMap<>(settingsValues);
        }
    }

    void recordSettings(Map<String, String> states, Map<String, String> values) {
        synchronized (lock) {
            this.settingsStates = new LinkedHashMap<>(states);
            this.settingsValues = new LinkedHashMap<>(values);
            save();
        }
    }

    // ── session ─────────────────────────────────────────────────────────────────

    Session session() {
        synchronized (lock) {
            return session;
        }
    }

    void setSession(Session updated) {
        synchronized (lock) {
            this.session = updated;
            save();
        }
    }

    // ── app update in progress (§5.4) ───────────────────────────────────────────

    /** The armed app update, or {@code null} once the backend restarted (or never armed). */
    UpdateInProgress updateInProgress() {
        synchronized (lock) {
            return updateInProgress;
        }
    }

    /** Persists the flag the moment the shell accepts the apply job. */
    void setUpdateInProgress(String packageId, String targetVersion, long startedAt) {
        synchronized (lock) {
            this.updateInProgress = new UpdateInProgress(packageId, targetVersion, startedAt);
            save();
        }
    }

    // ── acknowledgements ────────────────────────────────────────────────────────

    /** Whether this command id already has an acknowledgement (executed or pending). */
    boolean isAcked(String commandId) {
        synchronized (lock) {
            return acks.stream().anyMatch(a -> a.commandId().equals(commandId));
        }
    }

    /**
     * Persists a placeholder ack BEFORE the command runs: a crash mid-execution leaves the
     * id present, so a redelivered command can never run twice (idempotency contract).
     */
    void recordPending(String commandId) {
        synchronized (lock) {
            if (isAcked(commandId)) {
                return;
            }
            acks.add(new AckEntry(commandId, false, Map.of(), "interrupted",
                    System.currentTimeMillis()));
            saveAcks();
        }
    }

    /** Overwrites the placeholder with the real outcome. */
    void complete(String commandId, boolean ok, Object result, String error, long finishedAt) {
        synchronized (lock) {
            acks.removeIf(a -> a.commandId().equals(commandId));
            acks.add(new AckEntry(commandId, ok, result == null ? Map.of() : result, error, finishedAt));
            saveAcks();
        }
    }

    /** Snapshot of the queued acks for the next request body. */
    List<AckEntry> pendingAcks() {
        synchronized (lock) {
            return List.copyOf(acks);
        }
    }

    /** Drops acks the server has received (called after a 2xx request that carried them). */
    void clearAcks(List<AckEntry> sent) {
        synchronized (lock) {
            acks.removeAll(sent);
            saveAcks();
        }
    }

    /** Bounds runaway queues: the server stops redelivering after 24 h (§2.2). */
    void trimAcks(int max) {
        synchronized (lock) {
            while (acks.size() > max) {
                acks.remove(0);
            }
            saveAcks();
        }
    }

    // ── persistence ─────────────────────────────────────────────────────────────

    private void save() {
        persist(stateFile, stateJson());
    }

    private void saveAcks() {
        persist(acksFile, acksJson());
    }

    private ObjectNode stateJson() {
        ObjectNode root = FleetJson.mapper().createObjectNode();
        root.put("clientSeq", clientSeq);
        root.put("defaultsRevision", defaultsRevision);
        root.put("policyRevision", policyRevision);
        root.put("defaultsDocumentHash", defaultsDocumentHash);
        root.put("intervalOverrideSeconds", intervalOverrideSeconds);
        root.set("defaults", FleetJson.mapper().valueToTree(defaults));
        ArrayNode lockArray = root.putArray("locks");
        locks.forEach(lockArray::add);
        ObjectNode states = root.putObject("settingsStates");
        settingsStates.forEach(states::put);
        ObjectNode values = root.putObject("settingsValues");
        settingsValues.forEach(values::put);
        if (session != null) {
            ObjectNode sessionNode = root.putObject("session");
            sessionNode.put("id", session.id());
            sessionNode.put("pollSeconds", session.pollSeconds());
            sessionNode.put("endsAt", session.endsAt());
        }
        if (updateInProgress != null) {
            ObjectNode updateNode = root.putObject("updateInProgress");
            updateNode.put("packageId", updateInProgress.packageId());
            updateNode.put("targetVersion", updateInProgress.targetVersion());
            updateNode.put("startedAt", updateInProgress.startedAt());
        }
        return root;
    }

    private ObjectNode acksJson() {
        ObjectNode root = FleetJson.mapper().createObjectNode();
        ArrayNode array = root.putArray("acks");
        for (AckEntry entry : acks) {
            ObjectNode node = array.addObject();
            node.put("commandId", entry.commandId());
            node.put("ok", entry.ok());
            node.set("result", FleetJson.mapper().valueToTree(entry.result() == null ? Map.of() : entry.result()));
            if (entry.error() != null) {
                node.put("error", entry.error());
            } else {
                node.putNull("error");
            }
            node.put("finishedAt", entry.finishedAt());
        }
        return root;
    }

    private void load() {
        ObjectNode state = (ObjectNode) readJson(stateFile);
        if (state != null) {
            clientSeq = state.path("clientSeq").asLong(0);
            defaultsRevision = state.path("defaultsRevision").asLong(-1);
            policyRevision = state.path("policyRevision").asLong(-1);
            defaultsDocumentHash = state.path("defaultsDocumentHash").asText("");
            intervalOverrideSeconds = state.path("intervalOverrideSeconds").asInt(-1);
            defaults = jsonToMap(state.get("defaults"));
            locks = new ArrayList<>();
            JsonNode lockArray = state.get("locks");
            if (lockArray != null) {
                for (JsonNode entry : lockArray) {
                    locks.add(entry.asText());
                }
            }
            settingsStates = toStringMap(state.get("settingsStates"));
            settingsValues = toStringMap(state.get("settingsValues"));
            JsonNode sessionNode = state.get("session");
            if (sessionNode != null && sessionNode.hasNonNull("id")) {
                session = new Session(sessionNode.path("id").asText(),
                        sessionNode.path("pollSeconds").asInt(10),
                        sessionNode.path("endsAt").asLong(0));
            }
            JsonNode updateNode = state.get("updateInProgress");
            if (updateNode != null && updateNode.isObject() && updateNode.hasNonNull("packageId")) {
                updateInProgress = new UpdateInProgress(updateNode.path("packageId").asText(),
                        updateNode.path("targetVersion").asText(""),
                        updateNode.path("startedAt").asLong(0));
            }
        }
        ObjectNode ackRoot = (ObjectNode) readJson(acksFile);
        if (ackRoot != null) {
            JsonNode array = ackRoot.get("acks");
            if (array != null) {
                List<AckEntry> loaded = new ArrayList<>();
                for (JsonNode entry : array) {
                    loaded.add(new AckEntry(entry.path("commandId").asText(),
                            entry.path("ok").asBoolean(false),
                            jsonToValue(entry.get("result")),
                            entry.hasNonNull("error") ? entry.get("error").asText() : null,
                            entry.path("finishedAt").asLong(0)));
                }
                acks = loaded;
            }
        }
    }

    private static JsonNode readJson(Path file) {
        try {
            if (!Files.isRegularFile(file)) {
                return null;
            }
            return FleetJson.mapper().readTree(Files.readString(file, StandardCharsets.UTF_8));
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    private static void persist(Path file, ObjectNode root) {
        try {
            Files.createDirectories(file.getParent());
            Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
            Files.writeString(tmp, FleetJson.mapper().writeValueAsString(root), StandardCharsets.UTF_8);
            try {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException ignored) {
            // State persistence is best-effort: the next check-in rebuilds everything.
        }
    }

    private static Map<String, Object> jsonToMap(JsonNode node) {
        Map<String, Object> out = new LinkedHashMap<>();
        if (node != null && node.isObject()) {
            node.properties().forEach(entry -> out.put(entry.getKey(), jsonToValue(entry.getValue())));
        }
        return out;
    }

    private static Map<String, String> toStringMap(JsonNode node) {
        Map<String, String> out = new LinkedHashMap<>();
        if (node != null && node.isObject()) {
            node.properties().forEach(entry -> out.put(entry.getKey(), entry.getValue().asText()));
        }
        return out;
    }

    private static Object jsonToValue(JsonNode node) {
        if (node == null || node.isNull() || node.isMissingNode()) {
            return null;
        }
        if (node.isObject()) {
            return jsonToMap(node);
        }
        if (node.isArray()) {
            List<Object> out = new ArrayList<>();
            for (JsonNode entry : node) {
                out.add(jsonToValue(entry));
            }
            return out;
        }
        if (node.isNumber()) {
            return node.decimalValue();
        }
        if (node.isBoolean()) {
            return node.booleanValue();
        }
        return node.asText();
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> deepCopy(Map<String, Object> source) {
        Map<String, Object> out = new LinkedHashMap<>();
        for (Map.Entry<String, Object> entry : source.entrySet()) {
            Object value = entry.getValue();
            out.put(entry.getKey(), value instanceof Map<?, ?> nested
                    ? deepCopy((Map<String, Object>) nested) : value);
        }
        return out;
    }
}
