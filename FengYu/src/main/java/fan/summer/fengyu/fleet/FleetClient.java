package fan.summer.fengyu.fleet;

import com.fasterxml.jackson.databind.JsonNode;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.KeyManagementException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.security.cert.CertificateEncodingException;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.time.Duration;
import java.util.HexFormat;
import java.util.Map;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/**
 * The fleet HTTP transport: MAC-authenticated JSON posts (fleet-protocol.md §2.1) plus the
 * authenticated package download (§2.6). Hard limits everywhere — 10 s connect/read
 * timeouts, a 4 MiB cap on JSON responses, a per-call cap on package downloads — and the
 * redirect policy is NEVER-follow so a hostile server cannot pivot the agent off the
 * configured origin ({@link FleetEgressPolicy} re-checks every URL anyway).
 *
 * <p>When a TLS pin is configured and the endpoint is HTTPS, the connection fails closed
 * unless the server's leaf certificate SHA-256 matches the pin (one WARN, never the
 * certificate contents). Plain HTTP is accepted only without a pin; the warning for that
 * posture lives at startup in {@link FleetAgent}, not here.
 *
 * <p>Secrets hygiene: neither the key, the MAC headers, nor response bodies are ever
 * logged — callers see parsed nodes or typed failures only.
 */
final class FleetClient {

    /** Connect/read ceiling for every fleet request. */
    private static final Duration TIMEOUT = Duration.ofSeconds(10);
    /** JSON response body cap (fleet-protocol.md §2.2 responses). */
    private static final int MAX_JSON_BYTES = 4 * 1024 * 1024;

    private final HttpClient http;
    private final byte[] key;
    private final String deviceId;
    private final String endpointBase;
    private final String tlsPin;
    private final LongSupplier clockMillis;
    private final Supplier<String> nonces;

    FleetClient(FleetConfig config, LongSupplier clockMillis) {
        this(config, clockMillis, FleetMac::newNonce);
    }

    FleetClient(FleetConfig config, LongSupplier clockMillis, Supplier<String> nonces) {
        this.key = config.key();
        this.deviceId = config.deviceId();
        this.endpointBase = config.endpointBase();
        this.tlsPin = config.tlsPinSha256();
        this.clockMillis = clockMillis;
        this.nonces = nonces;
        HttpClient.Builder builder = HttpClient.newBuilder()
                .connectTimeout(TIMEOUT)
                .followRedirects(HttpClient.Redirect.NEVER);
        if (isHttps() && !tlsPin.isEmpty()) {
            builder.sslContext(pinnedContext(tlsPin));
        }
        this.http = builder.build();
    }

    private boolean isHttps() {
        return endpointBase.toLowerCase(java.util.Locale.ROOT).startsWith("https://");
    }

