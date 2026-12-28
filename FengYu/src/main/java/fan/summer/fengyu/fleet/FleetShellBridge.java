package fan.summer.fengyu.fleet;

import java.nio.file.Path;

/**
 * Extension point for the two fleet commands that need the DESKTOP SHELL
 * ({@code app.restart}, {@code update.apply} — fleet-protocol.md §5.4/§5.5). The
 * production implementation ({@link BrowserFleetShellBridge}) is registered only when the
 * Electron browser-bridge env ({@code FENGYU_BROWSER_BRIDGE_PORT/TOKEN}) is present — i.e.
 * the backend runs as the desktop sidecar. In plain {@code java -jar} mode no bean exists
 * and the agent acks {@code error:"unsupported-by-shell"} for these commands.
 *
 * <p>Both methods map the bridge envelope {@code {success, summary}} to outcomes:
 * {@code null} on acceptance (the shell armed the job), else a short error code that
 * becomes the ack {@code error} — {@code "manual-required"} when the shell reports an
 * unsupported install type, {@code "unsupported-by-shell"} when the bridge itself is
 * unreachable, {@code "failed"} for any other refusal.
 */
public interface FleetShellBridge {

    /**
     * Relaunches the whole application through the shell's {@code app_restart} op
     * (§5.5: graceful quit + relaunch of the same executable). Returns {@code null} on
     * acceptance or a short error code (the ack {@code error}).
     */
    String restart();

    /**
     * Hands a verified app update archive to the shell's {@code app_update_apply} op
     * (§5.5: {@code filePath} must be an absolute path under the backend runtime root's
     * {@code fleet/downloads/} directory — the shell rejects anything else — and the shell
     * re-verifies {@code sha256} before arming the portable update apply pipeline).
     * Returns {@code null} when the job was armed, else a short error code.
     */
    String applyUpdate(Path filePath, String sha256, String version);
}
