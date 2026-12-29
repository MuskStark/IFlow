package fan.summer.fengyu.fleet;

import fan.summer.fengyu.ai.service.AiConfigServiceHeadless;
import fan.summer.fengyu.log.LoggingLevelService;
import fan.summer.fengyu.plugin.kiosk.PluginKioskService;
import fan.summer.fengyu.plugin.market.OfficialPluginSeeder;
import fan.summer.fengyu.plugin.market.PluginLifecycleOrchestrator;
import fan.summer.fengyu.plugin.market.PluginPackageService;
import fan.summer.fengyu.plugin.market.PluginTrustStore;
import fan.summer.fengyu.plugin.runtime.PluginProcessManager;
import fan.summer.fengyu.runtime.RuntimePaths;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.ApplicationListener;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

import java.lang.management.ManagementFactory;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The fleet agent: iFlow's terminal half of the cloud control center
 * ({@code license-server/docs/fleet-protocol.md}). Contact model — NO heartbeat. A single
 * scheduler triggers a check-in only when due (interval ± 10 % jitter; fast-poll during a
 * maintenance session; immediately at backend start; immediately on a local
 * {@code POST /api/fleet/check-now}), the terminal learns everything else (commands,
 * defaults, sessions) from the check-in/log responses.
 *
 * <p><b>Inert mode.</b> Without an endpoint AND key (no baked license constants, no
 * operator {@code fengyu.fleet.endpoint} + {@code FENGYU_FLEET_KEY}) the agent is fully
 * inert: no threads, no network, one INFO line at startup.
 *
 * <p>Startup order: the scheduler starts on {@link ApplicationReadyEvent} (never during
 * context refresh — the health probe and the plugin registry must exist first), and the
 * first check fires immediately on the fleet thread.
 */
@Component
public class FleetAgent implements ApplicationListener<ApplicationReadyEvent> {

    private static final Logger log = LoggerFactory.getLogger(FleetAgent.class);

    private final FleetConfig config;
    private final Clock clock;
    private final Path runtimeRoot;
    private final PluginPackageService packages;
    private final PluginProcessManager processes;
    private final PluginLifecycleOrchestrator lifecycle;
    private final PluginKioskService kiosk;
    private final LoggingLevelService logging;
    private final ObjectProvider<FleetShellBridge> shellProvider;
    private final PluginTrustStore trustStore;
    private final Environment environment;
    private final ObjectProvider<OfficialPluginSeeder> seederProvider;
    private final String operatorEndpoint;
    private final String operatorKeyHex;

    private volatile FleetStateStore state;
    private volatile FleetDefaults defaults;
    private volatile FleetErrorRecorder errors;
    private volatile FleetScheduler scheduler;
    private volatile FleetClient client;
    private volatile FleetRedactor redactor;

    /**
     * Production constructor — Spring instantiates this bean in APP mode only. The baked
     * license constants arrive through the PLAIN {@link FleetBakedIdentityProvider}
     * bridge ({@code fan.summer.fengyu.license.FleetAccessBridge}, registered from the
     * vault by {@code Bootstrap} on sealed builds): this class must never NAME a license
     * class, because on sealed builds those live only inside the encrypted vault blob and
     * a plain reference — even just a constructor parameter type — fails to link with
     * {@code NoClassDefFoundError} during bean creation. The injected {@link Environment}
     * supplies {@code local.server.port} for the status collector's loopback health probe.
     */
    @Autowired
    public FleetAgent(PluginPackageService packages,
                      PluginProcessManager processes,
                      PluginLifecycleOrchestrator lifecycle,
                      PluginKioskService kiosk,
                      LoggingLevelService logging,
                      ObjectProvider<FleetShellBridge> shellProvider,
                      PluginTrustStore trustStore,
                      Environment environment,
                      ObjectProvider<FleetBakedIdentityProvider> bakedIdentityProvider,
                      ObjectProvider<OfficialPluginSeeder> seederProvider,
                      @Value("${fengyu.fleet.endpoint:}") String endpoint,
                      @Value("${fengyu.fleet.key:}") String key,
                      @Value("${fengyu.fleet.tls-pin-sha256:}") String tlsPin,
                      @Value("${fengyu.fleet.check-interval-seconds:3600}") int checkIntervalSeconds,
                      @Value("${fengyu.fleet.session-poll-seconds:10}") int sessionPollSeconds,
                      @Value("${fengyu.fleet.name:}") String name) {
        this(packages, processes, lifecycle, kiosk, logging, shellProvider, trustStore,
                environment, seederProvider, endpoint, key, tlsPin, checkIntervalSeconds,
                sessionPollSeconds, name, effectiveIdentity(bakedIdentityProvider, RuntimePaths.root()),
                Clock.systemUTC(), RuntimePaths.root());
    }

