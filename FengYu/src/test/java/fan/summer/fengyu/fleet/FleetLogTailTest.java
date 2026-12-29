package fan.summer.fengyu.fleet;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Session log tails: parsing, chunk caps, byte-accurate cursors, boundary redaction. */
class FleetLogTailTest {

    @TempDir
    Path temp;

    private FleetRedactor redactorWithSecret(String secret) {
        Map<String, String> env = new HashMap<>();
        env.put("MY_LOGIN_PASSWORD", secret);
        return FleetRedactor.fromEnvironment(env);
    }

    private Path writeLog(String... lines) throws Exception {
        Path file = temp.resolve("test.log");
        Files.writeString(file, String.join("\n", lines) + "\n", StandardCharsets.UTF_8);
        return file;
    }

    @Test
    void parsesTheSharedAppenderPattern() throws Exception {
        Path file = writeLog(
                "2026-12-18 10:00:00.001 ERROR [main] fan.summer.fengyu.App - boom happened",
                "2026-12-18 10:00:00.002 INFO  [main] fan.summer.fengyu.App - fine");
        FleetLogTail.Chunk chunk = new FleetLogTail(redactorWithSecret("x")).chunk(file, null);

        assertNotNull(chunk);
        assertEquals(2, chunk.lines().size());
        FleetLogTail.LogLine first = chunk.lines().get(0);
        assertEquals("ERROR", first.level());
        assertEquals("fan.summer.fengyu.App", first.logger());
        assertEquals("boom happened", first.msg());
        assertTrue(first.ts() > 0);
    }

    @Test
    void continuationLinesAreKeptAsInfoRatherThanDropped() throws Exception {
        Path file = writeLog(
                "2026-12-18 10:00:00.001 ERROR [main] fan.summer.fengyu.App - boom",
                "\tat java.base/java.lang.Thread.run(Thread.java:833)");
        FleetLogTail.Chunk chunk = new FleetLogTail(redactorWithSecret("x")).chunk(file, null);

        assertEquals(2, chunk.lines().size());
        assertEquals("INFO", chunk.lines().get(1).level());
        assertTrue(chunk.lines().get(1).msg().contains("Thread.run"));
    }

    @Test
    void cursorResumesExactlyAfterTheLastSentLineIncludingMultibyte() throws Exception {
        Path file = writeLog(
                "2026-12-18 10:00:00.001 INFO [t] p.E - 中文日志 multibyte line",
                "2026-12-18 10:00:00.002 INFO [t] p.E - second line",
                "2026-12-18 10:00:00.003 INFO [t] p.E - third line");
        FleetLogTail tail = new FleetLogTail(redactorWithSecret("x"));

        FleetLogTail.Chunk first = tail.chunk(file, null);
        assertEquals(3, first.lines().size());
        String cursor = first.nextCursor();

        // Append a 4th line; the cursor must land exactly at the 3rd line's end even
        // though line 1 contains multibyte UTF-8 (byte offsets, not char counts).
        Files.writeString(file, Files.readString(file, StandardCharsets.UTF_8)
                + "2026-12-18 10:00:00.004 INFO [t] p.E - fourth line\n", StandardCharsets.UTF_8);
        FleetLogTail.Chunk next = tail.chunk(file, cursor);
        assertNotNull(next);
        assertEquals(1, next.lines().size());
        assertEquals("fourth line", next.lines().get(0).msg());
    }

    @Test
    void capsAtFiveHundredLinesPerRequest() throws Exception {
        StringBuilder text = new StringBuilder();
        for (int i = 0; i < 1200; i++) {
            text.append("2026-12-18 10:00:00.000 INFO [t] p.E - line ").append(i).append('\n');
        }
        Path file = temp.resolve("big.log");
        Files.writeString(file, text.toString(), StandardCharsets.UTF_8);
        FleetLogTail tail = new FleetLogTail(redactorWithSecret("x"));

        FleetLogTail.Chunk first = tail.chunk(file, null);
        assertEquals(FleetLogTail.MAX_LINES, first.lines().size());
        assertEquals("line 0", first.lines().get(0).msg());

        // Walk the cursor to the end; total lines sent must equal the file's line count.
        int total = first.lines().size();
        String cursor = first.nextCursor();
        while (true) {
            FleetLogTail.Chunk chunk = tail.chunk(file, cursor);
            if (chunk == null) {
                break;
            }
            total += chunk.lines().size();
            cursor = chunk.nextCursor();
        }
        assertEquals(1200, total);
    }

