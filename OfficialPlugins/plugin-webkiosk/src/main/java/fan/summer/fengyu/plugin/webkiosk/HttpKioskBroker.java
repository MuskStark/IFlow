package fan.summer.fengyu.plugin.webkiosk;

import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.function.Supplier;

/**
 * The production {@link KioskBroker}: posts one JSON object per op to the backend's loopback kiosk
 * endpoint and parses the structured answer. JDK's built-in HTTP client, no extra dependency.
 *
 * <p>Wire contract (mirrors the host-side {@code plugin.kiosk} broker — {@code PluginKioskProtocol}
 * / {@code PluginKioskController}):
 * <pre>
 *   POST /api/plugin-runtime/{pluginId}/kiosk
 *   X-Kiosk-Token: &lt;per-plugin credential from FENGYU_KIOSK_BROKER_TOKEN&gt;
 *   {"method": "kiosk_open|kiosk_close|kiosk_status|kiosk_reload", "params": {...}}
 * </pre>
 * Business outcomes answer HTTP 200 with the envelope {@code {success, summary, code?, ...state}} —
 * {@code code} {@code DESKTOP_UNAVAILABLE} / {@code BRIDGE_UNAVAILABLE} mean no desktop shell is
 * attached; a success answer carries the kiosk snapshot ({@code state, url, title, loggedIn,
 * reloadCount, lastReloadReason, heapUsedMb, nodes, zoomFactor, lastError}). Auth/routing
 * failures use 401/404.
 *
 * <p>Endpoint and credential come from the worker environment (the host injects both into every
 * worker — see the host-side {@code PluginKioskProtocol}; these names must match it exactly):
 * <ul>
 *   <li>{@code FENGYU_KIOSK_BROKER_TOKEN} — the per-plugin broker credential; read lazily per
 *       request, sent only in the {@code X-Kiosk-Token} header, never logged and never part of
 *       an error message.</li>
 *   <li>{@code FENGYU_KIOSK_BROKER_URL} — optional full-endpoint override (tests / non-default
 *       deployments). When absent the endpoint is derived from the loopback: port from
 *       {@code FENGYU_PORT} when visible (default {@code 24056}), plugin id from
 *       {@code FENGYU_PLUGIN_ID} (default {@code fan.summer.webkiosk}).</li>
 * </ul>
 *
 * <p>Request payloads are never included in exception messages, so the login password cannot leak.
 */
final class HttpKioskBroker implements KioskBroker {

    static final String ENV_ENDPOINT = "FENGYU_KIOSK_BROKER_URL";
    /** MUST equal the host-side {@code PluginKioskProtocol.TOKEN_ENV} — drift here means 401s. */
    static final String ENV_TOKEN = "FENGYU_KIOSK_BROKER_TOKEN";
    static final String ENV_PORT = "FENGYU_PORT";
    static final String ENV_PLUGIN_ID = "FENGYU_PLUGIN_ID";
    static final String DEFAULT_HOST = "127.0.0.1";
    static final int DEFAULT_PORT = 24056;
    static final String DEFAULT_PLUGIN_ID = "fan.summer.webkiosk";

    /** Broker codes that mean "the desktop shell is not attached to this backend". */
    static final String CODE_DESKTOP_UNAVAILABLE = "DESKTOP_UNAVAILABLE";
    static final String CODE_BRIDGE_UNAVAILABLE = "BRIDGE_UNAVAILABLE";

    private static final int HTTP_UNAUTHORIZED = 401;
    private static final int HTTP_NOT_FOUND = 404;
    private static final int HTTP_SERVICE_UNAVAILABLE = 503;

    private static final Duration TIMEOUT = Duration.ofSeconds(10);

    private final URI endpoint;
    /** Lazily resolved broker credential; null = anonymous. Never logged. */
    private final Supplier<String> credential;
    private final HttpClient http;
    private final Gson gson = new Gson();

    HttpKioskBroker(URI endpoint, Supplier<String> credential) {
        this.endpoint = endpoint;
        this.credential = credential;
        this.http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
    }

