package fan.summer.fengyu.fleet;

import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.random.RandomGenerator;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The fleet contact scheduler — deliberately NOT {@code @Scheduled}: the cadence is
 * dynamic (server-overridden interval with ±10 % jitter, fast-poll during a maintenance
 * session, immediate wake-ups via {@link #wakeNow()}), which a fixed-rate annotation
 * cannot express. One daemon thread total; created only when the agent is enabled, so an
 * inert agent has no threads at all.
 *
 * <p>Contact triggers (fleet-protocol.md §1 contact model — no heartbeat):
 * <ul>
 *   <li>once immediately after the backend becomes ready,</li>
 *   <li>then every {@code interval} seconds ± 10 % jitter so a fleet never synchronises,</li>
 *   <li>every {@code pollSeconds} while a maintenance session is active,</li>
 *   <li>immediately on a local {@code POST /api/fleet/check-now} ({@link #wakeNow()}).</li>
 * </ul>
 */
final class FleetScheduler {

    /** Jitter band applied to the base interval: ±10 %. */
    static final double JITTER_FRACTION = 0.10;

    private static final Logger log = LoggerFactory.getLogger(FleetScheduler.class);

    private final Runnable tick;
    /** Seconds until the next scheduled contact when no session is active. */
    private final java.util.function.IntSupplier intervalSeconds;
    /** Session fast-poll cadence in seconds; 0 = no active session. */
    private final java.util.function.IntSupplier sessionPollSeconds;
    private final RandomGenerator random;
    private final AtomicBoolean running = new AtomicBoolean();
    private final AtomicLong generation = new AtomicLong();

    private volatile ScheduledExecutorService executor;
    private volatile ScheduledFuture<?> scheduled;

    FleetScheduler(Runnable tick, java.util.function.IntSupplier intervalSeconds,
            java.util.function.IntSupplier sessionPollSeconds) {
        this(tick, intervalSeconds, sessionPollSeconds, new java.util.Random());
    }

    FleetScheduler(Runnable tick, java.util.function.IntSupplier intervalSeconds,
            java.util.function.IntSupplier sessionPollSeconds, RandomGenerator random) {
        this.tick = tick;
        this.intervalSeconds = intervalSeconds;
        this.sessionPollSeconds = sessionPollSeconds;
        this.random = random;
    }

    /** Starts (or restarts the cadence of) the contact loop on a fresh daemon thread. */
    synchronized void start() {
        if (executor == null) {
            executor = new ScheduledThreadPoolExecutor(1, fleetThreadFactory());
        }
        running.set(true);
        // The first contact fires immediately (fleet-protocol.md §1: a terminal checks
        // in right after its backend starts, THEN settles into the scheduled cadence).
        // Starting with scheduleNext() here would silently delay a fresh terminal's
        // registration by up to a full check interval.
        if (executor == null) {
            return;
        }
        scheduled = executor.schedule(this::runTickAndReschedule, 0, TimeUnit.MILLISECONDS);
    }

    /** Cancels the pending tick and runs one immediately; the normal cadence resumes after. */
    void wakeNow() {
        if (!running.get()) {
            return;
        }
        generation.incrementAndGet();
        synchronized (this) {
            ScheduledFuture<?> pending = scheduled;
            if (pending != null) {
                pending.cancel(false);
            }
            if (executor != null) {
                scheduled = executor.schedule(this::runTickAndReschedule, 0, TimeUnit.MILLISECONDS);
            }
        }
    }

    /** Stops the loop and releases the thread; safe to call repeatedly. */
    void stop() {
        running.set(false);
        synchronized (this) {
            ScheduledExecutorService current = executor;
            if (current != null) {
                current.shutdownNow();
            }
            executor = null;
            scheduled = null;
        }
    }

    private void scheduleNext() {
        if (!running.get()) {
            return;
        }
        long delayMillis = nextDelayMillis(intervalSeconds.getAsInt(),
                sessionPollSeconds.getAsInt(), random);
        synchronized (this) {
            if (!running.get() || executor == null) {
                return;
            }
            scheduled = executor.schedule(this::runTickAndReschedule, delayMillis, TimeUnit.MILLISECONDS);
        }
    }

    private void runTickAndReschedule() {
        long observed = generation.get();
        try {
            tick.run();
        } catch (RuntimeException failure) {
            log.warn("Fleet check failed ({}); retrying at the normal cadence",
                    failure.getClass().getSimpleName());
        }
        // A wakeNow() that arrived while the tick ran has already re-scheduled — skip.
        if (generation.get() == observed) {
            scheduleNext();
        }
    }

    /**
     * Pure delay computation (unit-tested): fast-poll while a session is active (no jitter —
     * the point is responsiveness for the admin), otherwise the base interval with ±10 %
     * jitter so a fleet of terminals never synchronises on one wall-clock second.
     *
     * @param pollSeconds the active session's fast-poll cadence, 0 when no session
     */
    static long nextDelayMillis(int intervalSeconds, int pollSeconds, RandomGenerator random) {
        if (pollSeconds > 0) {
            return pollSeconds * 1000L;
        }
        int base = Math.max(1, intervalSeconds);
        double jitter = 1.0 + (2.0 * random.nextDouble() - 1.0) * JITTER_FRACTION;
        return Math.max(1_000L, Math.round(base * jitter * 1000.0));
    }

    private static ThreadFactory fleetThreadFactory() {
        return task -> {
            Thread thread = new Thread(task, "fleet-agent");
            thread.setDaemon(true);
            thread.setUncaughtExceptionHandler((t, failure) ->
                    log.warn("Fleet agent thread died ({}); the loop restarts on the next wake",
                            failure.getClass().getSimpleName()));
            return thread;
        };
    }
}
