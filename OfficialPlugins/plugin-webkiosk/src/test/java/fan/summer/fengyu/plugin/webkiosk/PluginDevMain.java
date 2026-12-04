package fan.summer.fengyu.plugin.webkiosk;

import fan.summer.fengyu.devkit.PluginDevServer;

import java.nio.file.Path;

/**
 * IDE-debug entry point for the Web Kiosk worker.
 *
 * <p>Run this class's {@code main()} from the IDE's <strong>Debug</strong> action. It starts the
 * devkit's {@link PluginDevServer} on loopback TCP with the same handlers as the production
 * worker; the {@code @infinia/plugin-dev} Vite plugin in {@code ui-src/vite.config.ts} forwards
 * {@code rpc.invoke} from the UI here, so breakpoints in {@link WebKioskRpcHandlers} fire directly.
 *
 * <p>Lives under {@code src/test/java} so it never ships in the shaded production JAR. Set
 * {@code FENGYU_PLUGIN_DATA_DIR} in the run configuration to choose where the browser profile and
 * settings go; override the port with {@code -Dfengyu.dev.port=<n>}.
 */
public final class PluginDevMain {
    private PluginDevMain() {}

    public static void main(String[] args) throws Exception {
        WebKioskRpcHandlers handlers = new WebKioskRpcHandlers(WebKioskWorkerMain.dataDir());
        PluginDevServer server = PluginDevServer.builder()
                .worker(WebKioskWorkerMain.worker(handlers))
                .host("127.0.0.1")
                .port(Integer.getInteger("fengyu.dev.port", 24057))
                .pluginRoot(Path.of(System.getProperty("user.dir")))
                .start();
        server.await();
    }
}