    /**
     * MAC-authenticated JSON POST, same-origin enforced. Returns the parsed response body;
     * a non-200 reply or a transport failure surfaces as an {@link IOException} carrying no
     * server-controlled text.
     */
    JsonNode post(String pathWithQuery, Supplier<String> bodyJson) throws IOException, InterruptedException {
        requireAllowed(pathWithQuery);
        String body = bodyJson.get();
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(endpointBase + pathWithQuery))
                .timeout(TIMEOUT)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8));
        for (Map.Entry<String, String> header : FleetMac
                .headers(key, deviceId, clockMillis.getAsLong(), nonces.get(), body).entrySet()) {
            builder.header(header.getKey(), header.getValue());
        }
        HttpResponse<byte[]> response = http.send(builder.build(), boundedBytes(MAX_JSON_BYTES));
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            throw new IOException("fleet request failed with HTTP " + response.statusCode());
        }
        try {
            return FleetJson.mapper().readTree(response.body());
        } catch (IOException e) {
            throw new IOException("fleet response is not valid JSON", e);
        }
    }

    /** Parsed JSON GET, MAC-authenticated over the empty body. */
    JsonNode getJson(String pathWithQuery) throws IOException, InterruptedException {
        HttpRequest request = authenticatedGet(pathWithQuery);
        HttpResponse<byte[]> response = http.send(request, boundedBytes(MAX_JSON_BYTES));
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            throw new IOException("fleet request failed with HTTP " + response.statusCode());
        }
        return FleetJson.mapper().readTree(response.body());
    }

    /**
     * Authenticated package download (§2.6) into {@code target}. Verifies the downloaded
     * bytes against the server's {@code X-Package-Sha256} header; the caller separately
     * compares against the command's {@code sha256} param. Returns the header value
     * (empty when absent). The target file appears atomically (tmp + move) or not at all.
     */
    String downloadPackage(String packageId, Path target, long maxBytes)
            throws IOException, InterruptedException {
        return downloadPackage(packageId, target, maxBytes, Duration.ZERO);
    }

    /**
     * Same, with a wall-clock budget for the whole streaming body (§5.4 safety: downloads
     * are bounded by time AND size — the HTTP timeout only covers connect + headers, so a
     * server trickling bytes forever would otherwise pin the fleet thread indefinitely).
     * {@link Duration#ZERO} disables the budget (kept for the narrow existing callers).
     */
    String downloadPackage(String packageId, Path target, long maxBytes, Duration timeBudget)
            throws IOException, InterruptedException {
        long deadlineMillis = timeBudget.isZero()
                ? 0 : clockMillis.getAsLong() + timeBudget.toMillis();
        HttpRequest request = authenticatedGet("/v1/packages/" + packageId);
        HttpResponse<InputStream> response = http.send(request, HttpResponse.BodyHandlers.ofInputStream());
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            try (InputStream ignored = response.body()) {
                // drain quietly
            }
            throw new IOException("fleet package download failed with HTTP " + response.statusCode());
        }
        String declaredSha = response.headers().firstValue("X-Package-Sha256").orElse("");
        Path tmp = target.resolveSibling(target.getFileName() + ".part");
        try {
            long total = 0;
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (InputStream body = response.body(); var out = Files.newOutputStream(tmp)) {
                byte[] buffer = new byte[32 * 1024];
                for (int count; (count = body.read(buffer)) >= 0; ) {
                    total += count;
                    if (total > maxBytes) {
                        throw new IOException("fleet package exceeds the " + maxBytes + " byte limit");
                    }
                    if (deadlineMillis > 0 && clockMillis.getAsLong() > deadlineMillis) {
                        throw new IOException("fleet package download exceeded its time budget");
                    }
                    digest.update(buffer, 0, count);
                    out.write(buffer, 0, count);
                }
            }
            String actual = HexFormat.of().formatHex(digest.digest());
            if (!declaredSha.isBlank() && !declaredSha.trim().equalsIgnoreCase(actual)) {
                throw new IOException("fleet package does not match its X-Package-Sha256 header");
            }
            Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            return declaredSha.isBlank() ? actual : declaredSha.trim();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("JVM without SHA-256", e);
        } catch (IOException | RuntimeException e) {
            Files.deleteIfExists(tmp);
            throw e;
        }
    }

    private HttpRequest authenticatedGet(String pathWithQuery) throws IOException {
        requireAllowed(pathWithQuery);
        URI uri = URI.create(endpointBase + pathWithQuery);
        HttpRequest.Builder builder = HttpRequest.newBuilder(uri)
                .timeout(TIMEOUT)
                .GET();
        for (Map.Entry<String, String> header : FleetMac
                .headers(key, deviceId, clockMillis.getAsLong(), nonces.get(), "").entrySet()) {
            builder.header(header.getKey(), header.getValue());
        }
        return builder.build();
    }

    /** Same-origin enforcement for the fixed protocol paths (defense against config drift). */
    void requireAllowed(String pathWithQuery) throws IOException {
        FleetEgressPolicy.requireSameOrigin(endpointBase, endpointBase + pathWithQuery);
    }

    private static HttpResponse.BodyHandler<byte[]> boundedBytes(int maxBytes) {
        return response -> HttpResponse.BodySubscribers.mapping(
                HttpResponse.BodySubscribers.ofByteArray(),
                bytes -> {
                    if (bytes.length > maxBytes) {
                        throw new IllegalStateException("response exceeds " + maxBytes + " bytes");
                    }
                    return bytes;
                });
    }

    /**
     * Default-trust TLS wrapped with a leaf-certificate pin. A mismatch aborts the
     * handshake before any payload flows; the failure message names the pin check only.
     */
    /**
     * The pin decision, extracted for unit tests: {@code true} when the SHA-256 hex of the
     * leaf certificate encoding equals the configured pin (case-insensitive).
     */
    static boolean pinMatches(byte[] leafCertEncoded, String pinSha256Hex) {
        if (leafCertEncoded == null || pinSha256Hex == null || pinSha256Hex.isBlank()) {
            return false;
        }
        try {
            String actual = HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256").digest(leafCertEncoded));
            return actual.equalsIgnoreCase(pinSha256Hex.trim());
        } catch (NoSuchAlgorithmException e) {
            return false; // fail closed
        }
    }

    private static SSLContext pinnedContext(String pinSha256Hex) {
        TrustManagerFactory factory;
        try {
            factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            factory.init((java.security.KeyStore) null);
        } catch (Exception e) {
            throw new IllegalStateException("Cannot build the pinned TLS context", e);
        }
        X509TrustManager found = null;
        for (javax.net.ssl.TrustManager manager : factory.getTrustManagers()) {
            if (manager instanceof X509TrustManager x509) {
                found = x509;
                break;
            }
        }
        if (found == null) {
            throw new IllegalStateException("No X509 trust manager available for the pinned TLS context");
        }
        final X509TrustManager delegate = found;
        X509TrustManager pinned = new X509TrustManager() {
            @Override
            public void checkClientTrusted(X509Certificate[] chain, String authType)
                    throws CertificateException {
                delegate.checkClientTrusted(chain, authType);
            }

            @Override
            public void checkServerTrusted(X509Certificate[] chain, String authType)
                    throws CertificateException {
                delegate.checkServerTrusted(chain, authType);
                if (chain == null || chain.length == 0) {
                    throw new CertificateException(
                            "TLS pin mismatch: empty certificate chain");
                }
                try {
                    byte[] leaf = chain[0].getEncoded();
                    if (!pinMatches(leaf, pinSha256Hex)) {
                        throw new CertificateException("TLS pin mismatch: server certificate "
                                + "does not match the pinned fingerprint");
                    }
                } catch (CertificateEncodingException e) {
                    throw new CertificateException("TLS pin check failed", e);
                }
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return delegate.getAcceptedIssuers();
            }
        };
        try {
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(null, new javax.net.ssl.TrustManager[] {pinned}, new SecureRandom());
            return context;
        } catch (KeyManagementException | NoSuchAlgorithmException e) {
            throw new IllegalStateException("Cannot initialize the pinned TLS context", e);
        }
    }
}
