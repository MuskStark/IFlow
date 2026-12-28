package fan.summer.fengyu.fleet;

import com.fasterxml.jackson.databind.JsonNode;
import com.sun.net.httpserver.HttpServer;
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
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The transport against a real loopback fake server: MAC headers verify end-to-end,
 * responses are parsed, non-200s fail, package downloads honor the sha header and cap.
 */
class FleetClientTest {

    @TempDir
    Path temp;

    private static final byte[] KEY = HexFormat.of().parseHex(
            "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");

    private HttpServer server;
    private FleetConfig config;
    private FleetClient client;

    private final AtomicReference<Map<String, String>> capturedHeaders = new AtomicReference<>();
    private final AtomicReference<byte[]> capturedBody = new AtomicReference<>(new byte[0]);
    private final AtomicReference<String> packageSha = new AtomicReference<>("ok");
    private final AtomicReference<byte[]> packageBody = new AtomicReference<>(new byte[] {1, 2, 3});
    private final AtomicReference<Integer> checkinStatus = new AtomicReference<>(200);

    @BeforeEach
    void setUp() throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/checkin", exchange -> {
            capturedHeaders.set(new HashMap<>());
            exchange.getRequestHeaders().forEach((name, values) ->
                    capturedHeaders.get().put(name.toLowerCase(java.util.Locale.ROOT),
                            String.join(",", values)));
            capturedBody.set(exchange.getRequestBody().readAllBytes());
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            byte[] body = "{\"protocol\":1,\"serverTime\":1}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(checkinStatus.get(), body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.createContext("/v1/packages/pkg", exchange -> {
            byte[] body = packageBody.get();
            if (!"skip".equals(packageSha.get())) {
                exchange.getResponseHeaders().add("X-Package-Sha256", packageSha.get());
            }
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.start();
        int port = server.getAddress().getPort();
        config = FleetConfig.of("", null, "device-1", "mc-1",
                "http://127.0.0.1:" + port, HexFormat.of().formatHex(KEY), "", 3600, 10, null);
        client = new FleetClient(config, () -> 1734000000000L,
                () -> "00112233445566778899aabbccddeeff");
    }

    @AfterEach
    void tearDown() {
        server.stop(0);
    }

    @Test
    void macHeadersVerifyEndToEndOnTheServerSide() throws Exception {
        JsonNode response = client.post("/v1/checkin", () -> "{\"hello\":\"world\"}");
        assertEquals(1, response.path("protocol").asInt());

        Map<String, String> headers = capturedHeaders.get();
        assertEquals("device-1", headers.get("x-fleet-device"));
        assertEquals("1734000000000", headers.get("x-fleet-ts"));
        assertEquals("00112233445566778899aabbccddeeff", headers.get("x-fleet-nonce"));
        String expectedMac = hmac(KEY,
                "00112233445566778899aabbccddeeff:1734000000000:device-1:"
                        + FleetMac.sha256Hex(new String(capturedBody.get(), StandardCharsets.UTF_8)));
        assertEquals(expectedMac, headers.get("x-fleet-mac"));
    }

    @Test
    void nonSuccessResponsesSurfaceAsIoFailures() {
        checkinStatus.set(401);
        assertThrows(IOException.class, () -> client.post("/v1/checkin", () -> "{}"));
        checkinStatus.set(200);
    }

    @Test
    void oversizeBodiesAreRejectedNotBuffered() throws Exception {
        // 5 MiB body > every cap the client enforces (JSON cap 4 MiB, this call's 1 KiB cap).
        packageSha.set("skip");
        packageBody.set(new byte[5 * 1024 * 1024]);
        assertThrows(IOException.class, () ->
                client.downloadPackage("pkg", temp.resolve("big.bin"), 1024));
    }

    @Test
    void packageDownloadVerifiesTheShaHeaderAndWritesAtomically() throws Exception {
        byte[] body = "fyp-bytes".getBytes(StandardCharsets.UTF_8);
        packageBody.set(body);
        packageSha.set(FleetMac.sha256Hex(body));
        Path target = temp.resolve("pkg.fyp");

        String declared = client.downloadPackage("pkg", target, 1024 * 1024);

        assertEquals(FleetMac.sha256Hex(body), declared);
        assertTrue(Files.isRegularFile(target));
        assertEquals(body.length, Files.size(target));
    }

    @Test
    void packageDownloadRefusesAMismatchingShaHeader() throws Exception {
        packageBody.set(new byte[] {1, 2, 3});
        packageSha.set(FleetMac.sha256Hex("other".getBytes(StandardCharsets.UTF_8)));
        Path target = temp.resolve("pkg.fyp");

        assertThrows(IOException.class, () -> client.downloadPackage("pkg", target, 1024 * 1024));
        assertFalse(Files.exists(target), "a refused download must not leave bytes behind");
    }

    @Test
    void packageDownloadComputesTheShaWhenTheHeaderIsAbsent() throws Exception {
        byte[] body = new byte[] {9, 8, 7};
        packageBody.set(body);
        packageSha.set("skip");
        String sha = client.downloadPackage("pkg", temp.resolve("pkg.fyp"), 1024 * 1024);
        assertEquals(FleetMac.sha256Hex(body), sha);
    }

    @Test
    void oversizePackagesFailTheDownload() throws Exception {
        packageBody.set(new byte[2048]);
        packageSha.set("skip");
        Path target = temp.resolve("pkg.fyp");
        assertThrows(IOException.class, () -> client.downloadPackage("pkg", target, 1024));
        assertFalse(Files.exists(target));
    }

    @Test
    void pinDecisionFailsClosed() {
        byte[] leaf = "cert-bytes".getBytes(StandardCharsets.UTF_8);
        String sha = FleetMac.sha256Hex(leaf);
        assertTrue(FleetClient.pinMatches(leaf, sha));
        assertTrue(FleetClient.pinMatches(leaf, sha.toUpperCase()));
        assertNotEquals(sha, FleetMac.sha256Hex("other".getBytes(StandardCharsets.UTF_8)));
        assertFalse(FleetClient.pinMatches(leaf, "deadbeef"));
        assertFalse(FleetClient.pinMatches(leaf, ""));
        assertFalse(FleetClient.pinMatches(leaf, null));
        assertFalse(FleetClient.pinMatches(null, sha));
    }

    // ── app-package streaming (§5.4) ────────────────────────────────────────────

    @Test
    void appPackageStreamsToDiskWithinBoundedMemory() throws Exception {
        // A 300 MB synthetic app package — ABOVE the 100 MB plugin cap, so this also proves
        // the raised app cap — generated on the fly by the fake server, never held in
        // memory in the test or the client under test.
        byte[] chunk = new byte[32 * 1024];
        java.util.Arrays.fill(chunk, (byte) 0x5A);
        int repeats = 9600; // 300 MiB
        java.security.MessageDigest digest = java.security.MessageDigest.getInstance("SHA-256");
        for (int i = 0; i < repeats; i++) {
            digest.update(chunk);
        }
        String sha = HexFormat.of().formatHex(digest.digest());
        long totalSize = (long) chunk.length * repeats;
        server.createContext("/v1/packages/pkg_stream", exchange -> {
            exchange.getResponseHeaders().add("X-Package-Sha256", sha);
            exchange.sendResponseHeaders(200, totalSize);
            try (OutputStream out = exchange.getResponseBody()) {
                for (int i = 0; i < repeats; i++) {
                    out.write(chunk);
                }
            }
        });

        Runtime rt = Runtime.getRuntime();
        long before = settledUsedHeap(rt);
        Path target = temp.resolve("pkg_stream.pkg");
        String declared = client.downloadPackage("pkg_stream", target,
                FleetCommandExecutor.MAX_APP_PACKAGE_BYTES, java.time.Duration.ZERO);
        long after = settledUsedHeap(rt);

        assertEquals(sha, declared);
        assertEquals(totalSize, Files.size(target));
        assertTrue(after - before < 64L * 1024 * 1024,
                "streaming must not buffer the archive in memory (heap grew by "
                        + ((after - before) / (1024 * 1024)) + " MB)");
    }

    @Test
    void downloadHonorsItsWallClockBudget() throws Exception {
        packageBody.set(new byte[] {1});
        packageSha.set("skip");
        // A staged clock: the deadline is computed from tick 0, the request MAC uses
        // tick 1, and the first read-loop check jumps to tick 10_000 — far past the
        // 1 s budget, which must abort the streaming body.
        long[] ticks = {0, 1, 10_000, 10_001};
        java.util.concurrent.atomic.AtomicInteger tick = new java.util.concurrent.atomic.AtomicInteger();
        FleetClient staged = new FleetClient(config,
                () -> ticks[Math.min(tick.getAndIncrement(), ticks.length - 1)]);
        IOException failure = assertThrows(IOException.class,
                () -> staged.downloadPackage("pkg", temp.resolve("pkg.bin"), 1024 * 1024,
                        java.time.Duration.ofSeconds(1)));
        assertTrue(failure.getMessage().contains("time budget"));
        assertFalse(Files.exists(temp.resolve("pkg.bin")));
    }

    /** Used heap after the collector has settled — the baseline for the streaming assert. */
    private static long settledUsedHeap(Runtime rt) {
        for (int i = 0; i < 3; i++) {
            System.gc();
            try {
                Thread.sleep(50);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
        return rt.totalMemory() - rt.freeMemory();
    }

    private static String hmac(byte[] key, String message) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return HexFormat.of().formatHex(
                    mac.doFinal(message.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
