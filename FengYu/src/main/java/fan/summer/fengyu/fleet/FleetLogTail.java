package fan.summer.fengyu.fleet;

import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Tail reader for the rolling appenders ({@code logs/fengyu.log}, {@code logs/plugin-<id>.log})
 * with the session-upload contract of fleet-protocol.md §2.5: at most 500 lines / 1 MiB of
 * JSON body per request, cursor = byte offset of the first unsent line, redaction before
 * anything leaves the terminal.
 *
 * <p>Line format is the shared FILE appender pattern
 * {@code yyyy-MM-dd HH:mm:ss.SSS LEVEL [thread] logger - msg}; lines that do not parse
 * (stack frames, wrapped continuation lines) are forwarded as level {@code INFO} with the
 * raw text so no log content is silently dropped.
 */
final class FleetLogTail {

    /** One parsed log line as it goes on the wire ({@code lines[]} entry, §2.5). */
    record LogLine(long ts, String level, String logger, String msg) {}

    /** One uploadable chunk plus the cursor the NEXT request must resume from. */
    record Chunk(List<LogLine> lines, String nextCursor) {}

    /** Hard bounds per request (fleet-protocol.md §2.5). */
    static final int MAX_LINES = 500;
    static final int MAX_BODY_BYTES = 1024 * 1024;

    /** Read at most the last 2 MiB of a file — tails are what a session wants anyway. */
    private static final int TAIL_WINDOW_BYTES = 2 * 1024 * 1024;

    private static final Pattern LINE = Pattern.compile(
            "^(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\.\\d{3})\\s+([A-Z]+)\\s+\\[[^]]*]\\s+(\\S+)\\s*-\\s?(.*)$",
            Pattern.DOTALL);

    private static final DateTimeFormatter TIMESTAMP =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss.SSS");

    private final FleetRedactor redactor;

    FleetLogTail(FleetRedactor redactor) {
        this.redactor = redactor;
    }

    /**
     * Collects the next chunk for {@code file}, continuing after {@code cursor} (a plain
     * decimal byte offset; {@code null} starts at the beginning of the loaded tail window).
     * Returns {@code null} when the file is absent or nothing remains to send.
     */
    Chunk chunk(Path file, String cursor) throws IOException {
        if (file == null || !Files.isRegularFile(file)) {
            return null;
        }
        long startOffset = 0;
        if (cursor != null && !cursor.isBlank()) {
            try {
                startOffset = Math.max(0, Long.parseLong(cursor.trim()));
            } catch (NumberFormatException e) {
                startOffset = 0;
            }
        }
        long size = Files.size(file);
        if (startOffset >= size) {
            return null;
        }
        // Keep the read window bounded; a cursor older than the window restarts at the window edge.
        long readFrom = Math.min(startOffset, Math.max(0, size - TAIL_WINDOW_BYTES));
        String text = readTail(file, readFrom, size);
        List<LineOffset> parsed = parse(text, readFrom);

        List<LogLine> out = new ArrayList<>();
        int usedBytes = 0;
        long nextOffset = startOffset;
        for (LineOffset line : parsed) {
            if (line.end <= startOffset) {
                continue; // fully sent on earlier requests
            }
            String msg = redactor.redact(line.logLine().msg());
            int cost = msg.length() + line.logLine().logger().length() + 80; // JSON overhead estimate
            if (!out.isEmpty() && (out.size() >= MAX_LINES || usedBytes + cost > MAX_BODY_BYTES)) {
                break;
            }
            out.add(new LogLine(line.logLine().ts(), line.logLine().level(),
                    line.logLine().logger(), msg));
            usedBytes += cost;
            nextOffset = line.end;
        }
        if (out.isEmpty()) {
            return null;
        }
        return new Chunk(List.copyOf(out), String.valueOf(nextOffset));
    }

    /** Reads [from, size) of the file as UTF-8, bounded by the tail window. */
    private static String readTail(Path file, long from, long size) throws IOException {
        int length = (int) Math.min(size - from, TAIL_WINDOW_BYTES);
        byte[] buffer = new byte[length];
        try (RandomAccessFile input = new RandomAccessFile(file.toFile(), "r")) {
            input.seek(from);
            int read = input.read(buffer, 0, length);
            return new String(buffer, 0, Math.max(0, read), StandardCharsets.UTF_8);
        }
    }

    /**
     * Parses the decoded window into lines with BYTE-accurate end offsets (the log files are
     * UTF-8 and cursors are byte offsets — multibyte text is common in FengYu logs, so char
     * counts would drift the cursor).
     */
    private static List<LineOffset> parse(String text, long baseOffset) {
        List<LineOffset> out = new ArrayList<>();
        long lineStart = baseOffset;
        int index = 0;
        while (index < text.length()) {
            int newline = text.indexOf('\n', index);
            int charEnd;
            String line;
            if (newline < 0) {
                charEnd = text.length();
                line = text.substring(index);
            } else {
                charEnd = newline + 1;
                line = text.substring(index, newline);
            }
            long byteLength = line.getBytes(StandardCharsets.UTF_8).length
                    + (newline < 0 ? 0 : 1); // the newline itself
            if (!line.isBlank()) {
                out.add(new LineOffset(parseLine(line), lineStart + byteLength));
            }
            lineStart += byteLength;
            index = charEnd;
        }
        return out;
    }

    static LogLine parseLine(String raw) {
        return parseLine(raw, java.time.ZoneId.systemDefault());
    }

    /**
     * Parses one line rendered in {@code zone}. The appender pattern carries no zone
     * designator and logback writes LOCAL wall time ({@code %d{yyyy-MM-dd HH:mm:ss.SSS}}),
     * so the JVM default zone is what produced the text; parsing it as UTC shifted every
     * uploaded timestamp by the host's UTC offset (a full 8 h on CST deployments).
     */
    static LogLine parseLine(String raw, java.time.ZoneId zone) {
        Matcher matcher = LINE.matcher(raw);
        if (!matcher.matches()) {
            return new LogLine(0, "INFO", "", raw);
        }
        long ts;
        try {
            ts = java.time.LocalDateTime.parse(matcher.group(1), TIMESTAMP)
                    .atZone(zone).toInstant().toEpochMilli();
        } catch (java.time.DateTimeException e) {
            ts = 0;
        }
        String level = normalizeLevel(matcher.group(2));
        return new LogLine(ts, level, matcher.group(3), matcher.group(4));
    }

    private static String normalizeLevel(String value) {
        String level = value.toUpperCase(Locale.ROOT);
        return switch (level) {
            case "WARN" -> "WARN";
            case "ERROR" -> "ERROR";
            case "DEBUG" -> "DEBUG";
            case "TRACE" -> "TRACE";
            default -> "INFO";
        };
    }

    private record LineOffset(LogLine logLine, long end) {}
}
