package fan.summer.fengyu.fleet;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;

/**
 * What the terminal knows about its own runtime shape (fleet-protocol.md §1 terminal
 * attributes + §5.4 update.apply eligibility): install type, running app version, and the
 * platform/arch a fleet app package must match. Detected once per command execution and
 * injectable in tests so eligibility branches are deterministic.
 *
 * <p><b>Install type</b> ({@code user-dir} = this deployment owns its installation tree and
 * can be updated in place; {@code system} = a shell/package manager owns it):
 *
 * <ul>
 *   <li>{@code fengyu.update.portable=true} — the portable launcher scripts (run.sh /
 *       run.bat) set the same property {@code UpdateCheckService} uses; a {@code java -jar}
 *       deployment anchored to its own working directory.</li>
 *   <li>Desktop with-JRE installs — the JVM runs from the bundled JRE
 *       ({@code java.home = <resources>/jre}), so the electron-builder markers beside it
 *       name the exact desktop shape: {@code fengyu-portable-zip} (Windows portable) or
 *       {@code fengyu-linux-portable} (UOS/Linux portable) → {@code user-dir};
 *       {@code package-type} (deb) → {@code system}.</li>
 *   <li>{@code APPIMAGE} env (AppImage), NSIS installs and every unrecognized shape →
 *       {@code system}. The shell still re-checks the real desktop shape at
 *       {@code app_update_apply} (§5.5) and refuses what it cannot apply, so a misdetection
 *       degrades to a refused update, never to a broken one.</li>
 * </ul>
 */
record FleetRuntimeInfo(String installType, String appVersion, String platform, String arch) {

    static final String USER_DIR = "user-dir";
    static final String SYSTEM = "system";

    /** Windows portable / UOS portable electron-builder markers (after-pack.cjs). */
    private static final String WINDOWS_PORTABLE_MARKER = "fengyu-portable-zip";
    private static final String LINUX_PORTABLE_MARKER = "fengyu-linux-portable";
    /** deb marker written by electron-builder beside the bundled JRE. */
    private static final String DEB_PACKAGE_MARKER = "package-type";

    /** Detects everything from the live JVM (production path). */
    static FleetRuntimeInfo detect() {
        return new FleetRuntimeInfo(detectInstallType(), FleetStatusCollector.appVersion(),
                detectPlatform(), detectArch());
    }

    /**
     * The install type of the RUNNING JVM (see the class javadoc). {@code user-dir} only for
     * deployments this agent can hand a verified portable archive to.
     */
    static String detectInstallType() {
        if (Boolean.parseBoolean(System.getProperty("fengyu.update.portable"))) {
            return USER_DIR;
        }
        Path resources = bundledResourcesDirectory();
        if (resources != null) {
            if (Files.isRegularFile(resources.resolve(WINDOWS_PORTABLE_MARKER))
                    || Files.isRegularFile(resources.resolve(LINUX_PORTABLE_MARKER))) {
                return USER_DIR;
            }
            if (Files.isRegularFile(resources.resolve(DEB_PACKAGE_MARKER))) {
                return SYSTEM;
            }
        }
        // AppImage (APPIMAGE env), NSIS and every unrecognized shape are shell-managed.
        // The shell re-checks the exact desktop shape at app_update_apply (§5.5) and
        // refuses what it cannot apply, so the default degrades safely.
        return SYSTEM;
    }

    /** {@code <java.home>/..} when the JVM runs from the desktop's bundled JRE, else null. */
    private static Path bundledResourcesDirectory() {
        String home = System.getProperty("java.home");
        if (home == null || home.isBlank()) {
            return null;
        }
        Path parent = Path.of(home).getParent();
        return parent == null ? null : parent.toAbsolutePath().normalize();
    }

    /**
     * The fleet platform vocabulary (§5.2: {@code windows} | {@code linux}). macOS and any
     * other OS never match a fleet app package → {@code "other"} fails eligibility closed.
     */
    static String detectPlatform() {
        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        if (os.contains("win")) {
            return "windows";
        }
        if (os.contains("linux")) {
            return "linux";
        }
        return "other";
    }

    /** JVM arch normalized to the fleet vocabulary (§5.2: {@code x64} | {@code arm64}). */
    static String detectArch() {
        String raw = System.getProperty("os.arch", "").toLowerCase(Locale.ROOT);
        return switch (raw) {
            case "amd64", "x86_64" -> "x64";
            case "aarch64", "arm64" -> "arm64";
            default -> raw;
        };
    }
}
