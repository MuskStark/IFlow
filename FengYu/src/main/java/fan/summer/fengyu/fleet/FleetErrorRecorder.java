package fan.summer.fengyu.fleet;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.LoggerContext;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.AppenderBase;
import org.slf4j.LoggerFactory;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.ConcurrentLinkedDeque;
import java.util.concurrent.locks.ReentrantLock;

/**
 * In-memory ERROR counter behind {@code status.app.errors24h} and the diagnostics bundle's
 * recent-error list. A tiny logback appender is attached programmatically to the root
 * logger when the agent starts (no {@code logback.xml} change — that file is shared), and
 * detached again on shutdown. Counting starts at attachment, so the first 24 h after an
 * install under-reports: acceptable for a fleet health signal.
 *
 * <p>The recent-lines ring stores only level/logger/timestamp plus the redacted message —
 * fleet uploads redact again at the boundary, but the ring never holds secret text any
 * longer than the appender call itself.
 */
final class FleetErrorRecorder {

    private static final int RING_CAPACITY = 50;

    private final FleetRedactor redactor;
    private final ConcurrentLinkedDeque<Long> errorTimestamps = new ConcurrentLinkedDeque<>();
    private final ConcurrentLinkedDeque<String> recentErrorLines = new ConcurrentLinkedDeque<>();
    private final ReentrantLock ringLock = new ReentrantLock();
    private volatile Appender appender;

    private final class Appender extends AppenderBase<ILoggingEvent> {
        private Appender() {}

        @Override
        protected void append(ILoggingEvent event) {
            if (event.getLevel() != Level.ERROR) {
                return;
            }
            long ts = event.getTimeStamp();
            errorTimestamps.addLast(ts);
            ringLock.lock();
            try {
                recentErrorLines.addLast(ts + " " + event.getLoggerName() + " - "
                        + redactor.redact(event.getFormattedMessage()));
                while (recentErrorLines.size() > RING_CAPACITY) {
                    recentErrorLines.removeFirst();
                }
            } finally {
                ringLock.unlock();
            }
        }
    }

    FleetErrorRecorder(FleetRedactor redactor) {
        this.redactor = redactor;
    }

    /** Attaches the counting appender to the root logger (idempotent). */
    void attach() {
        if (appender != null || !(LoggerFactory.getILoggerFactory() instanceof LoggerContext context)) {
            return;
        }
        Appender recorder = new Appender();
        recorder.setName("fleet-error-recorder");
        recorder.setContext(context);
        recorder.start();
        context.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME).addAppender(recorder);
        appender = recorder;
    }

    /** Detaches the appender (clean shutdown; safe when never attached). */
    void detach() {
        Appender recorder = appender;
        if (recorder != null && recorder.getContext() instanceof LoggerContext context) {
            context.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME).detachAppender(recorder);
            recorder.stop();
        }
        appender = null;
    }

    /** ERROR events observed in the trailing 24 hours (best-effort in-memory window). */
    long errors24h(Instant now) {
        long cutoff = now.minus(Duration.ofHours(24)).toEpochMilli();
        errorTimestamps.removeIf(ts -> ts < cutoff);
        return errorTimestamps.size();
    }

    /** Redacted recent ERROR lines for the diagnostics bundle (oldest first). */
    List<String> recentErrorLines() {
        return List.copyOf(recentErrorLines);
    }
}
