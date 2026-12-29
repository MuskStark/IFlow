package fan.summer.fengyu.fleet;

import java.nio.file.Path;

/**
 * Plain-side bridge the fleet agent uses to read the license subsystem's baked constants
 * and local identity — WITHOUT naming any license-package class (see
 * {@link FleetBakedIdentity} for why plain code must never do that on sealed builds).
 *
 * <p>Implementations live on the license side of the vault boundary:
 * {@code fan.summer.fengyu.license.FleetAccessBridge} is component-scanned on unsealed
 * builds and registered by {@code Bootstrap} from the encrypted vault on sealed ones. APP
 * mode therefore always has exactly one bean of this type wherever a {@link FleetAgent}
 * can be created; the provider itself stays optional in the constructor signature so tests
 * and unusual deployments can pass none.
 */
public interface FleetBakedIdentityProvider {

    /**
     * The baked endpoint origin + protocol key + identity this build shipped with, or
     * {@code null} when the recurring guard is disabled for this build (agent inert unless
     * an operator configures {@code fengyu.fleet.endpoint} + {@code FENGYU_FLEET_KEY}).
     */
    FleetBakedIdentity baked();

    /**
     * The local-only identity (device id from the runtime root's {@code license.client-id}
     * file, hardware machine code) computed WITHOUT baked constants — the fallback the
     * agent reports when an operator configures a fleet endpoint on a guard-disabled
     * build. Never {@code null}; fields are empty only if computation failed.
     */
    FleetBakedIdentity fallbackIdentity(Path runtimeRoot);
}
