package fan.summer.fengyu.plugin.webkiosk;

import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Enforces the official SDK worker pattern: the webkiosk package registers its RPC methods through
 * {@code JsonRpcWorker#method(...)} with the generated {@code PluginMethods} constants, never
 * hand-rolling its own RPC loop or shadowing SDK protocol types.
 */
class OfficialSdkUsageTest {
    private static final Path SOURCE = Path.of("src/main/java/fan/summer/fengyu/plugin/webkiosk");

    @Test
    void workerUsesTypedMethodRegistration() throws IOException {
        String allSource = readJavaSources();
        Pattern shadows = Pattern.compile("\\b(?:class|record|interface)\\s+(?:JsonRpcWorker|PluginHandler|RpcContext)\\b");

        assertFalse(shadows.matcher(allSource).find(), "webkiosk package must not shadow official SDK types");
        // The protocol stream is owned by the SDK: the package never reads stdin itself (its one
        // readLine drains the *browser's* stderr, which is a different stream).
        assertFalse(allSource.contains("System.in"), "webkiosk package must not implement a JSON-RPC loop");
        assertTrue(allSource.contains("import fan.summer.fengyu.sdk.JsonRpcWorker;"),
                "webkiosk package must use the official SDK worker runtime");
        assertTrue(allSource.contains("import fan.summer.webkiosk.generated.PluginMethods;"),
                "webkiosk package must register methods via the generated PluginMethods constants");
        assertTrue(allSource.contains(".method("),
                "webkiosk package must register handlers via the typed worker.method(...) API");
    }

    private static String readJavaSources() throws IOException {
        try (var paths = Files.walk(SOURCE)) {
            return paths.filter(path -> path.toString().endsWith(".java"))
                    .sorted().map(OfficialSdkUsageTest::read).reduce("", (left, right) -> left + "\n" + right);
        }
    }

    private static String read(Path path) {
        try { return Files.readString(path); }
        catch (IOException e) { throw new IllegalStateException(e); }
    }
}
