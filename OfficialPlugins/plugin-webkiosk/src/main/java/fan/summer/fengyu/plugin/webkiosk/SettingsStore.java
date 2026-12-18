package fan.summer.fengyu.plugin.webkiosk;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonParseException;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.PosixFilePermission;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;

/**
 * Persists {@link KioskSettings} as JSON in the plugin's private data directory. The file holds
 * the auto-login password, so it is created owner-only where the filesystem supports POSIX
 * permissions (Windows relies on the user-profile ACL of the data directory).
 *
 * <p>A missing or unreadable file yields the defaults rather than an error: a corrupt settings
 * file must not stop the plugin from opening.
 */
class SettingsStore {

    private static final Gson GSON = new GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create();
    private static final Set<PosixFilePermission> OWNER_ONLY = Set.of(PosixFilePermission.OWNER_READ,
            PosixFilePermission.OWNER_WRITE);

    private final Path file;

    SettingsStore(Path file) {
        this.file = file;
    }

    synchronized KioskSettings load() {
        if (!Files.isRegularFile(file)) {
            return KioskSettings.defaults();
        }
        try {
            KioskSettings loaded = GSON.fromJson(Files.readString(file, StandardCharsets.UTF_8), KioskSettings.class);
            return loaded == null ? KioskSettings.defaults() : normalize(loaded);
        } catch (IOException | JsonParseException unreadable) {
            return KioskSettings.defaults();
        }
    }

    synchronized void save(KioskSettings settings) throws IOException {
        Files.createDirectories(file.getParent());
        Path temp = file.resolveSibling(file.getFileName() + ".tmp");
        Files.writeString(temp, GSON.toJson(settings), StandardCharsets.UTF_8);
        restrictToOwner(temp);
        replaceCommitted(temp);
    }

    /**
     * Swaps the freshly written file into place. The atomic rename is preferred (a crash
     * mid-save can never leave a half-written settings file); a filesystem that does not
     * support atomic replacement falls back to a plain replace instead of failing the save.
     */
    void replaceCommitted(Path temp) throws IOException {
        try {
            moveOverTarget(temp, true);
        } catch (AtomicMoveNotSupportedException unsupported) {
            moveOverTarget(temp, false);
        }
    }

    /** One move attempt; package-private so tests can force the atomic variant to be unsupported. */
    void moveOverTarget(Path temp, boolean atomic) throws IOException {
        if (atomic) {
            Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } else {
            Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    /** Fields a hand-edited or older file may leave zeroed fall back to their defaults. */
    static KioskSettings normalize(KioskSettings loaded) {
        KioskSettings d = KioskSettings.defaults();
        List<KioskSettings.EnterStep> steps = normalizeSteps(loaded.enterSteps());
        return new KioskSettings(
                loaded.url() == null ? "" : loaded.url(),
                loaded.heapLimitMb() <= 0 ? d.heapLimitMb() : loaded.heapLimitMb(),
                loaded.nodeLimit() <= 0 ? d.nodeLimit() : loaded.nodeLimit(),
                Math.max(0, loaded.maxSessionMinutes()),
                loaded.checkIntervalSeconds() <= 0 ? d.checkIntervalSeconds() : loaded.checkIntervalSeconds(),
                loaded.minReloadIntervalSeconds() <= 0 ? d.minReloadIntervalSeconds() : loaded.minReloadIntervalSeconds(),
                loaded.autoRelaunch(),
                loaded.autoLogin() == null ? KioskSettings.LoginSettings.DISABLED : loaded.autoLogin(),
                steps,
                loaded.enterStepsEnabled(),
                loaded.enterDoneUrlPattern() == null ? "" : loaded.enterDoneUrlPattern());
    }

    /**
     * Steps a hand-edited or older file may carry in a half-written shape (null list, null fields)
     * fall back to safe values: null list → none, blank selectors dropped, waitMs clamped into
     * range (a missing field deserializes as 0 = no delay), required as read (missing → false).
     */
    static List<KioskSettings.EnterStep> normalizeSteps(List<KioskSettings.EnterStep> raw) {
        if (raw == null) {
            return List.of();
        }
        List<KioskSettings.EnterStep> steps = new ArrayList<>(raw.size());
        for (KioskSettings.EnterStep step : raw) {
            if (step == null || step.selector() == null || step.selector().isBlank()) continue;
            int waitMs = Math.max(KioskSettings.WAIT_MS_MIN,
                    Math.min(KioskSettings.WAIT_MS_MAX, step.waitMs()));
            steps.add(new KioskSettings.EnterStep(step.selector().trim(), waitMs, step.required()));
        }
        return List.copyOf(steps);
    }

    private static void restrictToOwner(Path path) {
        try {
            Files.setPosixFilePermissions(path, OWNER_ONLY);
        } catch (UnsupportedOperationException noPosix) {
            // Windows: the data directory's ACL is the boundary
        } catch (IOException e) {
            // best effort — the settings still saved
        }
    }
}
