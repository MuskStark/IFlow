package fan.summer.fengyu.fleet;

import fan.summer.fengyu.ai.tools.BrowserBridgeClient;
import fan.summer.fengyu.ai.tools.BrowserBridgeUnavailableException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Condition;
import org.springframework.context.annotation.ConditionContext;
import org.springframework.core.type.AnnotatedTypeMetadata;
import org.springframework.stereotype.Component;

import java.nio.file.Path;
import java.util.Locale;
import java.util.Map;

/**
 * The desktop-shell {@link FleetShellBridge}: routes {@code app_restart} /
 * {@code app_update_apply} (fleet-protocol.md §5.5) through the Electron browser bridge the
 * backend already holds a client for ({@link BrowserBridgeClient}, loopback
 * {@code POST /invoke} with the {@code X-Browser-Token} header).
 *
 * <p>Registered ONLY when the bridge env is present ({@code FENGYU_BROWSER_BRIDGE_PORT}
 * and {@code FENGYU_BROWSER_BRIDGE_TOKEN}, set by the Electron main process before the JVM
 * spawn). In plain {@code java -jar} mode the bean is absent, so the fleet agent acks
 * {@code error:"unsupported-by-shell"} for shell-dependent commands instead of failing at
 * runtime.
 *
 * <p>Envelope mapping (§5.5: the shell answers the usual bridge envelope
 * {@code {success, summary}}): {@code success:true} → acceptance ({@code null});
 * {@code success:false} with an unsupported-install-type summary → {@code "manual-required"}
 * (the shell owns the final install-shape decision — deb/NSIS/AppImage answer this way);
 * a busy-latch refusal on {@code app_update_apply} ("shell busy: …") → {@code "shell-busy"}
 * (§5.4: "an update is already in progress" — the shell latch also covers a MANUAL update
 * the backend's own flag cannot see); any other refusal → {@code "failed"}. An unreachable
 * bridge → {@code "unsupported-by-shell"}; a bridge TIMEOUT after the request was sent →
 * {@code "shell-busy"} (the job state is unknown — the shell may still complete it; the
 * caller must not delete the archive). Only ids/versions/summary codes are logged —
 * never file contents or signature material.
 */
@Component
@org.springframework.context.annotation.Conditional(BrowserFleetShellBridge.BridgeEnvPresent.class)
public class BrowserFleetShellBridge implements FleetShellBridge {

    private static final Logger log = LoggerFactory.getLogger(BrowserFleetShellBridge.class);

    /**
     * Time ceiling for one bridge round trip; the ops answer as soon as the job is armed.
     * The apply ceiling must cover the shell's SYNCHRONOUS verify+extract of a ~450 MB
     * portable zip (tar extraction before the ack) plus any in-flight bridge op ahead of
     * it in the serialized queue — 60 s timed out on exactly that, acking a failure while
     * the shell went on to update itself.
     */
    private static final int RESTART_TIMEOUT_SECONDS = 30;
    private static final int APPLY_TIMEOUT_SECONDS = 600;

    private final BrowserBridgeClient bridge;

    /** Production constructor — requires the bridge env (guaranteed by {@link BridgeEnvPresent}). */
    public BrowserFleetShellBridge() {
        this(BrowserBridgeClient.fromEnv());
    }

    /** Test seam: inject a client pointed at a fake bridge. */
    BrowserFleetShellBridge(BrowserBridgeClient bridge) {
        this.bridge = bridge;
    }

    /** Matches only when the Electron shell exported its browser-bridge endpoint. */
    static final class BridgeEnvPresent implements Condition {
        @Override
        public boolean matches(ConditionContext context, AnnotatedTypeMetadata metadata) {
            String port = System.getenv("FENGYU_BROWSER_BRIDGE_PORT");
            String token = System.getenv("FENGYU_BROWSER_BRIDGE_TOKEN");
            return port != null && !port.isBlank() && token != null && !token.isBlank();
        }
    }

    @Override
    public String restart() {
        try {
            Map<String, Object> envelope = bridge.invoke("app_restart",
                    Map.of("reason", "fleet"), RESTART_TIMEOUT_SECONDS);
            return outcome(envelope, "app_restart");
        } catch (BrowserBridgeUnavailableException unavailable) {
            if (timedOut(unavailable)) {
                // The request reached the bridge and the answer did not come back in time:
                // the shell may be mid-restart. Non-committal, NOT unsupported-by-shell.
                log.info("Fleet app_restart timed out waiting for the shell");
                return "shell-busy";
            }
            log.info("Fleet app_restart unavailable: the browser bridge did not answer");
            return "unsupported-by-shell";
        }
    }

    @Override
    public String applyUpdate(Path filePath, String sha256, String version) {
        Map<String, Object> params = new java.util.LinkedHashMap<>();
        params.put("filePath", filePath.toAbsolutePath().toString());
        params.put("sha256", sha256);
        params.put("version", version);
        params.put("kind", "portable-zip");
        try {
            Map<String, Object> envelope = bridge.invoke("app_update_apply", params,
                    APPLY_TIMEOUT_SECONDS);
            return applyOutcome(envelope);
        } catch (BrowserBridgeUnavailableException unavailable) {
            if (timedOut(unavailable)) {
                // The request was SENT and the shell did not answer in time: it may still
                // be verifying/extracting and could go on to update itself. shell-busy is
                // the §5.4 non-committal answer; the caller must NOT delete the archive.
                log.info("Fleet app_update_apply timed out waiting for the shell "
                        + "(target version {}); the job state is unknown", version);
                return "shell-busy";
            }
            log.info("Fleet app_update_apply unavailable: the browser bridge did not answer "
                    + "(target version {})", version);
            return "unsupported-by-shell";
        }
    }

    /** True when the transport failure was a REQUEST/RESPONSE timeout (not connect refusal). */
    private static boolean timedOut(Throwable failure) {
        for (Throwable cause = failure; cause != null; cause = cause.getCause()) {
            if (cause instanceof java.net.http.HttpTimeoutException) {
                return true;
            }
        }
        return false;
    }

    /**
     * Maps the {@code app_update_apply} envelope to a bridge-contract outcome
     * ({@code null} = accepted). Busy-latch refusals map to the §5.4 ack error
     * {@code shell-busy}; see the class javadoc for the full table.
     */
    private String applyOutcome(Map<String, Object> envelope) {
        if (envelope != null && !Boolean.TRUE.equals(envelope.get("success"))) {
            Object summary = envelope.get("summary");
            String text = summary == null ? "" : String.valueOf(summary).toLowerCase(Locale.ROOT);
            if (text.contains("shell busy")) {
                log.info("Fleet app_update_apply refused by the shell: an update job is armed");
                return "shell-busy";
            }
        }
        return outcome(envelope, "app_update_apply");
    }

    /** Maps the bridge envelope to a bridge-contract outcome ({@code null} = accepted). */
    private String outcome(Map<String, Object> envelope, String op) {
        if (envelope == null) {
            return "failed";
        }
        if (Boolean.TRUE.equals(envelope.get("success"))) {
            log.info("Fleet {} accepted by the shell", op);
            return null;
        }
        Object summary = envelope.get("summary");
        String text = summary == null ? "" : String.valueOf(summary).toLowerCase(Locale.ROOT);
        if (text.contains("unsupported install type")) {
            log.info("Fleet {} refused by the shell: unsupported install type", op);
            return "manual-required";
        }
        log.info("Fleet {} refused by the shell", op);
        return "failed";
    }
}
