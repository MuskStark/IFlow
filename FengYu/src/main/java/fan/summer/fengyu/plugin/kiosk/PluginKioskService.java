package fan.summer.fengyu.plugin.kiosk;

import fan.summer.fengyu.ai.tools.BrowserBridgeClient;
import fan.summer.fengyu.ai.tools.BrowserBridgeUnavailableException;
import fan.summer.fengyu.plugin.market.PluginManifest;
import fan.summer.fengyu.plugin.market.PluginPackageService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Predicate;

/**
 * The plugin kiosk broker: lets an installed plugin's out-of-process Worker drive the desktop
 * shell's kiosk window for its own plugin id, forwarding exactly the generic
 * {@link PluginKioskProtocol#METHODS} op family to the Electron browser bridge. The bridge
 * token never leaves the backend.
 *
 * <p><b>Hard rules enforced here regardless of transport</b> (see {@link PluginKioskProtocol}):
 *
 * <ul>
 *   <li>The kiosk {@code id} is ALWAYS forced to the calling plugin's id. Any {@code id} in the
 *       params is ignored/overridden — one plugin can never control another plugin's kiosk.</li>
 *   <li>Only the methods in {@link PluginKioskProtocol#METHODS} are forwarded; anything else
 *       returns a structured error without touching the bridge.</li>
 *   <li>{@code kiosk_eval} and {@code kiosk_inject} are PRIVILEGED: they run arbitrary script
 *       content in the kiosk page, so they are forwarded only when the calling plugin's
 *       installed record says it is OFFICIAL ({@link PluginManifest#official()} — host-trusted
 *       installs only, never self-declared by an uploaded/marketplace package). Everyone else
 *       gets an in-band {@code FORBIDDEN} and nothing reaches the bridge. The same rule covers
 *       a {@code kiosk_open} whose params carry a non-empty {@code inject} array — those
 *       scripts run on every page load, i.e. a batched {@code kiosk_inject}.</li>
 *   <li>{@code kiosk_open}/{@code kiosk_navigate} params pass through, but {@code url} must be
 *       an absolute http(s) URL — the kiosk window is a display surface for web dashboards,
 *       not a file/protocol launcher.</li>
 *   <li>When the bridge is unavailable (backend started without the desktop shell), every call
 *       returns a structured {@code DESKTOP_UNAVAILABLE} result instead of throwing — the
 *       plugin surfaces "only available in the desktop app" from the {@code code}.</li>
 *   <li>Secrets and payloads never leak: parameter values (notably {@code login.password},
 *       injection css/script and eval scripts) are never logged (param KEYS only), and any
 *       {@code password} key is masked in the forwarded bridge response before it reaches the
 *       worker or this class's log calls. The shell never echoes injection/eval script
 *       content back, and {@code kiosk_status.inject} carries names only.</li>
 * </ul>
 *
 * <p>Every response follows the bridge's envelope convention: {@code success}, {@code summary},
 * plus a broker {@code code} on failures ({@code DESKTOP_UNAVAILABLE}, {@code INVALID_METHOD},
 * {@code INVALID_PARAMS}, {@code FORBIDDEN}, {@code BRIDGE_UNAVAILABLE}) — HTTP semantics are
 * the controller's concern; this service always returns a body, never an exception with a
 * stack trace.
 */
@Service
public class PluginKioskService {
    private static final Logger log = LoggerFactory.getLogger(PluginKioskService.class);

    /**
     * Per-call bridge timeout. Kiosk ops are window lifecycle actions (spawn/launch a page);
     * 60s covers a cold Electron window creation with a slow first navigation without letting
     * a wedged bridge pin the caller forever.
     */
    static final int BRIDGE_TIMEOUT_SECONDS = 60;
    /** Masked in place of any {@code password} key, in responses and nowhere else. */
    static final String PASSWORD_MASK = "[redacted]";

    /** The privileged ops: arbitrary script execution in the kiosk page, official plugins only. */
    private static final Set<String> PRIVILEGED_METHODS = Set.of("kiosk_eval", "kiosk_inject");

    private final BrowserBridgeClient bridge;
    /** true when the named plugin's installed record is an official (host-trusted) package. */
    private final Predicate<String> officialPlugins;

    /**
     * Production constructor: bridge resolved from the Electron-injected env (or null),
     * officialness read from the plugin registry's installed manifests
     * ({@link PluginManifest#official()}, see {@code PluginPackageService.find}).
     */
    @org.springframework.beans.factory.annotation.Autowired
    public PluginKioskService(PluginPackageService packages) {
        this(BrowserBridgeClient.fromEnvOrNull(), packages == null ? id -> false
                : id -> packages.find(id).map(PluginManifest::official).orElse(false));
    }

    /** Test constructor without a registry: no plugin counts as official. */
    PluginKioskService(BrowserBridgeClient bridge) {
        this(bridge, id -> false);
    }

    /** Test/injection constructor. A {@code null} bridge means the desktop shell is absent. */
    PluginKioskService(BrowserBridgeClient bridge, Predicate<String> officialPlugins) {
        this.bridge = bridge;
        this.officialPlugins = officialPlugins;
    }

