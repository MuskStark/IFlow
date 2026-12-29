package fan.summer.fengyu.fleet;

import java.util.Arrays;

/**
 * The baked fleet identity a build may carry from the license subsystem (endpoint origin,
 * protocol HMAC key, device id, machine code) — the fleet-side, PLAIN copy of the values
 * {@code fan.summer.fengyu.license.FleetAccess.Baked} holds.
 *
 * <p>This type exists so plain code never references license-package classes: on sealed
 * builds every {@code fan.summer.fengyu.license} class except the vault bootstrappers is
 * encrypted into {@code META-INF/fengyu/license.bin}, and a plain class that even only
 * NAMES such a class in a constructor signature fails to link with
 * {@code NoClassDefFoundError} at bean creation. The vault-side
 * {@code FleetAccessBridge} adapts the baked constants into this plain record, and
 * {@link FleetAgent} consumes it exclusively through the plain
 * {@link FleetBakedIdentityProvider} interface.
 *
 * @param endpointBaseUrl baked endpoint origin ({@code scheme://host[:port]}, no path),
 *                        empty when the build has none
 * @param macKey          protocol HMAC key (defensively cloned here), empty when absent
 * @param deviceId        stable per-installation id on the wire, empty when absent
 * @param machineCode     hardware machine code (机器码), empty when absent
 */
public record FleetBakedIdentity(String endpointBaseUrl, byte[] macKey, String deviceId, String machineCode) {

    public FleetBakedIdentity {
        endpointBaseUrl = endpointBaseUrl == null ? "" : endpointBaseUrl.trim();
        macKey = macKey == null ? new byte[0] : macKey.clone();
        deviceId = deviceId == null ? "" : deviceId.trim();
        machineCode = machineCode == null ? "" : machineCode.trim();
    }

    /** An identity with every field empty — the "no baked constants" value. */
    public static FleetBakedIdentity empty() {
        return new FleetBakedIdentity("", new byte[0], "", "");
    }

    /** Defensive copy on every read — callers cannot mutate the held key bytes. */
    @Override
    public byte[] macKey() {
        return macKey.clone();
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof FleetBakedIdentity(String e, byte[] k, String d, String m)
                && endpointBaseUrl.equals(e)
                && Arrays.equals(macKey, k)
                && deviceId.equals(d)
                && machineCode.equals(m);
    }

    @Override
    public int hashCode() {
        int result = endpointBaseUrl.hashCode();
        result = 31 * result + Arrays.hashCode(macKey);
        result = 31 * result + deviceId.hashCode();
        result = 31 * result + machineCode.hashCode();
        return result;
    }
}
