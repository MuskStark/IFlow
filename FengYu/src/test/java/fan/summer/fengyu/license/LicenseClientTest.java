package fan.summer.fengyu.license;

import com.fasterxml.jackson.databind.json.JsonMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Protocol coverage for the authorization exchange against a live local HTTP server:
 * valid grants are accepted, wrong echo/MAC/expiry/status/malformed bodies are all
 * indistinguishable failures (empty result, no exception), and an unconfigured or
 * unreachable endpoint fails without error reporting.
 */
class LicenseClientTest {

    private static final JsonMapper MAPPER = JsonMapper.builder().build();

    /** Fixed 32-byte protocol key shared between the fake server and the client. */
    private static final byte[] KEY = new byte[32];

    static {
        new SecureRandom().nextBytes(KEY);
    }

    private HttpServer server;
    private String endpoint;

    // Fake-server behavior knobs, adjusted per test.
    private volatile int status = 200;
    private volatile boolean echoNonce = true;
    private volatile boolean validMac = true;
    private volatile boolean jsonBody = true;
    private volatile Instant grantedExpiry = Instant.now().plus(Duration.ofDays(30));
    private final AtomicInteger hits = new AtomicInteger();
    private volatile String lastRequestBody = "";

    @BeforeEach
    void setUp() throws IOException {
        server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.createContext("/grant", exchange -> {
            hits.incrementAndGet();
            String requestBody = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            lastRequestBody = requestBody;
            String nonce = MAPPER.readTree(requestBody).path("nonce").asText("");
            long expiryMillis = grantedExpiry.toEpochMilli();
            String mac = validMac
                    ? HexFormat.of().formatHex(
                            LicenseClient.hmac(KEY, (nonce + ":" + expiryMillis).getBytes(StandardCharsets.UTF_8)))
                    : "00".repeat(32);
            String body = jsonBody
                    ? "{\"expiry\":" + expiryMillis + ",\"nonce\":\"" + (echoNonce ? nonce : "wrong-nonce")
                            + "\",\"mac\":\"" + mac + "\"}"
                    : "this is not json";
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(status, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.start();
        endpoint = "http://127.0.0.1:" + server.getAddress().getPort() + "/grant";
    }

    @AfterEach
    void tearDown() {
        server.stop(0);
    }

    private Instant now() {
        return Instant.parse("2026-11-27T00:00:00Z");
    }

    @Test
    void validGrantIsAccepted() {
        grantedExpiry = now().plus(Duration.ofDays(30));
        Optional<Instant> granted = new LicenseClient(endpoint, KEY).fetch(now());
        assertEquals(Optional.of(grantedExpiry), granted);
    }

    @Test
    void wrongMacIsRejected() {
        validMac = false;
        assertTrue(new LicenseClient(endpoint, KEY).fetch(now()).isEmpty());
    }

    @Test
    void wrongNonceEchoIsRejected() {
        echoNonce = false;
        assertTrue(new LicenseClient(endpoint, KEY).fetch(now()).isEmpty());
    }

    @Test
    void grantInThePastIsRejected() {
        grantedExpiry = now().minusSeconds(1);
        assertTrue(new LicenseClient(endpoint, KEY).fetch(now()).isEmpty());
    }

    @Test
    void non200StatusIsRejected() {
        status = 500;
        assertTrue(new LicenseClient(endpoint, KEY).fetch(now()).isEmpty());
    }

    @Test
    void malformedBodyIsRejected() {
        jsonBody = false;
        assertTrue(new LicenseClient(endpoint, KEY).fetch(now()).isEmpty());
    }

    @Test
    void unconfiguredClientFailsWithoutAnyRequest() {
        Optional<Instant> granted = new LicenseClient("", new byte[0]).fetch(now());
        assertTrue(granted.isEmpty());
        assertEquals(0, hits.get());
    }

    @Test
    void unreachableEndpointIsAnEmptyFailure() throws IOException {
        // Bind a port, then release it: connecting to it is guaranteed to be refused.
        HttpServer closed = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        int deadPort = closed.getAddress().getPort();
        closed.stop(0);
        Optional<Instant> granted =
                new LicenseClient("http://127.0.0.1:" + deadPort + "/grant", KEY).fetch(now());
        assertTrue(granted.isEmpty());
    }

    @Test
    void goldenVectorMatchesTheGoCompanionServer() {
        // Cross-language pinned vector — the SAME vector is pinned in
        // license-server/server_test.go (TestGoldenVector), so a formula change on either
        // side fails both. Re-pin BOTH with:
        //   printf '%s' '<nonce>:<expiry>' | openssl dgst -sha256 -mac HMAC -macopt hexkey:<key>
        byte[] vectorKey = HexFormat.of().parseHex(
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
        String mac = HexFormat.of().formatHex(LicenseClient.hmac(vectorKey,
                "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff:1767225600000"
                        .getBytes(StandardCharsets.UTF_8)));
        assertEquals("a8a8a5dd76d508fdd5f0c3fe036ccebb55e3f5f4d7588b6b281af4775b5e95b8", mac);
    }

    @Test
    void clientSendsTheStableInstallId() {
        String installId = "feedface".repeat(8);
        new LicenseClient(endpoint, KEY, installId).fetch(now());

        assertTrue(lastRequestBody.contains("\"clientId\":\"" + installId + "\""),
                "request body must carry the install id, got: " + lastRequestBody);
    }

    @Test
    void blankClientIdIsOmittedFromRequests() {
        new LicenseClient(endpoint, KEY).fetch(now());

        assertFalse(lastRequestBody.contains("clientId"),
                "blank id must not add a clientId field, got: " + lastRequestBody);
    }

    @Test
    void clientSendsTheMachineCode() {
        String machine = "48749c80edc7bfb8d6253f5dff9edef5ec3a00287644882a5d45efdffc4de06f";
        new LicenseClient(endpoint, KEY, "feedface".repeat(8), machine).fetch(now());

        assertTrue(lastRequestBody.contains("\"machineCode\":\"" + machine + "\""),
                "request body must carry the machine code, got: " + lastRequestBody);
        assertTrue(lastRequestBody.contains("\"clientId\":\"feedface"),
                "machine code must not displace the client id");
    }

    @Test
    void blankMachineCodeIsOmittedFromRequests() {
        new LicenseClient(endpoint, KEY, "feedface".repeat(8)).fetch(now());

        assertFalse(lastRequestBody.contains("machineCode"),
                "blank machine code must not add a machineCode field, got: " + lastRequestBody);
    }
}
