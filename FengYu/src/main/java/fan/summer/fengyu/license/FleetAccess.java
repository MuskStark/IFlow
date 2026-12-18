package fan.summer.fengyu.license;

import fan.summer.fengyu.runtime.RuntimePaths;

import java.net.URI;

/**
 * Read-only bridge from the baked license constants to the fleet agent
 * ({@code fan.summer.fengyu.fleet}). The fleet protocol shares the license trust level:
 * same baked HMAC key, same endpoint origin — the check-in paths
 * ({@code /v1/checkin}, {@code /v1/logs}, {@code /v1/packages/{id}}) live on the same
 * server as {@code /v1/grant} without merging the two protocols (see
 * {@code license-server/docs/fleet-protocol.md} §2.7).
 *
 * <p>This class adds exactly one read-only surface over the existing sealed constants;
 * the license classes themselves (and the {@code /v1/grant} call path) are untouched.
 * When the build had no {@code FengYu/license-build.properties}, {@link #baked()} returns
 * {@code null} and the fleet agent stays inert unless an operator configures
 * {@code fengyu.fleet.endpoint} + {@code FENGYU_FLEET_KEY} explicitly.
 */
public final class FleetAccess {

    /** The baked values the fleet agent needs. {@code macKey} is defensively cloned. */
    public record Baked(String endpointBaseUrl, byte[] macKey, String deviceId, String machineCode) {}

    private FleetAccess() {}

    /**
     * The baked endpoint origin (scheme + host + port, path/query dropped), the protocol
     * HMAC key, the stable per-install client id ({@code deviceId} on the wire) and the
     * machine code — or {@code null} when the recurring guard is disabled for this build.
     */
    public static Baked baked() {
        if (!LicenseEndpoint.ENABLED) {
            return null;
        }
        byte[] key = LicenseEndpoint.macKey();
        if (key.length == 0) {
            return null;
        }
        return new Baked(originOf(LicenseEndpoint.endpointUrl()), key.clone(),
                LicenseIdentity.clientId(RuntimePaths.root()), MachineCode.compute());
    }

    /**
     * The stable per-installation id ({@code license.client-id}, fleet-protocol.md §1
     * deviceId) — shared by the guard and the fleet agent, so a device keeps one identity
     * across both protocols even on operator-configured (non-baked) deployments.
     */
    public static String deviceId(java.nio.file.Path runtimeRoot) {
        return LicenseIdentity.clientId(runtimeRoot);
    }

    /** The hardware machine code (机器码), the fleet protocol's {@code machineCode} field. */
    public static String machineCode() {
        return MachineCode.compute();
    }

    /** {@code https://host:port} form of an absolute URL; empty on any malformed input. */
    private static String originOf(String url) {
        try {
            URI uri = URI.create(url.trim());
            if (uri.getScheme() == null || uri.getHost() == null) {
                return "";
            }
            StringBuilder origin = new StringBuilder(uri.getScheme().toLowerCase(java.util.Locale.ROOT))
                    .append("://").append(uri.getHost());
            if (uri.getPort() != -1) {
                origin.append(':').append(uri.getPort());
            }
            return origin.toString();
        } catch (RuntimeException e) {
            return "";
        }
    }
}
