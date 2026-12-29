package fan.summer.fengyu.fleet;

import com.fasterxml.jackson.databind.JsonNode;
import com.sun.net.httpserver.HttpServer;
import fan.summer.fengyu.plugin.kiosk.PluginKioskService;
import fan.summer.fengyu.plugin.market.OfficialPluginSeeder;
import fan.summer.fengyu.plugin.market.PluginPackageService;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedDeque;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * End-to-end terminal behavior against a fake fleet server on an ephemeral loopback port:
 * the exact check-in payload shape of fleet-protocol.md §2.2, ack idempotency across
 * at-least-once redelivery, session handling, defaults application, and session log
 * uploads. A failing status collector (no plugin process manager) must still yield a
 * complete check-in with a null plugins block.
 */
class FleetAgentTest {

    @TempDir
    Path temp;

    private static final String KEY_HEX = "aabbccdd00112299aabbccdd00112299aabbccdd00112299aabbccdd00112299";
    private static final byte[] KEY = HexFormat.of().parseHex(KEY_HEX);

    private HttpServer server;
    private FleetAgent agent;
    private FleetDefaults defaults;
    private PluginPackageService packages;
    private Map<String, String> settings;

    private final ConcurrentLinkedDeque<CapturedRequest> requests = new ConcurrentLinkedDeque<>();
    private final AtomicReference<String> responseBody = new AtomicReference<>("{}");

    /** One captured request: path, headers, body. */
    record CapturedRequest(String path, Map<String, String> headers, String body) {}