    /**
     * Full injection constructor (tests and unusual deployments). {@code baked} carries
     * the effective identity — baked values with local fallbacks already applied by the
     * production path; {@code null} means no identity at all (agent inert unless operator
     * env supplies endpoint + key). {@code environment} may be {@code null} — the status
     * collector then reports backend health as {@code unknown} (no port to probe).
     */
    public FleetAgent(PluginPackageService packages,
                      PluginProcessManager processes,
                      PluginLifecycleOrchestrator lifecycle,
                      PluginKioskService kiosk,
                      LoggingLevelService logging,
                      ObjectProvider<FleetShellBridge> shellProvider,
                      PluginTrustStore trustStore,
                      Environment environment,
                      ObjectProvider<OfficialPluginSeeder> seederProvider,
                      String operatorEndpoint, String operatorKeyHex, String tlsPin,
                      int checkIntervalSeconds, int sessionPollSeconds, String name,
                      FleetBakedIdentity baked,
                      Clock clock, Path runtimeRoot) {
        this.packages = packages;
        this.processes = processes;
        this.lifecycle = lifecycle;
        this.kiosk = kiosk;
        this.logging = logging;
        this.shellProvider = shellProvider;
        this.trustStore = trustStore;
        this.environment = environment;
        this.seederProvider = seederProvider;
        this.operatorEndpoint = operatorEndpoint;
        this.operatorKeyHex = operatorKeyHex;
        this.runtimeRoot = runtimeRoot.toAbsolutePath().normalize();
        this.config = FleetConfig.of(
                baked == null ? "" : baked.endpointBaseUrl(),
                baked == null ? new byte[0] : baked.macKey(),
                baked == null ? "" : baked.deviceId(),
                baked == null ? "" : baked.machineCode(),
                operatorEndpoint, operatorKeyHex, tlsPin,
                checkIntervalSeconds, sessionPollSeconds, name);
        this.clock = clock;
        if (!config.enabled()) {
            log.info("Fleet agent inert: no cloud endpoint/key configured "
                    + "(fengyu.fleet.endpoint / baked license constants)");
            return;
        }
        log.info("Fleet agent active against the configured cloud control center "
                + "(check interval {}s, TLS pin {})", config.checkIntervalSeconds(),
                config.tlsPinSha256().isEmpty() ? "none" : "set");
        if (!config.endpointBase().regionMatches(true, 0, "https", 0, 5)
                && config.tlsPinSha256().isEmpty()) {
            log.warn("Cloud control channel is not encrypted: the fleet endpoint uses "
                    + "plain HTTP without a certificate pin");
        }
        this.state = new FleetStateStore(runtimeRoot);
        sweepStaleDownloads();
        this.redactor = FleetRedactor.fromEnvironment(System.getenv());
        this.errors = new FleetErrorRecorder(redactor);
        this.defaults = new FleetDefaults(platformSettings(), platformPluginDataRoot());
        // A lambda, NOT `clock.instant()::toEpochMilli`: a method reference on a VALUE
        // evaluates its receiver once — at construction — and the client would then stamp
        // EVERY request with the JVM-start timestamp. The server rejects any request whose
        // ts is more than 300 s from server time, so the terminal would go permanently
        // deaf five minutes after boot (check-ins 401, no commands, no log upload).
        this.client = new FleetClient(config, () -> clock.instant().toEpochMilli());
        this.scheduler = new FleetScheduler(this::tick,
                this::currentIntervalSeconds, this::currentSessionPollSeconds);
    }

