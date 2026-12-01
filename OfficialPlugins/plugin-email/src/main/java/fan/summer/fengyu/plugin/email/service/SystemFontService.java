package fan.summer.fengyu.plugin.email.service;

import fan.summer.fengyu.sdk.PluginMessages;

import java.awt.GraphicsEnvironment;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Enumerates the font families installed on this machine (headless AWT) so the compose editor can
 * offer real system fonts. The worker runs on the same machine as the editor UI (desktop sidecar
 * or loopback browser session), so the family names match what the rendering engine resolves.
 */
public final class SystemFontService {
    private static final PluginMessages MSGS =
            PluginMessages.forClassLoader(PluginMessages.DEFAULT_BASE_NAME, SystemFontService.class);

    /** Java logical font aliases: mapped aliases, not installed families, so they never reach the editor. */
    private static final Set<String> LOGICAL_FONTS = Set.of("Dialog", "DialogInput", "Monospaced", "SansSerif", "Serif");

    private volatile List<String> cached;

    /** Family names, case-insensitively sorted; enumerated once per worker process. */
    public List<String> list() {
        List<String> value = cached;
        if (value != null) return value;
        synchronized (this) {
            if (cached == null) cached = enumerate();
            return cached;
        }
    }

    private static List<String> enumerate() {
        try {
            System.setProperty("java.awt.headless", System.getProperty("java.awt.headless", "true"));
            String[] names = GraphicsEnvironment.getLocalGraphicsEnvironment()
                    .getAvailableFontFamilyNames(Locale.getDefault());
            return Arrays.stream(names)
                    .filter(name -> !name.isBlank() && !LOGICAL_FONTS.contains(name))
                    .distinct()
                    .sorted(String.CASE_INSENSITIVE_ORDER)
                    .toList();
        } catch (Throwable error) {
            // A fontconfig-less server or a runtime without java.desktop must fail cleanly: the
            // summary tells the editor to fall back to its built-in family list.
            throw new IllegalStateException(MSGS.format("em.fonts.unavailable"), error);
        }
    }
}
