package fan.summer.fengyu.fleet;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import fan.summer.fengyu.log.LoggingLevelService;
import fan.summer.fengyu.plugin.kiosk.PluginKioskService;
import fan.summer.fengyu.plugin.market.PluginPackageService;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.MethodOrderer;
import org.junit.jupiter.api.Order;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.junit.jupiter.api.TestMethodOrder;

import java.io.IOException;
import java.lang.reflect.Constructor;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.Clock;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * REAL end-to-end integration test: the fleet agent's production components
 * ({@link FleetAgent} → {@link FleetClient} → {@link FleetMac} → {@link FleetCommandExecutor})
 * against a LIVE license-server (Go) started separately — no mocks, only the host-side
 * service seams (settings, logging persistence) are faked.
 *
 * <p><b>Opt-in.</b> Skipped unless launched with
 * {@code -Dfengyu.fleet.it.url=http://127.0.0.1:<port>} and
 * {@code -Dfengyu.fleet.it.key=<64 hex mac key>}; the admin steps additionally need
 * {@code -Dfengyu.fleet.it.admin-user} / {@code -Dfengyu.fleet.it.admin-pass} (or the
 * {@code FENGYU_FLEET_IT_ADMIN_USER}/{@code FENGYU_FLEET_IT_ADMIN_PASS} env vars). The
 * server must have been bootstrapped so that admin is past the password gate.
 *
 * <p>Exercised flow (fleet-protocol.md §2/§3): first check-in registers the terminal →
 * admin queues commands (kiosk.* on a non-kiosk terminal is refused 409; diagnostics ack
 * carries a redacted result) → acks ride the next check and the command history shows
 * executed → an admin session activates and the agent fast-polls → session logs are
 * uploaded REDACTED from the runtime's real log files → a platform default is applied →
 * a wrong MAC key is refused 401 with a secret-free WARN → admin session stop ends the
 * fast-poll.
 */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
class FleetAgentLiveServerIT {

    private static final String BASE = stripSlash(System.getProperty("fengyu.fleet.it.url", ""));
    private static final String KEY_HEX = System.getProperty("fengyu.fleet.it.key", "");
    private static final String ADMIN_USER = firstNonBlank(
            System.getProperty("fengyu.fleet.it.admin-user"),
            System.getenv("FENGYU_FLEET_IT_ADMIN_USER"));
    private static final String ADMIN_PASS = firstNonBlank(
            System.getProperty("fengyu.fleet.it.admin-pass"),
            System.getenv("FENGYU_FLEET_IT_ADMIN_PASS"));
    /** A value an env key ending in _SECRET carries: the upload must redact it. */
    private static final String ENV_SECRET = System.getenv("FENGYU_FLEET_IT_SECRET");

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(java.time.Duration.ofSeconds(5)).build();
    private static final SecureRandom RANDOM = new SecureRandom();

    private static final AtomicReference<String> sessionCookie = new AtomicReference<>("");

    private Path runtime;
    private FleetAgent agent;
    private String deviceId;
    private String machineCode;
    private final Map<String, String> settingsWrites = new LinkedHashMap<>();
    private ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent> logCapture;

    @BeforeAll
    void startAgent() throws Exception {
        Assumptions.assumeTrue(!BASE.isBlank() && !KEY_HEX.isBlank()
                        && !ADMIN_USER.isBlank() && !ADMIN_PASS.isBlank(),
                "live fleet server not configured: pass -Dfengyu.fleet.it.url/-Dfengyu.fleet.it.key"
                        + " plus admin credentials (env FENGYU_FLEET_IT_ADMIN_USER/_PASS)");
        Files.createDirectories(Path.of("target/fleet-it").toAbsolutePath());
        runtime = Files.createTempDirectory(Path.of("target/fleet-it"), "runtime-");
        Path logDir = runtime.resolve("logs");
        Files.createDirectories(logDir);
        // The session-log upload must show redacted lines from this REAL file.
        String secret = ENV_SECRET == null || ENV_SECRET.isBlank() ? "it-secret-value" : ENV_SECRET;
        Files.writeString(logDir.resolve("fengyu.log"),
                "2026-12-18 10:00:00.001 INFO [main] fan.summer.it.ItApp - fleet IT starting\n"
                + "2026-12-18 10:00:00.002 WARN [main] fan.summer.it.ItApp - login token=" + secret + " must be redacted\n"
                + "2026-12-18 10:00:00.003 ERROR [main] fan.summer.it.ItApp - something failed\n",
                StandardCharsets.UTF_8);

        byte[] hex = new byte[16];
        RANDOM.nextBytes(hex);
        deviceId = "it-device-" + HexFormat.of().formatHex(hex);
        byte[] machine = new byte[32];
        RANDOM.nextBytes(machine);
        machineCode = HexFormat.of().formatHex(machine); // 64 hex, same shape as production

        PluginPackageService packages = new PluginPackageService(runtime.resolve("plugins").toString());
        LoggingLevelService logging = reflectiveLoggingService();
        // The production identity source: baked license constants carry endpoint, key,
        // deviceId (license.client-id) and machineCode. Using `Baked` lets this IT pick a
        // fresh device id + fake machine code — the operator-override constructor would
        // derive both from the real host, which is not hermetic.
        FleetBakedIdentity baked = new FleetBakedIdentity(
                BASE, HexFormat.of().parseHex(KEY_HEX), deviceId, machineCode);
        agent = new FleetAgent(packages, null, null, new PluginKioskService(packages), logging,
                null, null, null, null, "", "", "", 3600, 10, null,
                baked, Clock.systemUTC(), runtime);
        // Settings seam is a fake host service: record every write (asserted below).
        agent.replaceDefaultsForTest(new FleetDefaults(new FleetDefaults.PlatformSettings() {
            @Override
            public String read(String settingsKey, String defaultValue) {
                return settingsWrites.getOrDefault(settingsKey, defaultValue == null ? "" : defaultValue);
            }

            @Override
            public void write(String settingsKey, String value) {
                settingsWrites.put(settingsKey, value);
            }
        }, runtime.resolve("plugin-data")));

        attachLogCapture();
        // Production startup path: attaches the error recorder + starts the scheduler,
        // which fires the first check-in immediately on the fleet thread.
        agent.onApplicationEvent(null);
    }

    @AfterAll
    void stopAgent() {
        if (agent != null) {
            agent.shutdown();
        }
        detachLogCapture();
    }

    // ── 1. first check-in registers the terminal ────────────────────────────────

    @Test
    @Order(1)
    void firstCheckInRegistersTheTerminalAndReturnsTheInterval() throws Exception {
        Map<String, Object> terminal = awaitTerminal(30_000, "first check-in must register the terminal");
        assertEquals(machineCode, terminal.get("machineCode"), "machineCode must be reported");
        assertNotNull(terminal.get("status"), "the server must keep the last check-in status");
        assertNotNull(terminal.get("lastSeenAt"));
        long intervalMillis = ((Number) terminal.get("nextExpectedAt")).longValue()
                - ((Number) terminal.get("lastSeenAt")).longValue();
        assertEquals(3_600_000L, intervalMillis, "server default check interval must be 3600s");
    }

    // ── 2. admin queues commands; kiosk.* refused on a non-kiosk terminal ───────

    @Test
    @Order(2)
    void adminCommandsAndKioskGating() throws Exception {
        JsonNode queued = adminPost("/api/admin/terminals/" + deviceId + "/commands",
                Map.of("type", "logging.setLevel", "params", Map.of("level", "DEBUG")));
        assertEquals("queued", queued.path("command").path("state").asText());

        // kiosk.* on a terminal that reported kiosk:null → 409 (§2.3).
        JsonNode refused = adminPost("/api/admin/terminals/" + deviceId + "/commands",
                Map.of("type", "kiosk.reload", "params", Map.of("reason", "manual")));
        assertEquals(409, refused.path("_status").asInt(), "kiosk.reload must be refused 409 on a non-kiosk terminal");
        assertEquals("kiosk-required", refused.path("error").path("code").asText());

        JsonNode diag = adminPost("/api/admin/terminals/" + deviceId + "/commands",
                Map.of("type", "app.collectDiagnostics", "params", Map.of()));
        assertEquals("queued", diag.path("command").path("state").asText());
        diagCommandId = diag.path("command").path("id").asText();
        logLevelCommandId = queued.path("command").path("id").asText();

        // plugin.install without a known package → 400 server-side validation.
        JsonNode badInstall = adminPost("/api/admin/terminals/" + deviceId + "/commands",
                Map.of("type", "plugin.install",
                        "params", Map.of("packageId", "pkg_nope", "sha256",
                                "0000000000000000000000000000000000000000000000000000000000000000")));
        assertEquals(400, badInstall.path("_status").asInt());
    }

    private String diagCommandId;
    private String logLevelCommandId;

    // ── 3. the agent executes and the acks reach the command history ────────────

    @Test
    @Order(3)
    void agentExecutesCommandsAndAcksReachTheHistory() throws Exception {
        assertTrue(agent.checkNow(), "checkNow must wake the active agent");
        assertTrue(agent.checkNow(), "second contact carries the acks");
        awaitCommandState(logLevelCommandId, "executed", 30_000);
        Map<String, Object> diag = awaitCommandState(diagCommandId, "executed", 30_000);
        @SuppressWarnings("unchecked")
        Map<String, Object> ack = (Map<String, Object>) diag.get("ack");
        String result = JSON.writeValueAsString(ack.get("result"));
        assertTrue(result.contains("appVersion"), "diagnostics ack result must carry appVersion");
        assertFalse(result.contains(KEY_HEX), "no secret may appear in the ack result");
        assertFalse(result.contains(ADMIN_PASS), "no password may appear in the ack result");
    }

    // ── 4. maintenance session: activation, fast-poll cadence, redacted logs ────

    @Test
    @Order(4)
    void sessionActivatesFastPollingAndUploadsRedactedLogs() throws Exception {
        JsonNode started = adminPost("/api/admin/terminals/" + deviceId + "/session", Map.of());
        String sessionId = started.path("session").path("id").asText();
        assertEquals("requested", started.path("session").path("state").asText());

        assertTrue(agent.checkNow(), "the terminal learns the session at its next check");
        // The tick runs asynchronously (checkNow only wakes the scheduler): wait until
        // the server has seen the check and activated the session.
        Map<String, Object> detail = awaitCondition(15_000, () -> {
            Map<String, Object> cur = adminGet("/api/admin/terminals/" + deviceId);
            if (!sessionId.equals(cur.get("sessionId"))) {
                return null;
            }
            @SuppressWarnings("unchecked")
            Map<String, Object> sessionView = (Map<String, Object>) cur.get("session");
            return sessionView != null && "active".equals(sessionView.get("state")) ? cur : null;
        }, "check-in must activate the requested session");
        assertNotNull(agent.stateStore().session(), "the agent must track the session locally");

        // Fast-poll cadence: the scheduler polls every session pollSeconds (10 s, no
        // jitter). Sample lastSeenAt for ~25 s and assert >= 2 advances with gaps <= 12s.
        List<Long> seenAt = new ArrayList<>();
        long deadline = System.currentTimeMillis() + 26_000;
        long last = -1;
        while (System.currentTimeMillis() < deadline) {
            long cur = ((Number) adminGet("/api/admin/terminals/" + deviceId).get("lastSeenAt")).longValue();
            if (cur != last) {
                seenAt.add(System.currentTimeMillis());
                last = cur;
            }
            Thread.sleep(1_000);
        }
        assertTrue(seenAt.size() >= 3, "expected >= 3 contacts during the session, got " + seenAt.size());
        for (int i = 1; i < seenAt.size(); i++) {
            long gap = seenAt.get(i) - seenAt.get(i - 1);
            assertTrue(gap <= 12_500, "session poll gap must be <= ~12s, saw " + gap + "ms");
        }

        // Log upload: the agent tails the runtime's REAL log file each tick.
        Map<String, Object> logs = adminGet("/api/admin/terminals/" + deviceId + "/logs?limit=500");
        assertEquals(sessionId, logs.get("sessionId"));
        assertTrue(((Number) logs.get("collected")).intValue() >= 3,
                "uploaded line count must cover the pre-written lines");
        String all = JSON.writeValueAsString(logs.get("items"));
        assertTrue(all.contains("fleet IT starting"), "uploaded logs must contain the app log content");
        // Redaction needs the secret to have been carried in an env var when this JVM
        // started (the redactor mirrors *_SECRET env values); skip otherwise.
        if (ENV_SECRET != null && !ENV_SECRET.isBlank()) {
            assertFalse(all.contains(ENV_SECRET), "secret values must be redacted before upload");
            assertTrue(all.contains("<redacted>"), "the redaction marker must be visible");
        }
        assertTrue(all.contains("fan.summer.it.ItApp"), "logger names must survive the upload");

        // Wrong MAC key: the server refuses with a bare 401 and the agent only WARNs
        // (without echoing the key or headers).
        if (logCapture != null) {
            logCapture.list.clear();
        }
        byte[] wrong = new byte[32];
        RANDOM.nextBytes(wrong);
        String wrongHex = HexFormat.of().formatHex(wrong);
        FleetAgent intruder = new FleetAgent(null, null, null, null, null, null, null, null, null,
                BASE, wrongHex, "", 3600, 10, null,
                // A blank baked identity would leave the deviceId empty and the agent
                // inert — the intruder needs a REAL device id with only the KEY wrong.
                new FleetBakedIdentity("", new byte[0], deviceId + "-intruder", machineCode),
                Clock.systemUTC(),
                Files.createTempDirectory(Path.of("target/fleet-it"), "intruder-"));
        intruder.replaceDefaultsForTest(new FleetDefaults(new FleetDefaults.PlatformSettings() {
            @Override
            public String read(String settingsKey, String defaultValue) {
                return "";
            }

            @Override
            public void write(String settingsKey, String value) {
                // no-op
            }
        }, runtime.resolve("intruder-plugin-data")));
        intruder.tick(); // must not throw
        assertTrue(captureEvents().stream().noneMatch(e ->
                        e.getFormattedMessage().contains(wrongHex)),
                "no log line may carry the MAC key");
        assertTrue(captureEvents().stream().anyMatch(e ->
                        e.getLevel().toString().equals("WARN")
                                && e.getFormattedMessage().contains("Fleet check-in failed")),
                "a wrong-key contact must log a WARN");
        intruder.shutdown();
    }

    // ── 5. defaults/locks: PUT then apply through the fake settings service ─────

    @Test
    @Order(5)
    void defaultsApplyAndStatesAreReported() throws Exception {
        adminPut("/api/admin/settings/defaults", Map.of(
                "platform", Map.of("logLevel", "DEBUG"),
                "plugins", Map.of(),
                "locks", List.of("platform.logLevel")));
        assertTrue(agent.checkNow(), "the agent must pull the new defaults document");
        assertEquals("DEBUG", settingsWrites.get("logging.level"),
                "the locked platform default must be applied through the settings service");
        long revisionBefore = agent.stateStore().defaultsRevision();

        assertTrue(agent.checkNow(), "the next check reports status.settings");
        Map<String, Object> detail = adminGet("/api/admin/terminals/" + deviceId);
        @SuppressWarnings("unchecked")
        Map<String, Object> states = (Map<String, Object>) detail.get("settingsStates");
        assertEquals("locked", states.get("logLevel"), "the locked key must be reported as locked");
        assertTrue(revisionBefore >= 1, "defaults revision must be tracked");
    }

    // ── 6. admin stops the session → fast-poll ends, slow interval resumes ──────

    @Test
    @Order(6)
    void sessionStopReturnsTheAgentToTheSlowInterval() throws Exception {
        adminDelete("/api/admin/terminals/" + deviceId + "/session");
        assertTrue(agent.checkNow(), "the agent must learn the session end");
        // The tick is async: wait for the null-session response to clear the local one.
        awaitCondition(15_000, () -> agent.stateStore().session() == null ? Map.of() : null,
                "the local session must clear after the admin stop");

        // With no session the next scheduled contact is a full interval away; over the
        // next ~13 s lastSeenAt must stay frozen (previously it moved every 10 s).
        long frozen = ((Number) adminGet("/api/admin/terminals/" + deviceId).get("lastSeenAt")).longValue();
        long deadline = System.currentTimeMillis() + 13_000;
        while (System.currentTimeMillis() < deadline) {
            Thread.sleep(1_000);
            long cur = ((Number) adminGet("/api/admin/terminals/" + deviceId).get("lastSeenAt")).longValue();
            assertEquals(frozen, cur, "no further contacts may happen after the session ends");
        }
    }

    // ── admin HTTP helpers (cookie + Origin, like the console browser) ──────────

    private Map<String, Object> adminGet(String path) throws Exception {
        return sendAdmin("GET", path, null);
    }

    private JsonNode adminPost(String path, Map<String, Object> body) throws Exception {
        return JSON.readTree(JSON.writeValueAsString(sendAdmin("POST", path, body)));
    }

    private void adminPut(String path, Map<String, Object> body) throws Exception {
        sendAdmin("PUT", path, body);
    }

    private void adminDelete(String path) throws Exception {
        sendAdmin("DELETE", path, null);
    }

    private Map<String, Object> sendAdmin(String method, String path, Map<String, Object> body)
            throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(BASE + path))
                .timeout(java.time.Duration.ofSeconds(10))
                .header("Origin", BASE)
                .header("Content-Type", "application/json");
        if (!sessionCookie.get().isBlank()) {
            builder.header("Cookie", "fleet_session=" + sessionCookie.get());
        }
        builder.method(method, body == null
                ? HttpRequest.BodyPublishers.noBody()
                : HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body), StandardCharsets.UTF_8));
        HttpResponse<byte[]> response = HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofByteArray());
        if (response.statusCode() == 401 && sessionCookie.get().isBlank()) {
            login();
            return sendAdmin(method, path, body);
        }
        String payload = new String(response.body(), StandardCharsets.UTF_8);
        if (payload.isBlank()) {
            return Map.of("_status", response.statusCode());
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> out = JSON.readValue(payload, Map.class);
        out.put("_status", response.statusCode());
        return out;
    }

    private void login() throws Exception {
        HttpRequest request = HttpRequest.newBuilder(URI.create(BASE + "/api/admin/login"))
                .timeout(java.time.Duration.ofSeconds(10))
                .header("Origin", BASE)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(
                        Map.of("username", ADMIN_USER, "password", ADMIN_PASS)), StandardCharsets.UTF_8))
                .build();
        HttpResponse<byte[]> response = HTTP.send(request, HttpResponse.BodyHandlers.ofByteArray());
        assertEquals(200, response.statusCode(), "admin login must succeed");
        for (Map.Entry<String, List<String>> header : response.headers().map().entrySet()) {
            if (header.getKey().equalsIgnoreCase("set-cookie")) {
                for (String value : header.getValue()) {
                    if (value.startsWith("fleet_session=")) {
                        sessionCookie.set(value.substring("fleet_session=".length()).split(";", 2)[0]);
                    }
                }
            }
        }
        assertFalse(sessionCookie.get().isBlank(), "login must set the fleet_session cookie");
    }

    private Map<String, Object> awaitTerminal(long timeoutMillis, String message) throws Exception {
        long deadline = System.currentTimeMillis() + timeoutMillis;
        Exception last = null;
        while (System.currentTimeMillis() < deadline) {
            try {
                Map<String, Object> detail = adminGet("/api/admin/terminals/" + deviceId);
                if (((Number) detail.get("_status")).intValue() == 200) {
                    return detail;
                }
            } catch (IOException | InterruptedException e) {
                last = e;
            }
            Thread.sleep(500);
        }
        throw new AssertionError(message + " (timed out)", last);
    }

    /** Polls until {@code probe} returns non-null (or times out). */
    private <T> T awaitCondition(long timeoutMillis, ThrowingSupplier<T> probe, String message)
            throws Exception {
        long deadline = System.currentTimeMillis() + timeoutMillis;
        Exception last = null;
        while (System.currentTimeMillis() < deadline) {
            try {
                T value = probe.get();
                if (value != null) {
                    return value;
                }
            } catch (IOException | InterruptedException e) {
                last = e;
            }
            Thread.sleep(500);
        }
        throw new AssertionError(message + " (timed out)", last);
    }

    @FunctionalInterface
    interface ThrowingSupplier<T> {
        T get() throws Exception;
    }

    private Map<String, Object> awaitCommandState(String commandId, String state, long timeoutMillis)
            throws Exception {
        long deadline = System.currentTimeMillis() + timeoutMillis;
        while (System.currentTimeMillis() < deadline) {
            JsonNode history = JSON.readTree(JSON.writeValueAsString(
                    adminGet("/api/admin/terminals/" + deviceId + "/commands")));
            for (JsonNode item : history.path("items")) {
                if (commandId.equals(item.path("id").asText())) {
                    if (state.equals(item.path("state").asText())) {
                        return JSON.readValue(item.toString(), Map.class);
                    }
                    assertFalse("expired".equals(item.path("state").asText()),
                            "command " + commandId + " expired before being acked");
                }
            }
            assertTrue(agent.checkNow(), "waking the agent must keep working");
            Thread.sleep(1_000);
        }
        throw new AssertionError("command " + commandId + " never reached state " + state);
    }

    // ── log capture (secret hygiene assertions) ─────────────────────────────────

    private void attachLogCapture() {
        if (LoggerFactory() instanceof ch.qos.logback.classic.LoggerContext context) {
            logCapture = new ch.qos.logback.core.read.ListAppender<>();
            logCapture.start();
            context.getLogger(FleetAgent.class).addAppender(logCapture);
        }
    }

    private void detachLogCapture() {
        if (logCapture != null && LoggerFactory() instanceof ch.qos.logback.classic.LoggerContext context) {
            context.getLogger(FleetAgent.class).detachAppender(logCapture);
            logCapture.stop();
        }
    }

    private List<ch.qos.logback.classic.spi.ILoggingEvent> captureEvents() {
        return logCapture == null ? List.of() : List.copyOf(logCapture.list);
    }

    private static org.slf4j.ILoggerFactory LoggerFactory() {
        return org.slf4j.LoggerFactory.getILoggerFactory();
    }

    /**
     * A real {@link LoggingLevelService} whose persistence seam is a recording fake
     * (the production wiring persists via {@code AiConfigServiceHeadless}, which needs
     * a Spring context). The {@code Settings} interface is package-private, so the
     * constructor is reached reflectively with a dynamic proxy.
     */
    private static LoggingLevelService reflectiveLoggingService() throws Exception {
        Class<?> settings = Class.forName("fan.summer.fengyu.log.LoggingLevelService$Settings");
        Object seam = Proxy.newProxyInstance(settings.getClassLoader(), new Class<?>[] {settings},
                (proxy, method, args) -> {
                    if (method.getName().equals("read")) {
                        return "INFO";
                    }
                    return null; // write(): the IT does not assert logging persistence
                });
        Constructor<?> ctor = LoggingLevelService.class.getDeclaredConstructor(settings);
        ctor.setAccessible(true);
        return (LoggingLevelService) ctor.newInstance(seam);
    }

    private static String stripSlash(String value) {
        return value.endsWith("/") && value.length() > 1 ? value.substring(0, value.length() - 1) : value;
    }

    private static String firstNonBlank(String a, String b) {
        return a != null && !a.isBlank() ? a : b;
    }
}
