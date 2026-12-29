package fan.summer.fengyu.fleet;

import java.util.Locale;

/**
 * Immutable, fully resolved fleet-agent configuration (fleet-protocol.md §1/§2.1).
 *
 * <p>Resolution order — baked license values win when the recurring guard is enabled for
 * this build (delivered as a plain {@link FleetBakedIdentity} via the
 * {@link FleetBakedIdentityProvider} bridge); otherwise the
 * operator-supplied {@code fengyu.fleet.endpoint} + {@code FENGYU_FLEET_KEY} apply. When
 * neither source yields an endpoint AND a key, {@link #enabled()} is {@code false} and the
 * agent is fully inert: no threads, no network traffic.
 *
 * <p>{@code tlsPinSha256} is the optional SHA-256 hex fingerprint the terminal refuses to
 * connect past on an HTTPS endpoint (fail closed). A plain-HTTP endpoint is accepted only
 * when no pin is configured (current field state) and logged with a startup warning.
 */
public final class FleetConfig {

    /** The server's response {@code checkIntervalSeconds} may only move within this band. */
    static final int MIN_INTERVAL_SECONDS = 60;
    static final int MAX_INTERVAL_SECONDS = 86_400;

    private final String endpointBase;
    private final byte[] key;
    private final String deviceId;
    private final String machineCode;
    private final String tlsPinSha256;
    private final int checkIntervalSeconds;
    private final int sessionPollSeconds;
    private final String name;

    private FleetConfig(String endpointBase, byte[] key, String deviceId, String machineCode,
            String tlsPinSha256, int checkIntervalSeconds, int sessionPollSeconds, String name) {
        this.endpointBase = endpointBase == null ? "" : trimTrailingSlash(endpointBase.trim());
        this.key = key == null ? new byte[0] : key.clone();
        this.deviceId = deviceId == null ? "" : deviceId.trim();
        this.machineCode = machineCode == null ? "" : machineCode.trim();
        this.tlsPinSha256 = normalizeHex(tlsPinSha256);
        this.checkIntervalSeconds = clampInterval(checkIntervalSeconds);
        this.sessionPollSeconds = Math.max(1, sessionPollSeconds);
        this.name = name == null ? null : name.trim();
    }

    /**
     * Builds the configuration from baked + operator sources. {@code endpoint} and
     * {@code keyHex} are the operator overrides ({@code fengyu.fleet.endpoint} and
     * {@code FENGYU_FLEET_KEY}); they are used only when no guard-enabled build baked them.
     */
    public static FleetConfig of(String bakedEndpointBase, byte[] bakedKey, String bakedDeviceId,
            String bakedMachineCode, String endpoint, String keyHex, String tlsPinSha256,
            int checkIntervalSeconds, int sessionPollSeconds, String name) {
        String endpointBase = bakedEndpointBase == null || bakedEndpointBase.isBlank()
                ? endpoint : bakedEndpointBase;
        byte[] key;
        if (bakedKey != null && bakedKey.length > 0) {
            key = bakedKey;
        } else if (keyHex != null && !keyHex.isBlank()) {
            key = decodeHex(keyHex.trim());
        } else {
            key = new byte[0];
        }
        String deviceId = bakedDeviceId == null || bakedDeviceId.isBlank()
                ? "" : bakedDeviceId;
        return new FleetConfig(endpointBase, key, deviceId,
                bakedMachineCode == null ? "" : bakedMachineCode,
                tlsPinSha256, checkIntervalSeconds, sessionPollSeconds, name);
    }

    /** Whether the agent has everything it needs to talk to the cloud. */
    public boolean enabled() {
        return !endpointBase.isEmpty() && key.length > 0 && !deviceId.isEmpty();
    }

    /** Endpoint origin, no trailing slash (e.g. {@code https://fleet.example.com}). */
    public String endpointBase() {
        return endpointBase;
    }

    /** Protocol HMAC key; never logged, never serialized. */
    byte[] key() {
        return key.clone();
    }

    /** Stable per-install id (the license client id). */
    public String deviceId() {
        return deviceId;
    }

    /** Machine fingerprint (license machine code). */
    public String machineCode() {
        return machineCode;
    }

    /** Optional pinned server-certificate SHA-256 (hex, lowercase); empty = no pin. */
    public String tlsPinSha256() {
        return tlsPinSha256;
    }

    /** Configured check cadence in seconds (before any server override). */
    public int checkIntervalSeconds() {
        return checkIntervalSeconds;
    }

    /** Fast-poll cadence while a maintenance session is active. */
    public int sessionPollSeconds() {
        return sessionPollSeconds;
    }

    /** Operator-assigned terminal name; {@code null} lets the console manage it. */
    public String name() {
        return name;
    }

    static int clampInterval(int seconds) {
        return Math.max(MIN_INTERVAL_SECONDS, Math.min(MAX_INTERVAL_SECONDS, seconds));
    }

    private static String trimTrailingSlash(String value) {
        return value.endsWith("/") ? value.substring(0, value.length() - 1) : value;
    }

    private static String normalizeHex(String value) {
        if (value == null) {
            return "";
        }
        return value.trim().toLowerCase(Locale.ROOT);
    }

    private static byte[] decodeHex(String hex) {
        try {
            return java.util.HexFormat.of().parseHex(hex);
        } catch (RuntimeException e) {
            return new byte[0];
        }
    }
}
