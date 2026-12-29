package fan.summer.fengyu.license;

import fan.summer.fengyu.ExitCodes;
import fan.summer.fengyu.runtime.RuntimePaths;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Optional;

/**
 * The recurring authorization guard (循环授权).
 *
 * <p>Contract, evaluated hourly (first pass at startup):
 *
 * <ol>
 *   <li>Loads the persisted grant ({@link LicenseState}). No grant, or a grant whose
 *       expiry has passed, counts as expired.</li>
 *   <li>Once the grant is expired or enters the pre-expiry refresh window
 *       ({@link #REFRESH_WINDOW}), one authorization exchange is attempted against the
 *       build-time endpoint ({@link LicenseClient}). A successful exchange re-grants one
 *       month — the server-supplied expiry, clamped to {@link #MAX_GRANT} — and is
 *       persisted, so the grant survives restarts and offline periods.</li>
 *   <li>When the grant has expired AND the exchange fails (server unreachable, invalid
 *       response, …), the process terminates immediately via
 *       {@link Runtime#halt(int)} with {@link ExitCodes#LICENSE_TERMINATED}: no dialog,
 *       no UI text, no shutdown-hook cleanup. Exactly ONE diagnosability log line is
 *       written before the halt — it names the endpoint host:port only, never the key
 *       material or the client id. A failure while the grant is still valid is tolerated
 *       silently — the next hourly pass retries.</li>
 * </ol>
 *
 * <p>Silence contract: this class never throws and has no dialog/UI surface. {@link
 * #evaluate()} swallows every {@link Throwable} (except performing the termination
 * itself) so nothing can surface — not even through Spring's scheduler error handler.
 * The single pre-halt line ({@link #run()}) is the sole diagnosability output; nothing
 * else is ever logged. When the build had no {@code FengYu/license-build.properties}
 * (or the placeholder), {@link LicenseEndpoint#ENABLED} is {@code false} and the guard
 * is completely inert: no network traffic, no termination.
 */
@Component
public class LicenseGuard {

    private static final Logger log = LoggerFactory.getLogger(LicenseGuard.class);

    /** Evaluation cadence: hourly (literal constant — annotation values must be constant). */
    static final long CHECK_INTERVAL_MILLIS = 3_600_000L;

    /** Refresh attempts begin once the remaining grant drops below this window. */
    static final Duration REFRESH_WINDOW = Duration.ofDays(7);

    /** Hard client-side ceiling on any single grant: one month plus slack. */
    static final Duration MAX_GRANT = Duration.ofDays(31);

    private final boolean enabled;
    private final LicenseClient client;
    private final LicenseState state;
    private final Clock clock;
    private final Runnable terminate;

    /** Production constructor — Spring instantiates this bean in APP mode. */
    public LicenseGuard() {
        this(LicenseEndpoint.ENABLED,
                new LicenseClient(LicenseEndpoint.endpointUrl(), LicenseEndpoint.macKey(),
                        LicenseIdentity.clientId(RuntimePaths.root()),
                        MachineCode.compute()),
                new LicenseState(defaultStateFile(), LicenseEndpoint.macKey()),
                Clock.systemUTC(),
                LicenseGuard::haltProcess);
    }

    LicenseGuard(boolean enabled, LicenseClient client, LicenseState state, Clock clock, Runnable terminate) {
        this.enabled = enabled;
        this.client = client;
        this.state = state;
        this.clock = clock;
        this.terminate = terminate;
    }

    private static Path defaultStateFile() {
        return RuntimePaths.root().resolve("license.state");
    }

    /** Scheduled entry point — must never throw and never report (silence contract). */
    @Scheduled(fixedDelay = CHECK_INTERVAL_MILLIS)
    public void evaluate() {
        try {
            if (enabled) {
                run();
            }
        } catch (Throwable ignored) {
            // Swallow unconditionally: no error report of any kind may escape the guard.
        }
    }

    private void run() {
        Instant now = clock.instant();
        Optional<Instant> expiry = state.load();
        boolean expired = expiry.isEmpty() || !now.isBefore(expiry.get());
        boolean refreshDue = expired || Duration.between(now, expiry.get()).compareTo(REFRESH_WINDOW) < 0;
        if (!refreshDue) {
            return;
        }
        Optional<Instant> granted = client.fetch(now);
        if (granted.isPresent()) {
            Instant ceiling = now.plus(MAX_GRANT);
            state.save(granted.get().isBefore(ceiling) ? granted.get() : ceiling);
            return;
        }
        if (expired) {
            // The single diagnosability surface: endpoint host:port ONLY — never the key
            // material or the client id (see class javadoc silence contract).
            String hostPort = client.hostPort();
            log.warn(hostPort.isBlank()
                    ? "license endpoint unreachable — halting"
                    : "license endpoint unreachable — halting (" + hostPort + ")");
            terminate.run();
        }
    }

    private static void haltProcess() {
        Runtime.getRuntime().halt(ExitCodes.LICENSE_TERMINATED);
    }
}