    @Test
    void secretsAreRedactedBeforeLeavingTheTail() throws Exception {
        Path file = writeLog(
                "2026-12-18 10:00:00.001 WARN [t] p.E - login with s3cr3t-value failed");
        FleetLogTail.Chunk chunk = new FleetLogTail(redactorWithSecret("s3cr3t-value")).chunk(file, null);
        String msg = chunk.lines().get(0).msg();
        assertTrue(msg.contains(FleetRedactor.REDACTED));
        org.junit.jupiter.api.Assertions.assertFalse(msg.contains("s3cr3t-value"));
    }

    @Test
    void missingFilesAndExhaustedCursorsReturnNull() throws Exception {
        FleetLogTail tail = new FleetLogTail(redactorWithSecret("x"));
        assertNull(tail.chunk(temp.resolve("absent.log"), null));

        Path file = writeLog("2026-12-18 10:00:00.001 INFO [t] p.E - only");
        FleetLogTail.Chunk first = tail.chunk(file, null);
        assertNull(tail.chunk(file, first.nextCursor()));
    }

    @Test
    void oneMiBBodyCapSplitsChunks() throws Exception {
        StringBuilder text = new StringBuilder();
        String padding = "p".repeat(2400);
        for (int i = 0; i < 40_000; i++) {
            // ~2.4 KB/line → a 500-line chunk would cost ~1.2 MB, so the byte cap must bind
            // before the line cap for these wide lines.
            text.append("2026-12-18 10:00:00.000 INFO [t] p.E - ").append(padding)
                    .append(i).append('\n');
        }
        Path file = temp.resolve("huge.log");
        Files.writeString(file, text.toString(), StandardCharsets.UTF_8);
        FleetLogTail tail = new FleetLogTail(redactorWithSecret("x"));

        FleetLogTail.Chunk first = tail.chunk(file, null);
        assertTrue(first.lines().size() < FleetLogTail.MAX_LINES,
                "the byte cap must bind before the line cap for wide lines");
        // A full pass never repeats or loses lines.
        int total = first.lines().size();
        String cursor = first.nextCursor();
        int guard = 0;
        while (guard++ < 1000) {
            FleetLogTail.Chunk chunk = tail.chunk(file, cursor);
            if (chunk == null) {
                break;
            }
            total += chunk.lines().size();
            cursor = chunk.nextCursor();
        }
        assertEquals(40_000, total);
    }

    @Test
    void logLevelsAreNormalizedToTheWireVocabulary() {
        FleetLogTail.LogLine line = FleetLogTail.parseLine(
                "2026-12-18 10:00:00.001 WARN  [t] p.E - caution");
        assertEquals("WARN", line.level());
        FleetLogTail.LogLine unknown = FleetLogTail.parseLine(
                "2026-12-18 10:00:00.001 TRACE [t] p.E - detail");
        assertEquals("TRACE", unknown.level());
    }

    @Test
    void timestampsAreParsedInTheWritersLocalZoneNotUtc() {
        // logback renders LOCAL wall time; parsing it as UTC shifted every uploaded line
        // by the host's UTC offset (a full 8 h on CST deployments). The zone is explicit
        // here so the assertion holds in any CI timezone.
        String raw = "2026-12-18 10:00:00.000 INFO [t] p.E - hello";
        long utc = FleetLogTail.parseLine(raw, java.time.ZoneOffset.UTC).ts();
        long cst = FleetLogTail.parseLine(raw, java.time.ZoneOffset.ofHours(8)).ts();
        assertEquals(-8 * 3600_000L, cst - utc,
                "10:00 in UTC+8 is 8 h EARLIER in absolute terms than 10:00 UTC");
    }

    @Test
    void linesListIsImmutableForUploadSafety() throws Exception {
        Path file = writeLog("2026-12-18 10:00:00.001 INFO [t] p.E - x");
        FleetLogTail.Chunk chunk = new FleetLogTail(redactorWithSecret("x")).chunk(file, null);
        List<FleetLogTail.LogLine> lines = chunk.lines();
        org.junit.jupiter.api.Assertions.assertThrows(UnsupportedOperationException.class,
                () -> lines.add(new FleetLogTail.LogLine(0, "INFO", "", "y")));
    }
}