    /** Whether the agent has a usable endpoint/key (false = inert). */
    public boolean isActive() {
        return config.enabled();
    }

    /**
     * Resolves the effective identity through the plain bridge: baked values win, blank
     * baked identity fields fall back to the local device id / machine code (one identity
     * across the license and fleet protocols either way). A missing bridge (no license
     * beans in this context at all) yields the empty identity — the agent stays inert
     * unless operator env supplies endpoint + key.
     */
    private static FleetBakedIdentity effectiveIdentity(
            ObjectProvider<FleetBakedIdentityProvider> provider, Path runtimeRoot) {
        FleetBakedIdentityProvider source = provider == null ? null : provider.getIfAvailable();
        if (source == null) {
            return FleetBakedIdentity.empty();
        }
        FleetBakedIdentity baked = source.baked();
        if (baked == null) {
            return source.fallbackIdentity(runtimeRoot);
        }
        FleetBakedIdentity fallback = source.fallbackIdentity(runtimeRoot);
        return new FleetBakedIdentity(
                baked.endpointBaseUrl(),
                baked.macKey(),
                baked.deviceId().isBlank() ? fallback.deviceId() : baked.deviceId(),
                baked.machineCode().isBlank() ? fallback.machineCode() : baked.machineCode());
    }

    /** The wire deviceId (package-private: tests assert payloads against it). */
    String deviceId() {
        return config.deviceId();
    }

    /** The machine code (package-private: tests assert payloads against it). */
    String machineCode() {
        return config.machineCode();
    }

    // ── test seams (same-package unit tests) ────────────────────────────────────

    FleetStateStore stateStore() {
        return state;
    }

    /** Swaps the defaults engine after construction (tests inject a fake settings seam). */
    void replaceDefaultsForTest(FleetDefaults replacement) {
        this.defaults = replacement;
    }

    /** Wakes the agent for an immediate check; no-op when inert. Called by the controller. */
    public boolean checkNow() {
        FleetScheduler current = scheduler;
        if (current == null || !config.enabled()) {
            return false;
        }
        current.wakeNow();
        return true;
    }

    // ── lifecycle ───────────────────────────────────────────────────────────────

    @Override
    public void onApplicationEvent(ApplicationReadyEvent event) {
        FleetScheduler current = scheduler;
        if (current == null) {
            return; // inert: no threads, no appender, nothing
        }
        errors.attach();
        current.start();
    }

    @jakarta.annotation.PreDestroy
    public void shutdown() {
        FleetScheduler current = scheduler;
        if (current != null) {
            current.stop();
        }
        if (errors != null) {
            errors.detach();
        }
    }

    /**
     * Deletes leftover files under {@code <runtimeRoot>/fleet/downloads/} at startup. An
     * armed-but-quit shell owns its archive only until it relaunches; every other leftover
     * (a refused apply the shell never consumed, a crashed download) is dead weight —
     * §5.4 archives are ~hundreds of MB and nothing else cleans this directory.
     */
    private void sweepStaleDownloads() {
        Path downloads = runtimeRoot.resolve("fleet").resolve("downloads");
        try (var files = java.nio.file.Files.list(downloads)) {
            files.forEach(file -> {
                try {
                    java.nio.file.Files.deleteIfExists(file);
                    log.info("Fleet downloads cleanup: removed stale {}", file.getFileName());
                } catch (java.io.IOException e) {
                    log.info("Fleet downloads cleanup: could not remove {} ({})",
                            file.getFileName(), e.getClass().getSimpleName());
                }
            });
        } catch (java.io.IOException ignored) {
            // No downloads directory (nothing was ever downloaded) — nothing to sweep.
        }
    }

    // ── the contact tick ────────────────────────────────────────────────────────

    /** Set after the first tick has waited for the official-plugin seeder (once ever). */
    private volatile boolean seedingWaitDone;

