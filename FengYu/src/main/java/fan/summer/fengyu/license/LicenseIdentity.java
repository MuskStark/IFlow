package fan.summer.fengyu.license;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.regex.Pattern;

/**
 * Stable per-installation client identifier. Sent with every authorization exchange so
 * the companion grant server ({@code license-server grants}) can report per-client grant
 * history; generated once on first use and persisted next to the grant state file.
 *
 * <p>Like the rest of the package, this class never throws and never logs: an unusable
 * runtime root simply yields an empty id, and the server falls back to grouping that
 * client's grants by caller IP. The id carries no entitlement — tampering with it only
 * fragments the owner's reporting, never extends authorization.
 */
final class LicenseIdentity {

    private static final Pattern ID_PATTERN = Pattern.compile("^[0-9a-fA-F]{64}$");

    private LicenseIdentity() {}

    /** Loads — or generates and persists — this installation's id; empty when unusable. */
    static String clientId(Path runtimeRoot) {
        Path file = runtimeRoot.resolve("license.client-id");
        try {
            String existing = Files.isRegularFile(file)
                    ? Files.readString(file, StandardCharsets.UTF_8).trim()
                    : "";
            if (ID_PATTERN.matcher(existing).matches()) {
                return existing;
            }
            byte[] raw = new byte[32];
            new SecureRandom().nextBytes(raw);
            String generated = HexFormat.of().formatHex(raw);
            Files.createDirectories(runtimeRoot);
            Files.writeString(file, generated + "\n", StandardCharsets.UTF_8);
            return generated;
        } catch (Exception e) {
            return "";
        }
    }
}
