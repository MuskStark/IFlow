package fan.summer.fengyu.fleet;

import org.junit.jupiter.api.Test;

import java.util.random.RandomGenerator;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** The contact-cadence math: session fast-poll wins, otherwise ±10 % jitter around the base. */
class FleetSchedulerTest {

    @Test
    void activeSessionPollsAtItsPollSecondsWithoutJitter() {
        assertEquals(10_000, FleetScheduler.nextDelayMillis(3600, 10, fixed(0.0)));
        assertEquals(3_000, FleetScheduler.nextDelayMillis(3600, 3, fixed(0.5)));
    }

    @Test
    void baseIntervalJittersWithinTenPercent() {
        assertEquals(3240_000, FleetScheduler.nextDelayMillis(3600, 0, fixed(0.0))); // -10 %
        assertEquals(3960_000, FleetScheduler.nextDelayMillis(3600, 0, fixed(1.0))); // +10 %
        assertEquals(3600_000, FleetScheduler.nextDelayMillis(3600, 0, fixed(0.5))); // centered
    }

    @Test
    void arbitrarySeedsStayInsideTheJitterBand() {
        RandomGenerator random = new java.util.Random(42);
        for (int i = 0; i < 500; i++) {
            long delay = FleetScheduler.nextDelayMillis(3600, 0, random);
            assertTrue(delay >= 3239_999 && delay <= 3960_001,
                    "delay out of band: " + delay);
            assertTrue(delay >= 1000, "minimum 1s floor required");
        }
    }

    @Test
    void oneSecondFloorHoldsForTinyIntervals() {
        assertEquals(1000, FleetScheduler.nextDelayMillis(0, 0, fixed(0.0)));
    }

    private static RandomGenerator fixed(double value) {
        return new RandomGenerator() {
            @Override public long nextLong() {
                return (long) (value * Long.MAX_VALUE);
            }

            @Override public double nextDouble() {
                return value;
            }
        };
    }
}
