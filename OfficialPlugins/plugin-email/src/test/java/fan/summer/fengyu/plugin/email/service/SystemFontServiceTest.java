package fan.summer.fengyu.plugin.email.service;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class SystemFontServiceTest {
    @Test
    void listsSortedSystemFamiliesWithoutJavaLogicalAliases() {
        List<String> families = new SystemFontService().list();

        assertFalse(families.isEmpty(), "a desktop/CI runtime always exposes at least one installed family");
        for (String logical : List.of("Dialog", "DialogInput", "Monospaced", "SansSerif", "Serif")) {
            assertFalse(families.contains(logical), logical + " is a Java alias, not an installed family");
        }
        assertEquals(families.stream().sorted(String.CASE_INSENSITIVE_ORDER).toList(), families,
            "families must be case-insensitively sorted for the editor dropdown");
        assertTrue(families.stream().noneMatch(String::isBlank));
    }

    @Test
    void enumeratesOncePerWorkerProcess() {
        SystemFontService service = new SystemFontService();
        assertEquals(service.list(), service.list());
    }
}