    @BeforeEach
    void setUp() throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/checkin", exchange -> {
            capture(exchange.getRequestURI().getPath(), exchange);
            respond(exchange, responseBody.get());
        });
        server.createContext("/v1/logs", exchange -> {
            capture(exchange.getRequestURI().getPath(), exchange);
            respond(exchange, responseBody.get());
        });
        server.start();
        int port = server.getAddress().getPort();
        settings = new HashMap<>();
        packages = new PluginPackageService(temp.resolve("plugins").toString());
        agent = new FleetAgent(packages, null, null, new PluginKioskService(packages), null,
                null, null, null, null, "http://127.0.0.1:" + port, KEY_HEX, "", 3600, 10, null,
                // Direct construction no longer derives identity from the license
                // fallbacks (those need the bridge); supply a hermetic one instead.
                new FleetBakedIdentity("", new byte[0], "test-device", "test-machine-code"),
                java.time.Clock.systemUTC(), temp.resolve("runtime"));
        defaults = new FleetDefaults(settingsSeam(), temp.resolve("runtime").resolve("plugin-data"));
        agent.replaceDefaultsForTest(defaults);
    }

    /** Installs one plugin into the temp registry (so status collection exercises it). */
    private void installDemoPlugin() throws Exception {
        String manifest = """
                {"schemaVersion":2,"id":"com.example.demo","name":"Demo","description":"d",
                 "version":"1.0.0","author":"x","icon":"puzzle-outline","category":"dev",
                 "ui":{"entry":"ui/index.html"},"permissions":["files.read"]}""";
        java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
        try (var zip = new java.util.zip.ZipOutputStream(bytes)) {
            zip.putNextEntry(new java.util.zip.ZipEntry("manifest.json"));
            zip.write(manifest.getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
            zip.putNextEntry(new java.util.zip.ZipEntry("ui/index.html"));
            zip.write("<html>demo</html>".getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
        }
        Path archive = temp.resolve("demo.fyp");
        Files.write(archive, bytes.toByteArray());
        packages.install(archive);
    }

    private FleetDefaults.PlatformSettings settingsSeam() {
        return new FleetDefaults.PlatformSettings() {
            @Override
            public String read(String settingsKey, String defaultValue) {
                return settings.getOrDefault(settingsKey, defaultValue);
            }

            @Override
            public void write(String settingsKey, String value) {
                settings.put(settingsKey, value);
            }
        };
    }

    @AfterEach
    void tearDown() {
        server.stop(0);
    }

    private void capture(String path, com.sun.net.httpserver.HttpExchange exchange) throws IOException {
        Map<String, String> headers = new HashMap<>();
        exchange.getRequestHeaders().forEach((name, values) ->
                headers.put(name.toLowerCase(java.util.Locale.ROOT), String.join(",", values)));
        String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
        requests.add(new CapturedRequest(path, headers, body));
    }

    private void respond(com.sun.net.httpserver.HttpExchange exchange, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("Content-Type", "application/json");
        exchange.sendResponseHeaders(200, bytes.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(bytes);
        }
    }

    // ── inert mode ──────────────────────────────────────────────────────────────

    @Test
    void withoutEndpointOrKeyTheAgentIsFullyInert() {
        FleetAgent inert = new FleetAgent(null, null, null, null, null, null, null, null, null,
                "", "", "", 3600, 10, null, null, java.time.Clock.systemUTC(), temp);
        assertFalse(inert.isActive());
        assertFalse(inert.checkNow());
        // ApplicationReadyEvent on an inert agent must not attach anything or throw.
        inert.onApplicationEvent(null);
    }

    @Test
    void licenseBakedValuesActivateTheAgent() {
        FleetBakedIdentity baked = new FleetBakedIdentity(
                "https://fleet.baked.example", new byte[] {1}, "baked-device", "baked-mc");
        FleetAgent active = new FleetAgent(null, null, null, null, null, null, null, null, null,
                "", "", "", 3600, 10, null, baked, java.time.Clock.systemUTC(), temp);
        assertTrue(active.isActive());
        assertEquals("https://fleet.baked.example", FleetConfig.of(
                baked.endpointBaseUrl(), baked.macKey(), baked.deviceId(), baked.machineCode(),
                "", "", "", 3600, 10, null).endpointBase());
        active.shutdown();
    }

    // ── check-in payload shape (§2.2, normative field names) ────────────────────

    @Test
    void checkInPayloadCarriesExactlyTheContractFieldNames() throws Exception {
        installDemoPlugin();
        agent.checkIn();
        CapturedRequest request = requests.poll();
        assertEquals("/v1/checkin", request.path());

        JsonNode payload = FleetJson.mapper().readTree(request.body());
        assertEquals(1, payload.path("protocol").asInt());
        assertEquals(agent.deviceId(), payload.path("deviceId").asText());
        assertEquals(agent.machineCode(), payload.path("machineCode").asText());
        assertEquals(1, payload.path("clientSeq").asInt()); // monotonic, starts at 1

        var terminal = payload.path("terminal");
        assertTrue(terminal.has("name"));
        assertTrue(terminal.has("group"));
        assertTrue(terminal.has("tags"));
        assertTrue(terminal.has("os"));
        assertTrue(terminal.has("arch"));
        assertTrue(terminal.has("installType"));
        assertTrue(terminal.has("appVersion"));

        var status = payload.path("status");
        assertTrue(status.has("app"));
        assertTrue(status.has("plugins"));
        assertTrue(status.has("kiosk"));
        assertTrue(status.has("settings"));
        assertTrue(status.has("settingsValues"));

        var app = status.path("app");
        for (String field : new String[] {"state", "backendHealth", "backendHealthMs",
                "uptimeSeconds", "memoryUsedMb", "memoryLimitMb", "diskUsedMb", "diskTotalMb",
                "dbSizeMb", "errors24h"}) {
            assertTrue(app.has(field), "status.app is missing " + field);
        }
        // No Environment on this agent (null constructor seam): there is no port to
        // probe, so health is "unknown" and the app state degrades — see the probe
        // tests below for the Environment-carrying paths.
        assertEquals("unknown", app.path("backendHealth").asText());
        assertEquals("degraded", app.path("state").asText());
        // Failing collector isolation: the plugin process manager is absent in this test,
        // so the plugins block degrades to null — yet the check-in still went out.
        assertTrue(status.path("plugins").isNull());
        assertTrue(status.path("kiosk").isNull());

        assertTrue(payload.has("acks"));
        assertTrue(payload.path("acks").isArray());
        var applied = payload.path("applied");
        assertTrue(applied.has("defaultsRevision"));
        assertTrue(applied.has("policyRevision"));
    }

    // ── backend health probe (the collector's Environment seam) ─────────────────

    @Test
    void healthyLocalPortIsProbedAndReportedAsOkRunning() throws Exception {
        HttpServer health = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        health.createContext("/api/health", exchange -> respond(exchange, "{\"status\":\"UP\"}"));
        health.start();
        try {
            FleetAgent prober = agentWithLocalPort(health.getAddress().getPort());
            prober.checkIn();
            var app = FleetJson.mapper().readTree(requests.poll().body())
                    .path("status").path("app");
            assertEquals("running", app.path("state").asText());
            assertEquals("ok", app.path("backendHealth").asText());
            assertTrue(app.path("backendHealthMs").isNumber(),
                    "a successful probe must carry its round-trip latency");
            assertTrue(app.path("backendHealthMs").asLong() >= 0);
            assertTrue(app.path("uptimeSeconds").isNumber());
        } finally {
            health.stop(0);
        }
    }

    @Test
    void refusedHealthProbeIsReportedAsErrorAndDegraded() throws Exception {
        // A bound-then-closed port: nothing listens there, the probe must fail closed.
        java.net.ServerSocket socket = new java.net.ServerSocket(0, 1,
                java.net.InetAddress.getByName("127.0.0.1"));
        int deadPort = socket.getLocalPort();
        socket.close();
        FleetAgent prober = agentWithLocalPort(deadPort);
        prober.checkIn();
        var app = FleetJson.mapper().readTree(requests.poll().body())
                .path("status").path("app");
        assertEquals("degraded", app.path("state").asText());
        assertEquals("error", app.path("backendHealth").asText());
        assertFalse(app.has("backendHealthMs") && !app.path("backendHealthMs").isNull(),
                "a failed probe must not invent a latency");
    }

    /** An agent whose injected Environment advertises {@code local.server.port}. */
    private FleetAgent agentWithLocalPort(int port) {
        org.springframework.mock.env.MockEnvironment env = new org.springframework.mock.env.MockEnvironment();
        env.setProperty("local.server.port", String.valueOf(port));
        FleetAgent prober = new FleetAgent(packages, null, null, new PluginKioskService(packages),
                null, null, null, env, null, "http://127.0.0.1:" + server.getAddress().getPort(),
                KEY_HEX, "", 3600, 10, null,
                new FleetBakedIdentity("", new byte[0], "test-device", "test-machine-code"),
                java.time.Clock.systemUTC(), temp.resolve("runtime"));
        prober.replaceDefaultsForTest(defaults);
        return prober;
    }

    @Test
    void checkInHeadersAreMacAuthenticated() throws Exception {
        agent.checkIn();
        CapturedRequest request = requests.poll();
        Map<String, String> headers = request.headers();
        assertTrue(headers.containsKey("x-fleet-device"));
        assertTrue(headers.containsKey("x-fleet-ts"));
        assertTrue(headers.containsKey("x-fleet-nonce"));
        assertTrue(headers.containsKey("x-fleet-mac"));
        assertEquals(agent.deviceId(), headers.get("x-fleet-device"));
        String nonce = headers.get("x-fleet-nonce");
        assertEquals(32, nonce.length());
        // Independent HMAC recomputation over the actually-sent body.
        String expected = hmac(KEY, nonce + ":" + headers.get("x-fleet-ts") + ":"
                + agent.deviceId() + ":"
                + FleetMac.sha256Hex(request.body()));
        assertEquals(expected, headers.get("x-fleet-mac"));
    }

    @Test
    void startupSweepsStaleDownloadArchives() throws Exception {
        // §5.4 leftovers: a refused apply or a crashed download must not sit in
        // fleet/downloads forever (~hundreds of MB each); the next startup sweeps it.
        java.nio.file.Path runtime = temp.resolve("runtime-sweep");
        java.nio.file.Path downloads = runtime.resolve("fleet").resolve("downloads");
        java.nio.file.Files.createDirectories(downloads);
        java.nio.file.Files.writeString(downloads.resolve("iFlow-4.0.9-linux-arm64-portable.zip"), "stale");
        java.nio.file.Files.writeString(downloads.resolve("pkg_x.pkg.part"), "partial");
        FleetAgent sweeper = new FleetAgent(packages, null, null, new PluginKioskService(packages),
                null, null, null, null, null, "http://127.0.0.1:1", KEY_HEX, "", 3600, 10, null,
                new FleetBakedIdentity("", new byte[0], "test-device", "test-machine-code"),
                java.time.Clock.systemUTC(), runtime);
        assertTrue(sweeper.isActive());
        try (var files = java.nio.file.Files.list(downloads)) {
            assertEquals(0, files.count(), "startup must sweep stale download files");
        }
    }

    @Test
    void firstCheckInWaitsBoundedForTheOfficialPluginSeeder() throws Exception {
        // Observed live: the first check-in of a fresh install fired before the seeder
        // finished and reported an empty plugins[] for a whole check interval.
        OfficialPluginSeeder neverFinished =
                new OfficialPluginSeeder(packages, temp.resolve("no-official-dir").toString());
        org.springframework.beans.factory.ObjectProvider<OfficialPluginSeeder> provider =
                new org.springframework.beans.factory.ObjectProvider<>() {
                    @Override
                    public OfficialPluginSeeder getIfAvailable() {
                        return neverFinished;
                    }

                    @Override
                    public OfficialPluginSeeder getObject() {
                        return neverFinished;
                    }
                };
        FleetAgent waiting = new FleetAgent(packages, null, null, new PluginKioskService(packages),
                null, null, null, null, provider, "http://127.0.0.1:1", KEY_HEX, "", 3600, 10, null,
                new FleetBakedIdentity("", new byte[0], "test-device", "test-machine-code"),
                java.time.Clock.systemUTC(), temp.resolve("runtime-seeding"));
        long start = System.nanoTime();
        waiting.awaitInitialSeeding(150_000_000L); // 150 ms budget
        assertTrue(System.nanoTime() - start >= 100_000_000L,
                "an unfinished seeder must hold the first check-in for (at most) the budget");
        waiting.awaitInitialSeeding(150_000_000L);
        assertTrue(System.nanoTime() - start < 1_000_000_000L,
                "the wait happens once; later ticks must not re-wait");
    }

    @Test
    void checkInTimestampFollowsTheClockAcrossRequests() throws Exception {
        // Regression: `new FleetClient(config, clock.instant()::toEpochMilli)` binds the
        // method reference to the Instant captured AT CONSTRUCTION, so every request
        // carried the JVM-start timestamp and the server's ±300 s clock window rejected
        // the terminal five minutes after boot. The supplier must re-read the clock.
        java.util.concurrent.atomic.AtomicReference<java.time.Instant> now =
                new java.util.concurrent.atomic.AtomicReference<>(java.time.Instant.now());
        java.time.Clock advancing = new java.time.Clock() {
            @Override public java.time.Instant instant() { return now.get(); }
            @Override public java.time.ZoneId getZone() { return java.time.ZoneOffset.UTC; }
            @Override public java.time.Clock withZone(java.time.ZoneId zone) { return this; }
        };
        FleetAgent timed = new FleetAgent(packages, null, null, new PluginKioskService(packages),
                null, null, null, null, null, "http://127.0.0.1:" + server.getAddress().getPort(),
                KEY_HEX, "", 3600, 10, null,
                new FleetBakedIdentity("", new byte[0], "test-device", "test-machine-code"),
                advancing, temp.resolve("runtime-timed"));
        timed.replaceDefaultsForTest(defaults);
        timed.checkIn();
        String first = requests.poll().headers().get("x-fleet-ts");
        now.set(now.get().plusSeconds(600)); // beyond the server's ±300 s window
        timed.checkIn();
        String second = requests.poll().headers().get("x-fleet-ts");
        assertNotEquals(first, second,
                "the request timestamp must advance with the clock, never freeze at construction");
        assertTrue(Long.parseLong(second) > Long.parseLong(first));
    }

    // ── commands + ack idempotency ──────────────────────────────────────────────

    @Test
    void unknownCommandsAckUnsupportedAndNeverRunTwiceAcrossRedelivery() throws Exception {
        java.util.List<String> writes = new java.util.ArrayList<>();
        FleetDefaults counting = new FleetDefaults(new FleetDefaults.PlatformSettings() {
            @Override
            public String read(String settingsKey, String defaultValue) {
                return "";
            }

            @Override
            public void write(String settingsKey, String value) {
                writes.add(settingsKey + "=" + value);
            }
        }, temp.resolve("runtime").resolve("plugin-data"));
        agent.replaceDefaultsForTest(counting);

        responseBody.set("""
                {"protocol":1,"serverTime":1734000000000,"commands":[
                   {"id":"c_set","type":"settings.apply","params":{"scope":"platform",
                    "key":"autoStart","value":"true"},"issuedBy":"admin","ts":1}]}""");
        agent.checkIn();
        assertEquals(1, writes.size(), "the command must run exactly once");
        assertEquals(java.util.List.of("fleet.auto_start=true"), writes);

        // At-least-once redelivery of the same id before the ack reached the server's
        // view: the durable ack marker must prevent a second execution.
        responseBody.set("""
                {"protocol":1,"serverTime":1734000000001,"commands":[
                   {"id":"c_set","type":"settings.apply","params":{"scope":"platform",
                    "key":"autoStart","value":"true"},"issuedBy":"admin","ts":1}]}""");
        agent.checkIn();
        assertEquals(1, writes.size(),
                "a redelivered, already-acked command id must never execute twice");
    }

    @Test
    void unknownCommandTypeAcksUnsupported() throws Exception {
        responseBody.set("""
                {"protocol":1,"serverTime":1,"commands":[
                   {"id":"c_x","type":"galaxy.reboot","params":{},"issuedBy":"admin","ts":1}]}""");
        agent.checkIn();
        FleetStateStore.AckEntry ack = agent.stateStore().pendingAcks().get(0);
        assertFalse(ack.ok());
        assertEquals("unsupported", ack.error());
    }

    @Test
    void acksRideTheNextRequestAndAreClearedAfterASuccessfulSend() throws Exception {
        responseBody.set("""
                {"protocol":1,"serverTime":1,"commands":[
                   {"id":"c_9","type":"session.ack","params":{},"issuedBy":"admin","ts":1}]}""");
        agent.checkIn(); // receives and executes c_9; this request had no acks
        requests.poll(); // drain the first request
        assertTrue(agent.stateStore().pendingAcks().get(0).ok());

        responseBody.set("{}");
        agent.checkIn(); // sends the ack for c_9
        JsonNode payload = FleetJson.mapper().readTree(requests.poll().body());
        assertEquals("c_9", payload.path("acks").get(0).path("commandId").asText());

        agent.checkIn(); // the ack is delivered — queue empties
        payload = FleetJson.mapper().readTree(requests.poll().body());
        assertEquals(0, payload.path("acks").size());
        assertEquals(0, agent.stateStore().pendingAcks().size());
    }

    // ── interval / session / defaults from the response ─────────────────────────

    @Test
    void serverIntervalOverrideIsClampedToTheContractBand() throws Exception {
        agent.applyResponse(FleetJson.mapper().readTree("{\"checkIntervalSeconds\":5}"));
        assertEquals(60, agent.stateStore().intervalOverrideSeconds());
        agent.applyResponse(FleetJson.mapper().readTree("{\"checkIntervalSeconds\":999999}"));
        assertEquals(86_400, agent.stateStore().intervalOverrideSeconds());
        agent.applyResponse(FleetJson.mapper().readTree("{\"checkIntervalSeconds\":7200}"));
        assertEquals(7200, agent.stateStore().intervalOverrideSeconds());
    }

    @Test
    void sessionIsLearnedAndExpires() throws Exception {
        long endsAt = System.currentTimeMillis() + 60_000;
        agent.applyResponse(FleetJson.mapper().readTree(
                "{\"session\":{\"id\":\"s_1\",\"pollSeconds\":10,\"endsAt\":" + endsAt + "}}"));
        assertEquals("s_1", agent.stateStore().session().id());

        // An expired session in the response clears it.
        agent.applyResponse(FleetJson.mapper().readTree(
                "{\"session\":{\"id\":\"s_1\",\"pollSeconds\":10,\"endsAt\":1000}}"));
        assertNull(agent.stateStore().session());
    }

    @Test
    void defaultsDocumentIsAppliedAndRevisionsPersisted() throws Exception {
        long revision = 12;
        String document = "{\"protocol\":1,\"defaultsRevision\":" + revision + ","
                + "\"defaults\":{\"platform\":{\"autoStart\":\"true\"},"
                + "\"plugins\":{\"fan.summer.webkiosk\":{\"url\":\"https://board.example\"}},"
                + "\"locks\":[]}}";
        agent.applyResponse(FleetJson.mapper().readTree(document));

        assertEquals(12, agent.stateStore().defaultsRevision());
        assertEquals("true", settings.get("fleet.auto_start"));
        assertTrue(Files.isRegularFile(temp.resolve("runtime").resolve("plugin-data")
                .resolve("fan.summer.webkiosk").resolve("cloud-defaults.json")));
        // Unchanged revision: defaults are NOT re-applied (idempotent across check-ins).
        settings.clear();
        agent.applyResponse(FleetJson.mapper().readTree(document));
        assertFalse(settings.containsKey("fleet.auto_start"));
    }

    // ── session log upload (§2.5) ───────────────────────────────────────────────

    @Test
    void sessionLogsAreUploadedWithTheContractShape() throws Exception {
        Path logDir = temp.resolve("runtime").resolve("logs");
        Files.createDirectories(logDir);
        Files.writeString(logDir.resolve("fengyu.log"),
                "2026-12-18 10:00:00.001 ERROR [main] fan.summer.App - disk almost full\n"
                + "2026-12-18 10:00:00.002 INFO [main] fan.summer.App - ok\n",
                StandardCharsets.UTF_8);

        long endsAt = System.currentTimeMillis() + 60_000;
        agent.applyResponse(FleetJson.mapper().readTree(
                "{\"session\":{\"id\":\"s_7\",\"pollSeconds\":10,\"endsAt\":" + endsAt + "}}"));

        agent.uploadSessionLogs();

        CapturedRequest logs = requests.stream()
                .filter(r -> r.path().equals("/v1/logs"))
                .findFirst().orElseThrow();
        JsonNode payload = FleetJson.mapper().readTree(logs.body());
        assertEquals(1, payload.path("protocol").asInt());
        assertEquals(agent.deviceId(), payload.path("deviceId").asText());
        assertEquals("s_7", payload.path("sessionId").asText());
        assertTrue(payload.path("clientSeq").isNumber());
        var chunks = payload.path("chunks");
        assertEquals(1, chunks.size());
        assertEquals("app", chunks.get(0).path("source").asText());
        assertEquals(2, chunks.get(0).path("lines").size());
        var line = chunks.get(0).path("lines").get(0);
        assertTrue(line.has("ts"));
        assertEquals("ERROR", line.path("level").asText());
        assertEquals("fan.summer.App", line.path("logger").asText());
        assertEquals("disk almost full", line.path("msg").asText());

        // A second upload round with no new lines sends nothing.
        int before = requests.size();
        agent.uploadSessionLogs();
        assertEquals(before, requests.size());
    }

    @Test
    void noLogsAreUploadedWithoutAnActiveSession() throws Exception {
        Files.createDirectories(temp.resolve("runtime").resolve("logs"));
        Files.writeString(temp.resolve("runtime").resolve("logs").resolve("fengyu.log"),
                "2026-12-18 10:00:00.001 INFO [main] fan.summer.App - quiet\n", StandardCharsets.UTF_8);
        agent.uploadSessionLogs();
        assertEquals(0, requests.size());
    }

    /**
     * Regression (fleet E2E audit): the §2.5 log upload destroyed every pending
     * acknowledgement. {@code sendLogChunk} snapshotted {@code pendingAcks()} and called
     * {@code clearAcks} after the 2xx — but never put the acks into the request body — so
     * during a maintenance session (where log uploads ride every tick) each command ack
     * was deleted before it could reach the server. Commands then stayed {@code delivered}
     * forever and their side effects re-ran on every check-in; the console's session
     * command pills never left 已排队 · 待送达.
     */
    @Test
    void sessionLogUploadCarriesPendingAcks() throws Exception {
        Path logDir = temp.resolve("runtime").resolve("logs");
        Files.createDirectories(logDir);
        Files.writeString(logDir.resolve("fengyu.log"),
                "2026-12-18 10:00:00.001 INFO [main] fan.summer.App - line\n", StandardCharsets.UTF_8);

        long endsAt = System.currentTimeMillis() + 60_000;
        agent.applyResponse(FleetJson.mapper().readTree(
                "{\"session\":{\"id\":\"s_acks\",\"pollSeconds\":10,\"endsAt\":" + endsAt + "}}"));

        // A command executed on an earlier tick left an ack behind.
        agent.stateStore().complete("c_regression", true, Map.of("state", "restarting"), null,
                System.currentTimeMillis());

        agent.uploadSessionLogs();

        CapturedRequest logs = requests.stream()
                .filter(r -> r.path().equals("/v1/logs"))
                .findFirst().orElseThrow();
        JsonNode payload = FleetJson.mapper().readTree(logs.body());
        var acks = payload.path("acks");
        assertEquals(1, acks.size(), "the pending ack must ride the /v1/logs request");
        assertEquals("c_regression", acks.get(0).path("commandId").asText());
        assertTrue(acks.get(0).path("ok").asBoolean());
        // ...and it is consumed by this request (not re-sent forever).
        assertEquals(0, agent.stateStore().pendingAcks().size());
    }

    /**
     * Regression (fleet E2E): command params were parsed with
     * {@code DoubleNode.canConvertToLong()} — a RANGE check — so any fractional number in
     * long range arrived at the shell truncated ({@code kiosk.setZoom factor 1.1} reached
     * the bridge as {@code 1}). Integral numbers keep their long value, fractions keep
     * theirs.
     */
    @Test
    void fractionalCommandParamsSurviveParsing() throws Exception {
        com.fasterxml.jackson.databind.JsonNode node = FleetJson.mapper().readTree(
                "{\"factor\": 1.1, \"count\": 3}");
        Object factor = FleetAgent.valueOf(node.get("factor"));
        assertTrue(factor instanceof java.math.BigDecimal, "1.1 must stay fractional: " + factor);
        assertEquals(0, new java.math.BigDecimal("1.1").compareTo((java.math.BigDecimal) factor));
        Object count = FleetAgent.valueOf(node.get("count"));
        assertEquals(3L, count);
    }

    /**
     * Regression (fleet E2E): after a server STATE RESET the defaultsRevision counter
     * restarts at 1 while a long-lived terminal still carried a higher revision — the
     * equality check then silently skipped EVERY new cloud default (a locked logLevel and
     * a changed check-in interval never reached the terminal). The applied document hash
     * makes a content change apply even when the revision number moves backwards.
     */
    @Test
    void defaultsApplyWhenTheDocumentChangesDespiteAStaleRevision() throws Exception {
        long endsAt = 0;
        String docA = "{\"protocol\":1,\"defaultsRevision\":7,\"policyRevision\":1,"
                + "\"defaults\":{\"platform\":{\"logLevel\":\"WARN\"}},\"locks\":[]}";
        String docB = "{\"protocol\":1,\"defaultsRevision\":2,\"policyRevision\":2,"
                + "\"defaults\":{\"platform\":{\"logLevel\":\"WARN\"},"
                + "\"locks\":[\"platform.logLevel\"]}}";
        agent.applyResponse(FleetJson.mapper().readTree(docA));
        assertEquals(7, agent.stateStore().defaultsRevision());
        settings.clear();
        // Server state reset: revision goes BACKWARDS (7 -> 2) but the content differs
        // (a lock was added). The document must still be applied.
        agent.applyResponse(FleetJson.mapper().readTree(docB));
        assertTrue(settings.containsKey("logging.level"),
                "a changed document must apply even when the revision moved backwards");
        // Identical document + identical revision: NOT re-applied (idempotent).
        settings.clear();
        agent.applyResponse(FleetJson.mapper().readTree(docB));
        assertFalse(settings.containsKey("logging.level"));
        assertEquals(2, agent.stateStore().defaultsRevision());
    }

    // ── app update pause (§5.4) ─────────────────────────────────────────────────

    @Test
    void fleetTrafficPausesWhileAnAppUpdateIsArmed() throws Exception {
        agent.stateStore().setUpdateInProgress("pkg_app", "4.0.9", System.currentTimeMillis());
        agent.tick();
        assertEquals(0, requests.size(),
                "an armed app update must pause check-ins until the restart");
        // ...and the flag clears when the NEXT process builds its state store.
        FleetStateStore restarted = new FleetStateStore(temp.resolve("runtime"));
        assertNull(restarted.updateInProgress());
        restarted.nextSeq(); // touch the store so the cleared flag is re-persisted
        assertFalse(FleetJson.mapper().readTree(Files.readString(
                temp.resolve("runtime").resolve("fleet").resolve("state.json")))
                .has("updateInProgress"));
    }

    // ── helper ──────────────────────────────────────────────────────────────────

    private static String hmac(byte[] key, String message) {
        try {
            javax.crypto.Mac mac = javax.crypto.Mac.getInstance("HmacSHA256");
            mac.init(new javax.crypto.spec.SecretKeySpec(key, "HmacSHA256"));
            return HexFormat.of().formatHex(
                    mac.doFinal(message.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