    /**
     * Handle one brokered kiosk call. {@code pluginId} is the authenticated caller's id (the
     * controller verified the scoped credential); it becomes the forced kiosk {@code id}.
     * Never throws for business conditions — always a structured envelope.
     */
    public Map<String, Object> invoke(String pluginId, String method, Map<String, Object> params) {
        if (method == null || !PluginKioskProtocol.METHODS.contains(method)) {
            return failure("INVALID_METHOD", "Unsupported kiosk method. Allowed: "
                    + sortedMethods());
        }
        Map<String, Object> clean = params == null ? Map.of() : params;
        // Authorization before availability: a non-official plugin gets FORBIDDEN for the
        // privileged ops even when no desktop shell is attached — and nothing is forwarded.
        if (requiresOfficial(method, clean) && !officialPlugins.test(pluginId)) {
            log.info("Plugin {} kiosk invoke -> {} denied (privileged op, non-official plugin)",
                    pluginId, method);
            return failure("FORBIDDEN",
                    method + " is restricted to official plugins (it runs script content in "
                            + "the kiosk page)");
        }
        if (!bridgeAvailable()) {
            // Structured, identifiable degradation — the plugin maps this to
            // "only available in the desktop app" instead of showing a stack trace.
            return failure("DESKTOP_UNAVAILABLE",
                    "Kiosk windows are only available in the desktop app (the backend was "
                            + "started without the Electron shell)");
        }
        if ("kiosk_open".equals(method) || "kiosk_navigate".equals(method)) {
            String invalidUrl = urlProblem(clean.get("url"));
            if (invalidUrl != null) return failure("INVALID_PARAMS", invalidUrl);
        }
        // Force the kiosk identity to the calling plugin: copy params (they may be an immutable
        // Map.of()) and overwrite whatever id the caller supplied.
        Map<String, Object> forwarded = new LinkedHashMap<>(clean);
        forwarded.put("id", pluginId);
        log.info("Plugin {} kiosk invoke -> {}{}", pluginId, method, paramKeys(clean));
        try {
            Map<String, Object> result = bridge.invoke(method, forwarded, BRIDGE_TIMEOUT_SECONDS);
            Map<String, Object> safe = maskPasswords(result);
            log.info("Plugin {} kiosk <- {} success={}", pluginId, method, safe.get("success"));
            return safe;
        } catch (BrowserBridgeUnavailableException e) {
            // Transport failure. Log the failure TYPE only: bridge error text can echo response
            // bytes (e.g. parse-failure excerpts), which must never capture a login password.
            log.warn("Plugin {} kiosk <- {} failed ({})", pluginId, method,
                    e.getClass().getSimpleName());
            return failure("BRIDGE_UNAVAILABLE",
                    "Desktop kiosk bridge could not be reached; try again shortly");
        }
    }

    private boolean bridgeAvailable() {
        return bridge != null;
    }

    /**
     * True when this call runs script content in the kiosk page and is therefore official-only:
     * the {@code kiosk_eval}/{@code kiosk_inject} ops always, and {@code kiosk_open} WHEN its
     * params carry a non-empty {@code inject} array — the shell installs those scripts on every
     * page load, so an {@code kiosk_open.inject} is exactly a batched {@code kiosk_inject} and
     * must not smuggle the privilege past the method-name gate. A non-official caller gets an
     * in-band {@code FORBIDDEN} and NOTHING is forwarded.
     */
    private boolean requiresOfficial(String method, Map<String, Object> params) {
        if (PRIVILEGED_METHODS.contains(method)) return true;
        if (!"kiosk_open".equals(method)) return false;
        Object inject = params.get("inject");
        return inject instanceof Collection<?> items && !items.isEmpty();
    }

    /** {@code null} when the url is an acceptable absolute http(s) URL, else the reason. */
    static String urlProblem(Object url) {
        if (!(url instanceof String value) || value.isBlank()) {
            return "kiosk_open/kiosk_navigate require a url parameter (absolute http(s) URL)";
        }
        URI uri;
        try {
            uri = URI.create(value.trim());
        } catch (IllegalArgumentException malformed) {
            return "kiosk_open/kiosk_navigate url must be an absolute http(s) URL";
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(java.util.Locale.ROOT);
        if (!uri.isAbsolute() || !(scheme.equals("http") || scheme.equals("https"))) {
            return "kiosk_open/kiosk_navigate url must be an absolute http(s) URL";
        }
        return null;
    }

    /**
     * Deep copy of the bridge response with every {@code password} key masked. The desktop side
     * is a separate codebase and may echo configuration back (including a login block); masking
     * at the broker guarantees the credential never reaches the worker response channel or any
     * log of it, independent of Electron's own hygiene.
     */
    @SuppressWarnings("unchecked")
    static Map<String, Object> maskPasswords(Map<String, Object> value) {
        return (Map<String, Object>) maskValue(value);
    }

    private static Object maskValue(Object value) {
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> out = new LinkedHashMap<>();
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if ("password".equalsIgnoreCase(String.valueOf(entry.getKey()))) {
                    out.put(String.valueOf(entry.getKey()), PASSWORD_MASK);
                } else {
                    out.put(String.valueOf(entry.getKey()), maskValue(entry.getValue()));
                }
            }
            return out;
        }
        if (value instanceof List<?> list) {
            List<Object> out = new ArrayList<>(list.size());
            for (Object item : list) out.add(maskValue(item));
            return out;
        }
        return value;
    }

    /** Structured broker failure: identifiable {@code code} + human {@code summary}. */
    private static Map<String, Object> failure(String code, String summary) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("success", false);
        result.put("code", code);
        result.put("summary", summary);
        return result;
    }

    private static String sortedMethods() {
        List<String> methods = new ArrayList<>(PluginKioskProtocol.METHODS);
        java.util.Collections.sort(methods);
        return methods.toString();
    }

    /**
     * One-line, leak-safe shape of the raw params for logs: KEYS only, never values — a value
     * can be the kiosk login password. Mirrors {@code PluginProcessManager.paramKeys}.
     */
    private static String paramKeys(Map<String, Object> params) {
        if (params == null || params.isEmpty()) return "";
        return " keys=" + params.keySet();
    }
}