    /** Production broker: endpoint + credential from the worker environment. */
    static HttpKioskBroker fromEnvironment() {
        return new HttpKioskBroker(endpointFromEnvironment(), credentialFromEnvironment());
    }

    static URI endpointFromEnvironment() {
        String configured = System.getenv(ENV_ENDPOINT);
        if (configured != null && !configured.isBlank()) {
            return URI.create(configured.trim());
        }
        return URI.create("http://" + DEFAULT_HOST + ":" + portFromEnvironment()
                + "/api/plugin-runtime/" + pluginIdFromEnvironment() + "/kiosk");
    }

    private static int portFromEnvironment() {
        String portEnv = System.getenv(ENV_PORT);
        if (portEnv != null && !portEnv.isBlank()) {
            try {
                return Integer.parseInt(portEnv.trim());
            } catch (NumberFormatException ignored) {
                // keep the default loopback port
            }
        }
        return DEFAULT_PORT;
    }

    private static String pluginIdFromEnvironment() {
        String id = System.getenv(ENV_PLUGIN_ID);
        return id == null || id.isBlank() ? DEFAULT_PLUGIN_ID : id.trim();
    }

    /** The supplier reads the env var on every use so a late provision is picked up. */
    static Supplier<String> credentialFromEnvironment() {
        return () -> {
            String token = System.getenv(ENV_TOKEN);
            return token == null || token.isBlank() ? null : token;
        };
    }

    @Override
    public KioskRuntime open(OpenRequest request) throws KioskBrokerException {
        JsonObject params = new JsonObject();
        params.addProperty("id", request.id());
        params.addProperty("url", request.url());
        OpenRequest.Limits limits = request.limits();
        JsonObject limitsJson = new JsonObject();
        limitsJson.addProperty("heapLimitMb", limits.heapLimitMb());
        limitsJson.addProperty("nodeLimit", limits.nodeLimit());
        limitsJson.addProperty("maxSessionMinutes", limits.maxSessionMinutes());
        limitsJson.addProperty("checkIntervalSeconds", limits.checkIntervalSeconds());
        limitsJson.addProperty("minReloadIntervalSeconds", limits.minReloadIntervalSeconds());
        params.add("limits", limitsJson);
        params.addProperty("autoRelaunch", request.autoRelaunch());
        if (request.login() != null) {
            OpenRequest.Login login = request.login();
            JsonObject loginJson = new JsonObject();
            loginJson.addProperty("enabled", login.enabled());
            loginJson.addProperty("username", login.username());
            loginJson.addProperty("password", login.password());
            loginJson.addProperty("userSelector", login.userSelector());
            loginJson.addProperty("passwordSelector", login.passwordSelector());
            loginJson.addProperty("submitSelector", login.submitSelector());
            loginJson.addProperty("urlPattern", login.urlPattern());
            params.add("login", loginJson);
        }
        return post("kiosk_open", params);
    }

    @Override
    public KioskRuntime close(String id) throws KioskBrokerException {
        return post("kiosk_close", idPayload(id));
    }

    @Override
    public KioskRuntime status(String id) throws KioskBrokerException {
        return post("kiosk_status", idPayload(id));
    }

    @Override
    public KioskRuntime reload(String id, String reason) throws KioskBrokerException {
        JsonObject payload = idPayload(id);
        payload.addProperty("reason", reason == null || reason.isBlank() ? "manual" : reason.trim());
        return post("kiosk_reload", payload);
    }

    private static JsonObject idPayload(String id) {
        JsonObject payload = new JsonObject();
        payload.addProperty("id", id);
        return payload;
    }

    /** One op round trip: POST the envelope, map transport/HTTP/answer failures, parse the state. */
    private KioskRuntime post(String method, JsonObject params) throws KioskBrokerException {
        JsonObject body = new JsonObject();
        body.addProperty("method", method);
        body.add("params", params);

        HttpRequest.Builder request = HttpRequest.newBuilder(endpoint)
                .timeout(TIMEOUT)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(gson.toJson(body), StandardCharsets.UTF_8));
        String token = credential.get();
        if (token != null) {
            request.header("X-Kiosk-Token", token);
        }