    void tick() {
        if (state == null) {
            return; // inert agent: no state store, no contacts
        }
        try {
            awaitInitialSeeding();
            FleetStateStore.UpdateInProgress update = state.updateInProgress();
            if (update != null) {
                // §5.4: the shell armed an app update — pause ALL fleet traffic until the
                // app restarts. The flag is cleared when the new process builds its
                // FleetStateStore, so a crash-loop can never re-apply mid-restart.
                log.info("Fleet checks paused: app update to {} is armed and awaiting the "
                        + "restart", update.targetVersion());
                return;
            }
            checkIn();
            uploadSessionLogs();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (java.io.IOException e) {
            log.warn("Fleet contact failed ({}); the next scheduled contact retries",
                    e.getClass().getSimpleName());
        } finally {
            state.trimAcks(200);
        }
    }

    /**
     * The FIRST check-in must not race the official-plugin seeder: on a fresh install the
     * seeder installs bundled plugins on a background thread, and a check-in that fires
     * before it finishes would report an empty plugins[] that sticks on the console until
     * the next scheduled contact. Waits (bounded — the fleet thread may block, the app
     * must not) for {@link OfficialPluginSeeder#seedingDone()} once per process.
     */
    private void awaitInitialSeeding() {
        awaitInitialSeeding(java.util.concurrent.TimeUnit.SECONDS.toNanos(30));
    }

    void awaitInitialSeeding(long budgetNanos) {
        if (seedingWaitDone) {
            return;
        }
        seedingWaitDone = true;
        OfficialPluginSeeder seeder = seederProvider == null ? null : seederProvider.getIfAvailable();
        if (seeder == null || seeder.seedingDone()) {
            return;
        }
        long deadline = System.nanoTime() + budgetNanos;
        while (!seeder.seedingDone() && System.nanoTime() < deadline) {
            try {
                Thread.sleep(50);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
        log.info("Fleet first check-in waited for the official-plugin seeder (done={})",
                seeder.seedingDone());
    }

    /** One check-in round trip: build, send, apply the response document. */
    void checkIn() throws InterruptedException {
        try {
            defaults.detectLocalDrift();
            // Snapshot exactly the acks we are about to send: commands arriving in THIS
            // response queue NEW acks that must ride the next request, not this one.
            List<FleetStateStore.AckEntry> sent = state.pendingAcks();
            Map<String, Object> payload = buildCheckInPayload(sent);
            var response = client.post("/v1/checkin", () -> toJson(payload));
            applyResponse(response);
            state.clearAcks(sent);
        } catch (java.io.IOException e) {
            log.warn("Fleet check-in failed ({}); the next scheduled contact retries",
                    e.getClass().getSimpleName());
            // keep acks queued — they ride the next successful request
        }
    }

    Map<String, Object> buildCheckInPayload(java.util.List<FleetStateStore.AckEntry> sent) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("protocol", 1);
        payload.put("deviceId", config.deviceId());
        payload.put("machineCode", config.machineCode());
        payload.put("terminal", collector().terminal(config));
        payload.put("status", collector().collect(
                defaults.statesSnapshot(), defaults.valuesSnapshot()));
        payload.put("acks", acksPayload(sent));
        Map<String, Object> applied = new LinkedHashMap<>();
        applied.put("defaultsRevision", state.defaultsRevision());
        applied.put("policyRevision", state.policyRevision());
        payload.put("applied", applied);
        payload.put("clientSeq", state.nextSeq());
        return payload;
    }

    private List<Map<String, Object>> acksPayload(List<FleetStateStore.AckEntry> entries) {
        List<Map<String, Object>> acks = new java.util.ArrayList<>();
        for (FleetStateStore.AckEntry entry : entries) {
            Map<String, Object> ack = new LinkedHashMap<>();
            ack.put("commandId", entry.commandId());
            ack.put("ok", entry.ok());
            ack.put("result", entry.result() == null ? Map.of() : entry.result());
            ack.put("error", entry.error());
            ack.put("finishedAt", entry.finishedAt());
            acks.add(ack);
        }
        return acks;
    }

    /** Applies a check-in/log response: interval, revisions + defaults, session, commands. */
    void applyResponse(com.fasterxml.jackson.databind.JsonNode response) {
        int serverInterval = response.path("checkIntervalSeconds").asInt(-1);
        if (serverInterval > 0) {
            state.setServerInterval(FleetConfig.clampInterval(serverInterval));
        }
        long defaultsRevision = response.path("defaultsRevision").asLong(-1);
        long policyRevision = response.path("policyRevision").asLong(-1);
        com.fasterxml.jackson.databind.JsonNode defaultsNode = response.get("defaults");
        if (defaultsRevision >= 0 && defaultsNode != null && defaultsNode.isObject()) {
            Map<String, Object> defaultsMap = toMap(defaultsNode);
            List<String> locks = toStringList(defaultsNode.get("locks"));
            // The revision alone is not proof of sameness: after a server state reset the
            // counter restarts at 1 while a long-lived terminal still carries a HIGHER
            // revision, and every new cloud default would be silently ignored until the
            // counter crawled back (E2E-verified). Apply when the revision differs OR the
            // document content differs from what was last applied.
            String documentHash = FleetStateStore.documentHash(defaultsMap, locks);
            if (defaultsRevision != state.defaultsRevision()
                    || !documentHash.equals(state.defaultsDocumentHash())) {
                Map<String, String> states = defaults.apply(defaultsMap, locks, defaultsRevision);
                state.applyServerDocument(defaultsRevision, policyRevision, defaultsMap, locks);
                state.recordSettings(states, defaults.valuesSnapshot());
            } else if (policyRevision >= 0 && policyRevision != state.policyRevision()) {
                state.applyServerDocument(-1, policyRevision, null, null);
            }
        } else if (policyRevision >= 0 && policyRevision != state.policyRevision()) {
            state.applyServerDocument(-1, policyRevision, null, null);
        }
        applySession(response.get("session"));
        executeCommands(response.get("commands"));
    }

    private void applySession(com.fasterxml.jackson.databind.JsonNode sessionNode) {
        Instant now = clock.instant();
        if (sessionNode == null || sessionNode.isNull() || !sessionNode.isObject()
                || !sessionNode.hasNonNull("id")) {
            // The server echoes the session block on EVERY response (§2.2): null means
            // no open session — the admin stopped it or it ended server-side. Clear the
            // local session so the fast-poll returns to the slow interval immediately.
            state.setSession(null);
            return;
        }
        String id = sessionNode.path("id").asText();
        int pollSeconds = sessionNode.path("pollSeconds").asInt(10);
        long endsAt = sessionNode.path("endsAt").asLong(now.toEpochMilli() + 1);
        if (endsAt <= now.toEpochMilli() || id.isBlank()) {
            state.setSession(null); // the server answered with a stale/expired session
            return;
        }
        FleetStateStore.Session current = state.session();
        if (current != null && !current.active(now.toEpochMilli())) {
            current = null;
        }
        if (current == null || !current.id().equals(id) || current.endsAt() != endsAt
                || current.pollSeconds() != pollSeconds) {
            state.setSession(new FleetStateStore.Session(id, pollSeconds, endsAt));
        }
    }

    private void executeCommands(com.fasterxml.jackson.databind.JsonNode commands) {
        if (commands == null || !commands.isArray() || commands.isEmpty()) {
            return;
        }
        FleetCommandExecutor executor = executor();
        for (com.fasterxml.jackson.databind.JsonNode command : commands) {
            String id = command.path("id").asText("");
            if (id.isEmpty() || state.isAcked(id)) {
                continue; // at-least-once delivery: an acked id never executes twice
            }
            Map<String, Object> params = toMap(command.get("params"));
            // Persist the executed marker BEFORE running: a crash mid-execution leaves the
            // id acked, so a redelivery can never run the command twice.
            state.recordPending(id);
            FleetCommandExecutor.Outcome outcome = executor.execute(
                    command.path("type").asText(""), params);
            state.complete(id, outcome.ok(), outcome.result(), outcome.error(),
                    clock.instant().toEpochMilli());
        }
    }

    // ── session log upload (§2.5) ───────────────────────────────────────────────

    /** Per-source read cursors for the ACTIVE session (byte offsets), cleared with it. */
    private final Map<String, java.util.concurrent.atomic.AtomicReference<String>> logCursors =
            new java.util.concurrent.ConcurrentHashMap<>();

    void uploadSessionLogs() throws InterruptedException, java.io.IOException {
        FleetStateStore.Session session = state.session();
        if (session == null || !session.active(clock.instant().toEpochMilli())) {
            logCursors.clear(); // a session that ended must not carry stale positions
            return;
        }
        int rounds = 0;
        boolean more;
        do {
            more = false;
            for (LogSource source : logSources()) {
                FleetStateStore.Session active = state.session();
                if (active == null || !active.active(clock.instant().toEpochMilli())) {
                    return; // session ended mid-upload
                }
                var chunk = tail().chunk(source.file, source.cursorRef.get());
                if (chunk != null) {
                    source.cursorRef.set(chunk.nextCursor());
                    sendLogChunk(active, source.name, chunk);
                    more = true;
                }
            }
            rounds++;
        } while (more && rounds < 5); // bound the work per tick; the next poll continues
    }

    private void sendLogChunk(FleetStateStore.Session session, String source,
            FleetLogTail.Chunk chunk) throws InterruptedException {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("protocol", 1);
        payload.put("deviceId", config.deviceId());
        payload.put("sessionId", session.id());
        payload.put("clientSeq", state.nextSeq());
        Map<String, Object> chunkMap = new LinkedHashMap<>();
        chunkMap.put("source", source);
        List<Map<String, Object>> lines = new java.util.ArrayList<>();
        for (FleetLogTail.LogLine line : chunk.lines()) {
            Map<String, Object> lineMap = new LinkedHashMap<>();
            lineMap.put("ts", line.ts());
            lineMap.put("level", line.level());
            lineMap.put("logger", line.logger());
            lineMap.put("msg", line.msg());
            lines.add(lineMap);
        }
        chunkMap.put("lines", lines);
        payload.put("chunks", List.of(chunkMap));
        try {
            List<FleetStateStore.AckEntry> sent = state.pendingAcks();
            // Acks ride the log post exactly like a check-in (§2.5: the response is
            // check-in shaped, and commands may arrive in it — the request carries the
            // acks for whatever it executed earlier). Snapshot BEFORE building: command
            // acks created by THIS response must ride the NEXT request.
            payload.put("acks", acksPayload(sent));
            var response = client.post("/v1/logs", () -> toJson(payload));
            applyResponse(response);
            state.clearAcks(sent);
        } catch (java.io.IOException e) {
            log.warn("Fleet log upload failed ({}); the cursor keeps the position",
                    e.getClass().getSimpleName());
        }
    }

    private record LogSource(String name, java.nio.file.Path file,
            java.util.concurrent.atomic.AtomicReference<String> cursorRef) {}

    /** Sources + their session-scoped cursors (stable across upload rounds). */
    private List<LogSource> logSources() {
        List<LogSource> sources = new java.util.ArrayList<>();
        java.nio.file.Path logDir = RuntimePaths.logDirectory(runtimeRoot);
        sources.add(new LogSource("app", logDir.resolve("fengyu.log"),
                logCursors.computeIfAbsent("app", key -> new java.util.concurrent.atomic.AtomicReference<>())));
        for (var manifest : packages.installed()) {
            java.nio.file.Path file = logDir.resolve("plugin-" + manifest.id() + ".log");
            if (java.nio.file.Files.isRegularFile(file)) {
                String name = "plugin:" + manifest.id();
                sources.add(new LogSource(name, file,
                        logCursors.computeIfAbsent(name, key -> new java.util.concurrent.atomic.AtomicReference<>())));
            }
        }
        return sources;
    }

    // ── interval resolution ─────────────────────────────────────────────────────

    /**
     * The active cadence: the server override (clamped 60..86400) wins, then the operator's
     * persisted {@code fleet.check_interval_seconds} setting (the {@code settings.apply}
     * command writes it), then the configured default.
     */
    private int currentIntervalSeconds() {
        int override = state.intervalOverrideSeconds();
        if (override > 0) {
            return override;
        }
        String applied = defaults.valuesSnapshot().get("checkIntervalSeconds");
        if (applied != null && !applied.isBlank()) {
            try {
                return FleetConfig.clampInterval(Integer.parseInt(applied.trim()));
            } catch (NumberFormatException ignored) {
                // fall through to the configured default
            }
        }
        return config.checkIntervalSeconds();
    }

    private int currentSessionPollSeconds() {
        FleetStateStore.Session session = state.session();
        if (session == null || !session.active(clock.instant().toEpochMilli())) {
            return 0;
        }
        return Math.max(1, session.pollSeconds());
    }

    // ── helpers ─────────────────────────────────────────────────────────────────

    private FleetStatusCollector collector() {
        Instant startedAt = Instant.ofEpochMilli(ManagementFactory.getRuntimeMXBean().getStartTime());
        return new FleetStatusCollector(packages, processes, kiosk,
                environment, errors, startedAt, clock.instant());
    }

    private FleetCommandExecutor executor() {
        return new FleetCommandExecutor(packages, lifecycle, kiosk, logging,
                defaults, state, client, redactor, errors, shellBridge(), trustStore,
                runtimeRoot.resolve("fleet").resolve("packages"),
                runtimeRoot.resolve("fleet").resolve("downloads"),
                FleetRuntimeInfo.detect());
    }

    private FleetShellBridge shellBridge() {
        return shellProvider == null ? null : shellProvider.getIfAvailable();
    }

    private FleetLogTail tail() {
        return new FleetLogTail(redactor);
    }

    private String toJson(Map<String, Object> payload) {
        try {
            return FleetJson.mapper().writeValueAsString(payload);
        } catch (java.io.IOException e) {
            throw new IllegalStateException("fleet payload serialization failed", e);
        }
    }

    /** Settings seam: {@code logLevel} rides {@link LoggingLevelService}; the rest persist. */
    private FleetDefaults.PlatformSettings platformSettings() {
        return new FleetDefaults.PlatformSettings() {
            @Override
            public String read(String settingsKey, String defaultValue) {
                if (FleetDefaults.KEY_LOG_LEVEL.equals(settingsKey) && logging != null) {
                    return logging.currentLevel();
                }
                return AiConfigServiceHeadless.getSetting(settingsKey, defaultValue);
            }

            @Override
            public void write(String settingsKey, String value) {
                if (FleetDefaults.KEY_LOG_LEVEL.equals(settingsKey) && logging != null) {
                    // setLevel both persists and applies to the live logback context.
                    logging.setLevel(value);
                    return;
                }
                AiConfigServiceHeadless.setSetting(settingsKey, value);
            }
        };
    }

    private static Path platformPluginDataRoot() {
        return RuntimePaths.pluginDataDirectory(RuntimePaths.root());
    }

    private static Map<String, Object> toMap(com.fasterxml.jackson.databind.JsonNode node) {
        Map<String, Object> out = new LinkedHashMap<>();
        if (node != null && node.isObject()) {
            node.properties().forEach(entry -> out.put(entry.getKey(), valueOf(entry.getValue())));
        }
        return out;
    }

    static Object valueOf(com.fasterxml.jackson.databind.JsonNode node) {
        if (node == null || node.isNull() || node.isMissingNode()) {
            return null;
        }
        if (node.isBoolean()) {
            return node.booleanValue();
        }
        if (node.isNumber()) {
            // isIntegralNumber, NOT canConvertToLong: the latter is a RANGE check — any
            // in-range double (1.1) "can convert", so fractional command params arrived at
            // the shell truncated (kiosk.setZoom factor 1.1 reached the bridge as 1).
            if (node.isIntegralNumber()) {
                return node.longValue();
            }
            return node.decimalValue();
        }
        if (node.isObject()) {
            return toMap(node);
        }
        if (node.isArray()) {
            List<Object> out = new java.util.ArrayList<>();
            for (com.fasterxml.jackson.databind.JsonNode entry : node) {
                out.add(valueOf(entry));
            }
            return out;
        }
        return node.asText();
    }

    private static List<String> toStringList(com.fasterxml.jackson.databind.JsonNode node) {
        List<String> out = new java.util.ArrayList<>();
        if (node != null && node.isArray()) {
            for (com.fasterxml.jackson.databind.JsonNode entry : node) {
                out.add(entry.asText());
            }
        }
        return out;
    }
}
