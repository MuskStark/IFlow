package fan.summer.fengyu.license;

import fan.summer.fengyu.fleet.FleetBakedIdentity;
import fan.summer.fengyu.fleet.FleetBakedIdentityProvider;
import org.springframework.stereotype.Component;

import java.nio.file.Path;

/**
 * License-side adapter that exposes the baked fleet constants to the fleet agent through
 * the PLAIN {@link FleetBakedIdentityProvider} interface.
 *
 * <p>The indirection exists for sealed builds: every license-package class except the
 * vault bootstrappers is encrypted into {@code META-INF/fengyu/license.bin}, so plain
 * code (the whole {@code fleet} package) must never NAME a license class — not in
 * bytecode, not even in a constructor signature, or bean creation dies with
 * {@code NoClassDefFoundError} (the 4.0.8/4.0.9 sealed-portable startup failure). This
 * class keeps the license references inside the vault: on unsealed builds the component
 * scan registers it directly; on sealed builds {@code Bootstrap} registers it from the
 * decrypted vault into the APP-mode context, and the JVM resolves the plain interface
 * through the vault class loader's parent delegation.
 */
@Component
public class FleetAccessBridge implements FleetBakedIdentityProvider {

    /** Production constructor — Spring instantiates this bean in APP mode. */
    public FleetAccessBridge() {
    }

    @Override
    public FleetBakedIdentity baked() {
        FleetAccess.Baked baked = FleetAccess.baked();
        if (baked == null) {
            return null;
        }
        return new FleetBakedIdentity(baked.endpointBaseUrl(), baked.macKey(),
                baked.deviceId(), baked.machineCode());
    }

    @Override
    public FleetBakedIdentity fallbackIdentity(Path runtimeRoot) {
        return new FleetBakedIdentity("", new byte[0],
                FleetAccess.deviceId(runtimeRoot), FleetAccess.machineCode());
    }
}
