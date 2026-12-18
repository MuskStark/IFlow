package fan.summer.fengyu.fleet;

import java.util.Map;

/**
 * Extension point for the two fleet commands that need the DESKTOP SHELL
 * ({@code app.restart}, {@code update.apply} — fleet-protocol.md §2.3). The backend has no
 * backend→shell channel today: the only existing path is the plugin kiosk bridge
 * ({@code BrowserBridgeClient}), which is scoped to kiosk ops, and the plugin worker stdio
 * channel, which is per-plugin request/response. Neither can carry "restart the app" or
 * "apply the pending update" safely.
 *
 * <p><b>Coordinator note:</b> to make these two commands real, add a small channel in the
 * Electron main process (e.g. extend the browser-bridge HTTP surface with
 * {@code app_restart}/{@code app_update} ops, or a dedicated loopback port + token like the
 * kiosk broker), then register an implementation of this interface as a Spring bean — the
 * fleet agent looks it up via {@code ObjectProvider} and delegates; without a bean the
 * agent acks {@code error:"unsupported-by-shell"} (restart) and
 * {@code error:"manual-required"} on system installs / {@code error:"unsupported-by-shell"}
 * on portable installs (update).
 */
public interface FleetShellBridge {

    /**
     * Relaunches the whole application (shell-driven). Returns {@code null} on success or a
     * short error code (e.g. {@code "restart-refused"}); the code becomes the ack {@code error}.
     */
    String restartApp();

    /**
     * Starts a shell-supported app update for portable/user-dir installs
     * ({@code params}: {@code target}, {@code version}). Returns {@code null} when the
     * update was started, else a short error code.
     */
    String applyUpdate(Map<String, Object> params);
}
