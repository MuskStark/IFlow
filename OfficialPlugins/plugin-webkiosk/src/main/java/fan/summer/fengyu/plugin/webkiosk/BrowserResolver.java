package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.webkiosk.contract.WebKioskContract.BrowserInfo;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;

/**
 * Locates a Chromium-based browser to drive. Chromium-family executables are required because the
 * kiosk relies on the {@code --kiosk} switch and the DevTools protocol; Firefox and legacy
 * EdgeHTML are not candidates. Results are ordered by preference, Edge first (preinstalled on
 * every supported Windows) then Chrome, Chromium and the common domestic builds.
 */
public final class BrowserResolver {

    /** A browser found on this machine. */
    public record Candidate(String name, String path) {
        public BrowserInfo toInfo() {
            return new BrowserInfo(name, path);
        }
    }

    /**
     * Filesystem layout the probe reads; {@link #currentLayout()} derives it from this process.
     * {@code appDirs} are the macOS application-bundle roots.
     */
    record SystemLayout(String os, Path home, Map<String, String> env, List<Path> binDirs, List<Path> appDirs) {}

    private record Probe(String name, Path path) {}

    private static final String[][] LINUX_ON_PATH = {
            { "Microsoft Edge", "microsoft-edge" },
            { "Microsoft Edge", "microsoft-edge-stable" },
            { "Google Chrome", "google-chrome" },
            { "Google Chrome", "google-chrome-stable" },
            { "Chromium", "chromium" },
            { "Chromium", "chromium-browser" },
            { "UOS Browser", "uos-browser" },
            { "360 Browser", "browser360-cn" },
            { "Brave", "brave-browser" },
    };

    private BrowserResolver() {}

    /** Scans this machine, most preferred browser first. Only existing executables are reported. */
    public static List<Candidate> detect() {
        return detect(currentLayout());
    }

    /**
     * Resolves the browser to launch: an explicit {@code override} (must exist), otherwise the
     * first detected candidate.
     *
     * @throws IOException when the override does not exist or no browser is installed
     */
    public static Candidate resolve(String override) throws IOException {
        if (override != null && !override.isBlank()) {
            Path path = Path.of(override.trim());
            if (!Files.isRegularFile(path)) {
                throw new IOException("browser not found: " + path);
            }
            return new Candidate(nameFor(path.getFileName().toString()), path.toAbsolutePath().toString());
        }
        return first(detect()).orElseThrow(() -> new IOException("no Chromium-based browser found"));
    }

    static List<Candidate> detect(SystemLayout layout) {
        String os = layout.os();
        Map<String, Candidate> found = new LinkedHashMap<>();
        for (Probe probe : probes(os, layout)) {
            if (isExecutable(probe.path(), os)) {
                found.computeIfAbsent(probe.name(), name -> new Candidate(name, probe.path().toString()));
            }
        }
        return new ArrayList<>(found.values());
    }

    private static List<Probe> probes(String os, SystemLayout layout) {
        if (os.contains("win")) {
            return windowsProbes(layout);
        }
        if (os.contains("mac")) {
            return macProbes(layout.home(), layout.appDirs());
        }
        return linuxProbes(layout.binDirs());
    }

    private static List<Probe> windowsProbes(SystemLayout layout) {
        Map<String, String> env = layout.env();
        Path pf86 = envPath(env, "ProgramFiles(x86)", envPath(env, "ProgramW6432", null));
        Path pf = envPath(env, "ProgramFiles", pf86);
        Path local = envPath(env, "LOCALAPPDATA", layout.home().resolve("AppData/Local"));
        List<Path> bases = nonNull(pf86, pf, local);
        List<Probe> out = new ArrayList<>();
        for (Path base : bases) {
            out.add(new Probe("Microsoft Edge", base.resolve("Microsoft/Edge/Application/msedge.exe")));
        }
        for (Path base : nonNull(pf, pf86, local)) {
            out.add(new Probe("Google Chrome", base.resolve("Google/Chrome/Application/chrome.exe")));
        }
        out.add(new Probe("Chromium", local.resolve("Chromium/Application/chrome.exe")));
        return out;
    }

    private static List<Probe> macProbes(Path home, List<Path> appDirs) {
        List<Probe> out = new ArrayList<>();
        List<Path> bases = new ArrayList<>(appDirs);
        bases.add(home.resolve("Applications"));
        // Browser-major order: an Edge in ~/Applications still outranks a Chrome in /Applications,
        // the same preference the Windows probe applies across its install roots.
        for (String[][] bundle : new String[][][] {
                { { "Microsoft Edge", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge" } },
                { { "Google Chrome", "Google Chrome.app/Contents/MacOS/Google Chrome" } },
                { { "Chromium", "Chromium.app/Contents/MacOS/Chromium" } },
        }) {
            for (Path base : bases) {
                out.add(new Probe(bundle[0][0], base.resolve(bundle[0][1])));
            }
        }
        return out;
    }

    private static List<Probe> linuxProbes(List<Path> binDirs) {
        List<Probe> out = new ArrayList<>();
        out.add(new Probe("Microsoft Edge", Path.of("/opt/microsoft/msedge/msedge")));
        out.add(new Probe("Google Chrome", Path.of("/opt/google/chrome/chrome")));
        for (String[] entry : LINUX_ON_PATH) {
            for (Path dir : binDirs) {
                out.add(new Probe(entry[0], dir.resolve(entry[1])));
            }
        }
        return out;
    }

    private static SystemLayout currentLayout() {
        Map<String, String> env = System.getenv();
        List<Path> binDirs = new ArrayList<>();
        for (String dir : env.getOrDefault("PATH", "").split(java.io.File.pathSeparator)) {
            if (!dir.isBlank()) {
                binDirs.add(Path.of(dir.trim()));
            }
        }
        return new SystemLayout(
                System.getProperty("os.name", "").toLowerCase(Locale.ROOT),
                Path.of(System.getProperty("user.home")),
                env,
                binDirs,
                List.of(Path.of("/Applications")));
    }

    /** A display name derived from an executable file name ({@code msedge.exe} → Microsoft Edge). */
    static String nameFor(String fileName) {
        String base = fileName.toLowerCase(Locale.ROOT).replaceAll("\\.(exe|cmd|bat)$", "");
        if (base.contains("edge")) return "Microsoft Edge";
        if (base.contains("chromium")) return "Chromium";
        if (base.contains("chrome")) return "Google Chrome";
        if (base.contains("360")) return "360 Browser";
        if (base.contains("uos")) return "UOS Browser";
        if (base.contains("brave")) return "Brave";
        return fileName;
    }

    private static boolean isExecutable(Path path, String os) {
        if (!Files.isRegularFile(path)) {
            return false;
        }
        if (os.contains("win")) {
            return true;
        }
        // macOS app bundles may ship the binary without the executable bit reported through some
        // volume types; anything inside Contents/MacOS of an existing .app counts as launchable.
        return Files.isExecutable(path) || path.toString().contains(".app/Contents/MacOS/");
    }

    private static Path envPath(Map<String, String> env, String key, Path fallback) {
        String value = env.get(key);
        return value == null || value.isBlank() ? fallback : Path.of(value);
    }

    private static List<Path> nonNull(Path... paths) {
        List<Path> out = new ArrayList<>();
        for (Path p : paths) {
            if (p != null && !out.contains(p)) {
                out.add(p);
            }
        }
        return out;
    }

    static Optional<Candidate> first(List<Candidate> candidates) {
        return candidates.isEmpty() ? Optional.empty() : Optional.of(candidates.get(0));
    }
}