        HttpResponse<String> response;
        try {
            response = http.send(request.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        } catch (IOException unreachable) {
            // Nothing answered on the loopback: the app runs without the desktop shell attached.
            throw new KioskBrokerException("kiosk broker unreachable for " + method, unreachable, true);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new KioskBrokerException("kiosk broker call interrupted: " + method, interrupted, false);
        }

        int status = response.statusCode();
        if (status == HTTP_UNAUTHORIZED) {
            throw new KioskBrokerException("kiosk broker rejected the credential for " + method, false);
        }
        if (status == HTTP_NOT_FOUND) {
            throw new KioskBrokerException("kiosk broker reports the plugin unavailable (HTTP 404)", false);
        }
        if (status == HTTP_SERVICE_UNAVAILABLE) {
            throw new KioskBrokerException("no desktop shell attached to the backend (HTTP 503)", true);
        }
        if (status < 200 || status >= 300) {
            throw new KioskBrokerException("kiosk broker returned HTTP " + status + " for " + method, false);
        }

        return parseAnswer(method, response.body());
    }

    /**
     * Parses the broker envelope: {@code success:false} with a {@code code} distinguishes the
     * desktop-shell-missing case from other broker failures; otherwise the body carries the
     * kiosk state alongside {@code success}/{@code summary}.
     */
    private static KioskRuntime parseAnswer(String method, String body) throws KioskBrokerException {
        JsonObject json;
        try {
            JsonElement parsed = JsonParser.parseString(body);
            if (!parsed.isJsonObject()) {
                throw new JsonParseException("not a JSON object");
            }
            json = parsed.getAsJsonObject();
        } catch (JsonParseException malformed) {
            throw new KioskBrokerException("kiosk broker sent an unreadable answer for " + method, malformed, false);
        }
        boolean success = !json.has("success") || json.get("success").getAsBoolean();
        if (!success) {
            String code = stringOr(json, "code", "UNKNOWN");
            if (CODE_DESKTOP_UNAVAILABLE.equals(code) || CODE_BRIDGE_UNAVAILABLE.equals(code)) {
                throw new KioskBrokerException("no desktop shell attached to the backend (" + code + ")", true);
            }
            throw new KioskBrokerException("kiosk broker rejected " + method + ": " + stringOr(json, "summary", code), false);
        }
        return new KioskRuntime(
                true,
                stringOr(json, "state", KioskRuntime.STATE_STOPPED),
                stringOrNull(json, "url"),
                stringOrNull(json, "title"),
                stringOr(json, "loggedIn", KioskRuntime.LOGGED_IN_UNKNOWN),
                numberOr(json, "reloadCount", 0L),
                stringOrNull(json, "lastReloadReason"),
                (int) numberOr(json, "heapUsedMb", 0L),
                numberOr(json, "nodes", 0L),
                doubleOr(json, "zoomFactor", 1.0),
                stringOrNull(json, "lastError"));
    }

    private static String stringOr(JsonObject json, String member, String fallback) {
        String value = stringOrNull(json, member);
        return value == null ? fallback : value;
    }

    private static String stringOrNull(JsonObject json, String member) {
        if (!json.has(member) || json.get(member).isJsonNull()) {
            return null;
        }
        String value = json.get(member).getAsString();
        return value.isBlank() ? null : value;
    }

    private static long numberOr(JsonObject json, String member, long fallback) {
        if (!json.has(member) || json.get(member).isJsonNull()) {
            return fallback;
        }
        try {
            return json.get(member).getAsLong();
        } catch (NumberFormatException malformed) {
            return fallback;
        }
    }

    /** Fractional fields (the additive zoom factor) parse defensively like the counters. */
    private static double doubleOr(JsonObject json, String member, double fallback) {
        if (!json.has(member) || json.get(member).isJsonNull()) {
            return fallback;
        }
        try {
            return json.get(member).getAsDouble();
        } catch (NumberFormatException malformed) {
            return fallback;
        }
    }
}
