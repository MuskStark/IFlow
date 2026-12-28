package fan.summer.fengyu.fleet;

import com.fasterxml.jackson.databind.ObjectMapper;
import fan.summer.fengyu.plugin.kiosk.PluginKioskService;
import fan.summer.fengyu.plugin.market.PluginPackageService;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.Clock;
import java.util.HexFormat;
import java.util.Map;

/**
 * Support test for MANUAL verification of the operator console: registers a REAL agent
 * against the live server, opens a maintenance session and keeps the agent fast-polling
 * (uploading the runtime logs) for {@code -Dfengyu.fleet.it.hold-seconds} seconds so the
 * console can be screenshotted with a live session. Skipped unless the live-server
 * properties are set; the hold is skipped entirely when {@code hold-seconds} is absent
 * or 0. Writes the device id to {@code target/fleet-it/live-device.txt}.
 */
class FleetAgentSessionHoldIT {

    private static final String BASE = System.getProperty("fengyu.fleet.it.url", "");
    private static final String KEY_HEX = System.getProperty("fengyu.fleet.it.key", "");
    private static final String ADMIN_USER = firstNonBlank(
            System.getProperty("fengyu.fleet.it.admin-user"),
            System.getenv("FENGYU_FLEET_IT_ADMIN_USER"));
    private static final String ADMIN_PASS = firstNonBlank(
            System.getProperty("fengyu.fleet.it.admin-pass"),
            System.getenv("FENGYU_FLEET_IT_ADMIN_PASS"));
    private static final int HOLD_SECONDS = Integer.getInteger("fengyu.fleet.it.hold-seconds", 0);

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(java.time.Duration.ofSeconds(5)).build();
    private static final SecureRandom RANDOM = new SecureRandom();

    @Test
    void holdAnOpenSessionForConsoleScreenshots() throws Exception {
        Assumptions.assumeTrue(!BASE.isBlank() && !KEY_HEX.isBlank() && HOLD_SECONDS > 0
                        && !ADMIN_USER.isBlank() && !ADMIN_PASS.isBlank(),
                "session hold needs the live-server properties and -Dfengyu.fleet.it.hold-seconds>0");
        Path dir = Path.of("target/fleet-it").toAbsolutePath();
        Files.createDirectories(dir);
        Path runtime = Files.createTempDirectory(dir, "hold-runtime-");
        Path logDir = runtime.resolve("logs");
        Files.createDirectories(logDir);
        Files.writeString(logDir.resolve("fengyu.log"),
                "2026-12-18 12:00:00.001 INFO [main] fan.summer.it.LiveApp - live session probe started\n"
                + "2026-12-18 12:00:00.002 INFO [main] fan.summer.it.LiveApp - kiosk heartbeat ok\n",
                StandardCharsets.UTF_8);

        byte[] hex = new byte[16];
        RANDOM.nextBytes(hex);
        String deviceId = "it-live-" + HexFormat.of().formatHex(hex);
        byte[] machine = new byte[32];
        RANDOM.nextBytes(machine);
        Files.writeString(dir.resolve("live-device.txt"), deviceId);

        PluginPackageService packages = new PluginPackageService(runtime.resolve("plugins").toString());
        FleetAgent agent = new FleetAgent(packages, null, null, new PluginKioskService(packages), null,
                null, null, "", "", "", 3600, 10, null,
                new fan.summer.fengyu.license.FleetAccess.Baked(BASE, HexFormat.of().parseHex(KEY_HEX),
                        deviceId, HexFormat.of().formatHex(machine)),
                Clock.systemUTC(), runtime);
        agent.replaceDefaultsForTest(new FleetDefaults(new FleetDefaults.PlatformSettings() {
            @Override
            public String read(String settingsKey, String defaultValue) { return ""; }

            @Override
            public void write(String settingsKey, String value) { /* no-op */ }
        }, runtime.resolve("plugin-data")));
        agent.onApplicationEvent(null);

        String cookie = login();
        // Wait for the first check-in, then open a session and wake the agent into it.
        long deadline = System.currentTimeMillis() + 30_000;
        while (System.currentTimeMillis() < deadline) {
            if (sendAdmin("GET", "/api/admin/terminals/" + deviceId, cookie).status() == 200) {
                break;
            }
            Thread.sleep(500);
        }
        sendAdmin("POST", "/api/admin/terminals/" + deviceId + "/session", cookie);
        agent.checkNow();
        System.out.println("FleetAgentSessionHoldIT: holding session for device " + deviceId
                + " for " + HOLD_SECONDS + "s");
        Thread.sleep(HOLD_SECONDS * 1000L);
        sendAdmin("DELETE", "/api/admin/terminals/" + deviceId + "/session", cookie);
        agent.shutdown();
    }

    private String login() throws Exception {
        HttpRequest request = HttpRequest.newBuilder(URI.create(BASE + "/api/admin/login"))
                .header("Origin", BASE).header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(
                        Map.of("username", ADMIN_USER, "password", ADMIN_PASS)), StandardCharsets.UTF_8))
                .build();
        HttpResponse<byte[]> response = HTTP.send(request, HttpResponse.BodyHandlers.ofByteArray());
        if (response.statusCode() != 200) {
            throw new IllegalStateException("admin login failed: " + response.statusCode());
        }
        for (Map.Entry<String, java.util.List<String>> header : response.headers().map().entrySet()) {
            if (header.getKey().equalsIgnoreCase("set-cookie")) {
                for (String value : header.getValue()) {
                    if (value.startsWith("fleet_session=")) {
                        return value.substring("fleet_session=".length()).split(";", 2)[0];
                    }
                }
            }
        }
        throw new IllegalStateException("no session cookie");
    }

    private record AdminResult(int status, String body) {}

    private AdminResult sendAdmin(String method, String path, String cookie) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(BASE + path))
                .header("Origin", BASE).header("Content-Type", "application/json");
        if (cookie != null) {
            builder.header("Cookie", "fleet_session=" + cookie);
        }
        builder.method(method, "GET".equals(method) || "DELETE".equals(method)
                ? HttpRequest.BodyPublishers.noBody()
                : HttpRequest.BodyPublishers.ofString("{}", StandardCharsets.UTF_8));
        HttpResponse<byte[]> response = HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofByteArray());
        return new AdminResult(response.statusCode(),
                new String(response.body(), StandardCharsets.UTF_8));
    }

    private static String firstNonBlank(String a, String b) {
        return a != null && !a.isBlank() ? a : b;
    }
}
