package fan.summer.fengyu.plugin.kiosk;

import java.util.Set;

/**
 * Host-side contract for the plugin kiosk broker: the loopback REST surface a plugin Worker
 * uses to drive the desktop shell's kiosk window for its own plugin id.
 *
 * <p>Workers are separate OS processes with a strict env allowlist and never receive the
 * launch token or the Electron bridge token. Instead the host injects a per-plugin scoped
 * credential ({@link #TOKEN_ENV}) plus the broker endpoint ({@link #ENDPOINT_ENV}) into the
 * worker environment, and the broker enforces that the kiosk {@code id} always equals the
 * calling plugin's id — one plugin can never control another plugin's kiosk. Mirrors
 * {@code fan.summer.fengyu.plugin.runtime.PluginWorkerProtocol} (which deliberately lives in
 * the host, not the Worker SDK).
 */
public final class PluginKioskProtocol {
    /** Scoped credential env var injected into a plugin worker's environment. */
    public static final String TOKEN_ENV = "FENGYU_KIOSK_BROKER_TOKEN";
    /** Full broker endpoint URL env var injected alongside {@link #TOKEN_ENV}. */
    public static final String ENDPOINT_ENV = "FENGYU_KIOSK_BROKER_URL";
    /** Header a plugin worker must present on {@code POST /api/plugin-runtime/{id}/kiosk}. */
    public static final String TOKEN_HEADER = "X-Kiosk-Token";
    /** The backend's default loopback port (mirrors {@code HeadlessLauncher.DEFAULT_PORT}). */
    public static final int DEFAULT_PORT = 24056;

    /**
     * The generic op family the broker ever forwards to the Electron bridge (fixed contract).
     * {@code kiosk_eval} and {@code kiosk_inject} are privileged — the broker forwards them
     * only for official plugins, and a {@code kiosk_open} with a non-empty {@code inject}
     * array is privileged for the same reason (see {@code PluginKioskService}); everything
     * else is available to any installed plugin for its own kiosk.
     */
    public static final Set<String> METHODS = Set.of(
            "kiosk_open", "kiosk_close", "kiosk_status", "kiosk_reload",
            "kiosk_navigate", "kiosk_eval", "kiosk_inject", "kiosk_remove_inject", "kiosk_set_zoom");

    private PluginKioskProtocol() {}
}
