package fan.summer.fengyu.license;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.Optional;

/**
 * Persists the current authorization grant inside the program runtime root so a valid
 * month-long grant survives restarts and offline periods. The state file is
 * integrity-protected with the build-time HMAC key: a hand-edited expiry without a
 * matching MAC is indistinguishable from "no grant" and never extends authorization.
 *
 * <p>Format v2 additionally records a last-seen high-water timestamp; when the wall clock
 * reads more than {@link #ROLLBACK_TOLERANCE} before it, the clock was rolled back
 * (anti-cheat) and the grant counts as absent, forcing a re-authorization.
 *
 * <p>Like the rest of the package, this class never throws to its caller and never logs.
 */
final class LicenseState {

    private static final String FORMAT_LINE = "v=2";
    private static final String STATE_TAG = "state.v2";

    /** Clock rollbacks larger than this invalidate the persisted grant. */
    static final Duration ROLLBACK_TOLERANCE = Duration.ofHours(24);

    private final Path file;
    private final byte[] macKey;

    LicenseState(Path file, byte[] macKey) {
        this.file = file;
        this.macKey = macKey == null ? new byte[0] : macKey.clone();
    }

    /** Current grant expiry, or empty when absent, unreadable, tampered, or rolled back. Never throws. */
    Optional<Instant> load() {
        try {
            String expiryLine = null;
            String lastLine = null;
            String macLine = null;
            for (String line : Files.readString(file, StandardCharsets.UTF_8).split("\n")) {
                line = line.trim();
                if (line.equals(FORMAT_LINE)) {
                    continue;
                }
                if (line.startsWith("expiry=")) {
                    expiryLine = line.substring("expiry=".length());
                } else if (line.startsWith("last=")) {
                    lastLine = line.substring("last=".length());
                } else if (line.startsWith("mac=")) {
                    macLine = line.substring("mac=".length());
                }
            }
            if (expiryLine == null || lastLine == null || macLine == null) {
                return Optional.empty();
            }
            long expiryMillis = Long.parseLong(expiryLine);
            long lastMillis = Long.parseLong(lastLine);
            if (expiryMillis <= 0 || lastMillis <= 0) {
                return Optional.empty();
            }
            if (!MessageDigest.isEqual(mac(expiryMillis, lastMillis), HexFormat.of().parseHex(macLine))) {
                return Optional.empty();
            }
            if (Instant.now().plus(ROLLBACK_TOLERANCE).isBefore(Instant.ofEpochMilli(lastMillis))) {
                // The wall clock moved back beyond tolerance since the last save — treat
                // the grant as gone and force a re-authorization.
                return Optional.empty();
            }
            return Optional.of(Instant.ofEpochMilli(expiryMillis));
        } catch (Exception e) {
            return Optional.empty();
        }
    }

    /** Persists the grant atomically, keeping the last-seen high-water mark; silent on failure. */
    void save(Instant expiry) {
        save(expiry, Instant.now());
    }

    /** Test seam: explicit last-seen value (simulating a rollback writes a "future" last-seen). */
    void save(Instant expiry, Instant lastSeen) {
        long now = Instant.now().toEpochMilli();
        long lastMillis = Math.max(now, Math.max(lastSeen.toEpochMilli(), persistedHighWater()));
        long expiryMillis = expiry.toEpochMilli();
        String content = FORMAT_LINE + "\nexpiry=" + expiryMillis + "\nlast=" + lastMillis
                + "\nmac=" + HexFormat.of().formatHex(mac(expiryMillis, lastMillis)) + "\n";
        Path temp = file.resolveSibling(file.getFileName() + ".tmp");
        try {
            Files.createDirectories(file.getParent());
            Files.writeString(temp, content, StandardCharsets.UTF_8);
            try {
                Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (Exception unsupported) {
                Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Exception e) {
            // The guard simply re-fetches on the next cycle; nothing to report.
        }
    }

    /** Reads the persisted last-seen value; 0 when absent or unreadable. */
    private long persistedHighWater() {
        try {
            for (String line : Files.readString(file, StandardCharsets.UTF_8).split("\n")) {
                line = line.trim();
                if (line.startsWith("last=")) {
                    return Long.parseLong(line.substring("last=".length()));
                }
            }
        } catch (Exception ignored) {
            // No previous state — the high-water starts at this save's clock.
        }
        return 0;
    }

    private byte[] mac(long expiryMillis, long lastMillis) {
        return LicenseClient.hmac(macKey,
                (STATE_TAG + ":" + expiryMillis + ":" + lastMillis).getBytes(StandardCharsets.UTF_8));
    }
}
