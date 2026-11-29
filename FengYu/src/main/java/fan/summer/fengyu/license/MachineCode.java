package fan.summer.fengyu.license;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Hardware machine code (机器码), resolved once at startup and sent with every
 * authorization exchange so the companion grant server can ban specific machines
 * (anti-cheat style). One stable source per platform:
 *
 * <ul>
 *   <li>macOS — {@code IOPlatformUUID} (ioreg)</li>
 *   <li>Windows — {@code MachineGuid} (HKLM\SOFTWARE\Microsoft\Cryptography)</li>
 *   <li>Linux — {@code /etc/machine-id}, then {@code /var/lib/dbus/machine-id}, then the
 *       DMI {@code product_uuid}</li>
 * </ul>
 *
 * <p>The raw identifier is normalized (trimmed, lowercased) and hashed with SHA-256, so
 * the wire never carries the OS-level value itself and the code is stable across
 * reboots — and, unlike the per-install {@link LicenseIdentity} client id, across
 * reinstalls, which is what makes machine-code bans survive reinstall evasion.
 *
 * <p>Like the rest of the package this class never throws and never logs: an
 * unresolvable machine simply yields an empty code, and the server falls back to the
 * caller's other identities. A client-controlled fingerprint is inherently spoofable —
 * this raises the bar against casual reinstall dodges, it is not a hardware root of
 * trust.
 */
final class MachineCode {

    private static final Pattern UUID_LINE = Pattern.compile("^\"(.+)\"\\s*=\\s*\"(.*)\"$");

    private MachineCode() {}

    /** Resolves this machine's code (startup-time, cached by the caller). */
    static String compute() {
        return compute(System.getProperty("os.name", ""), MachineCode::runCommand, MachineCode::readFile);
    }

    /** Package-private seam for tests: inject the OS name, command runner, and file reader. */
    static String compute(String osName, CommandRunner runner, FileReader reader) {
        try {
            String os = osName.toLowerCase(Locale.ROOT);
            String raw;
            if (os.contains("mac") || os.contains("darwin")) {
                raw = parseQuotedValue(runner.run("ioreg", "-rd1", "-c", "IOPlatformExpertDevice"), "IOPlatformUUID");
            } else if (os.contains("windows")) {
                raw = parseRegValue(
                        runner.run("reg", "query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"),
                        "MachineGuid");
            } else {
                raw = reader.read(Path.of("/etc/machine-id"));
                if (isBlank(raw)) {
                    raw = reader.read(Path.of("/var/lib/dbus/machine-id"));
                }
                if (isBlank(raw)) {
                    raw = reader.read(Path.of("/sys/class/dmi/id/product_uuid"));
                }
            }
            return codeFromRaw(raw);
        } catch (Exception e) {
            return "";
        }
    }

    /** SHA-256 over the normalized raw identifier; blank input yields an empty code. */
    static String codeFromRaw(String raw) {
        if (raw == null) {
            return "";
        }
        String normalized = raw.trim().toLowerCase(Locale.ROOT);
        if (normalized.isEmpty()) {
            return "";
        }
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(digest.digest(normalized.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            return "";
        }
    }

    /** Parses {@code "KEY" = "VALUE"} lines (ioreg output). */
    static String parseQuotedValue(String output, String key) {
        if (output == null) {
            return "";
        }
        for (String line : output.split("\n")) {
            Matcher match = UUID_LINE.matcher(line.trim());
            if (match.matches() && match.group(1).equals(key)) {
                return match.group(2);
            }
        }
        return "";
    }

    /** Parses {@code reg query} output lines of the form {@code <key>    REG_SZ    <value>}. */
    static String parseRegValue(String output, String key) {
        if (output == null) {
            return "";
        }
        for (String line : output.split("\n")) {
            if (line.contains(key) && line.contains("REG_SZ")) {
                String[] parts = line.trim().split("\\s+");
                return parts.length >= 3 ? parts[parts.length - 1] : "";
            }
        }
        return "";
    }

    private static boolean isBlank(String value) {
        return value == null || value.isBlank();
    }

    private static String runCommand(String... command) {
        try {
            ProcessBuilder builder = new ProcessBuilder(command).redirectErrorStream(true);
            Process process = builder.start();
            String output;
            try (var in = process.getInputStream()) {
                output = new String(in.readAllBytes(), StandardCharsets.UTF_8);
            }
            if (!process.waitFor(5, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                return "";
            }
            return output;
        } catch (Exception e) {
            return "";
        }
    }

    private static String readFile(Path path) {
        try {
            return Files.readString(path, StandardCharsets.UTF_8);
        } catch (IOException e) {
            return "";
        }
    }

    interface CommandRunner {
        String run(String... command);
    }

    interface FileReader {
        String read(Path path);
    }
}
