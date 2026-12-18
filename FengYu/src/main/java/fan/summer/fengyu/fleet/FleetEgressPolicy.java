package fan.summer.fengyu.fleet;

import java.io.IOException;
import java.net.URI;

/**
 * Outbound egress rule for every fleet request. The fleet endpoint is OPERATOR-configured
 * (or baked with the license constants) and may legitimately be plain HTTP on an intranet —
 * so instead of weakening {@link fan.summer.fengyu.store.UrlPolicy} globally, fleet traffic
 * gets one deliberate, narrow carve-out:
 *
 * <ul>
 *   <li>every fleet URL must be absolute HTTP(S) on EXACTLY the configured endpoint origin
 *       (scheme + host + port); a server response can therefore never redirect the agent
 *       onto an arbitrary host (the {@code HttpClient} never follows redirects anyway), and</li>
 *   <li>that one origin is exempt from UrlPolicy's private-network refusal — an intranet
 *       fleet server is the deployment this feature exists for.</li>
 * </ul>
 *
 * <p>All other outbound surfaces keep the strict UrlPolicy posture unchanged.
 */
final class FleetEgressPolicy {

    private FleetEgressPolicy() {}

    /** Throws when {@code target} is not a same-origin HTTP(S) child of {@code base}. */
    static void requireSameOrigin(String base, String target) throws IOException {
        URI baseUri;
        URI targetUri;
        try {
            baseUri = URI.create(base);
            targetUri = URI.create(target);
        } catch (RuntimeException e) {
            throw new IOException("Fleet URL is malformed", e);
        }
        if (!isHttp(baseUri.getScheme()) || !isHttp(targetUri.getScheme())) {
            throw new IOException("Fleet endpoint must use HTTP(S)");
        }
        String baseHost = baseUri.getHost();
        if (baseHost == null || targetUri.getHost() == null) {
            throw new IOException("Fleet endpoint must include a host");
        }
        if (!baseHost.equalsIgnoreCase(targetUri.getHost())
                || effectivePort(baseUri) != effectivePort(targetUri)
                || !baseUri.getScheme().equalsIgnoreCase(targetUri.getScheme())) {
            throw new IOException("Fleet request must stay on the configured endpoint origin");
        }
    }

    private static boolean isHttp(String scheme) {
        return "http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme);
    }

    private static int effectivePort(URI uri) {
        if (uri.getPort() != -1) {
            return uri.getPort();
        }
        return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }
}
