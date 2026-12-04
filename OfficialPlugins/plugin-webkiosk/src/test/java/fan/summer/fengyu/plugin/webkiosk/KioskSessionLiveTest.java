package fan.summer.fengyu.plugin.webkiosk;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * End-to-end check of the kiosk against a real Chromium browser — headless, so the test never
 * takes over the display. A local server plays the two roles the plugin exists for: a dashboard
 * that leaks memory on a timer, and a system whose login expires.
 *
 * <p>Not part of the default test run: it needs an installed Chromium-family browser and takes
 * about a minute. Run it with {@code -Dfengyu.kiosk.liveTest=true}.
 */
@EnabledIfSystemProperty(named = "fengyu.kiosk.liveTest", matches = "true")
class KioskSessionLiveTest {

    /** Allocates ~80 MB/s of JavaScript heap, the way a dashboard that never drops old data does. */
    private static final String LEAKY_DASHBOARD = """
            <!doctype html><html><head><title>Leaky Dashboard</title></head><body><h1>dashboard</h1><script>
            window.__leak = [];
            setInterval(function () {
              for (var i = 0; i < 16; i++) window.__leak.push(new Array(262144).fill(1.1));
            }, 400);
            </script></body></html>""";

    private static final String STEADY_PAGE =
            "<!doctype html><html><head><title>Steady Dashboard</title></head><body><h1>steady</h1></body></html>";

    /** Login form with the plain field shapes the automatic login auto-detects. */
    private static final String LOGIN_PAGE = """
            <!doctype html><html><head><title>Sign in</title></head><body>
            <form onsubmit="document.cookie='sid=auto; path=/'; location.href='/still'; return false;">
              <input id="u" name="username" type="text" placeholder="user">
              <input id="p" name="password" type="password" placeholder="password">
              <button type="submit">登录</button>
            </form></body></html>""";

    @TempDir
    Path tmp;

    private HttpServer server;
    private String base;
    private final AtomicInteger cookieRequests = new AtomicInteger();
    private volatile boolean sessionExpires = false;

    private KioskSession session;

    @BeforeAll
    static void needABrowser() {
        Assumptions.assumeTrue(!BrowserResolver.detect().isEmpty(),
                "no Chromium-family browser installed — nothing to drive");
    }

    @BeforeEach
    void startServer() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", this::handle);
        server.start();
        base = "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @AfterEach
    void stopEverything() {
        if (session != null) {
            long pid = session.sample().pid();
            session.close();
            if (pid > 0) {
                ProcessHandle.of(pid).ifPresent(ProcessHandle::destroyForcibly);
            }
        }
        server.stop(0);
    }

    @Test
    void guardReloadsBeforeTheTabHeapIsExhaustedAndKeepsTheLogin() throws Exception {
        session = new KioskSession(settings(base + "/", 128, 30), firstBrowser(), tmp.resolve("profile"),
                tmp.resolve("state.json"), true);

        session.start();

        await(Duration.ofSeconds(40), () -> session.sample().reloadCount() >= 1, "guard should reload once");
        KioskSession.Sample afterReload = session.sample();
        assertEquals(KioskSession.REASON_HEAP, afterReload.lastReloadReason());
        assertEquals(KioskSession.State.RUNNING, afterReload.state());
        assertTrue(afterReload.url().startsWith(base + "/"), "the reload stays on the dashboard: " + afterReload.url());
        // The page was fetched again WITH the cookie the first visit set: a reload keeps the login.
        assertTrue(cookieRequests.get() >= 1, "the reload must carry the session cookie");

        // The page keeps leaking, but the cooldown stops a reload storm.
        Thread.sleep(8_000);
        assertEquals(1, session.sample().reloadCount(), "cooldown must prevent back-to-back reloads");
    }

    @Test
    void manualReloadAndWatchdogRelaunchKeepTheDisplayAlive() throws Exception {
        session = new KioskSession(settings(base + "/still", 4096, 30), firstBrowser(), tmp.resolve("profile"),
                tmp.resolve("state.json"), true);
        session.start();
        long firstPid = session.sample().pid();
        assertTrue(firstPid > 0, "a browser process should be running");

        assertTrue(session.reloadNow(KioskSession.REASON_MANUAL), "manual reload should be accepted");
        assertEquals(1, session.sample().reloadCount());
        assertTrue(cookieRequests.get() >= 1, "the reload is still signed in");

        // Someone closes the window / the browser dies: the watchdog brings the kiosk back.
        ProcessHandle.of(firstPid).ifPresent(ProcessHandle::destroyForcibly);
        await(Duration.ofSeconds(40), () -> {
            KioskSession.Sample s = session.sample();
            return s.state() == KioskSession.State.RUNNING && s.pid() > 0 && s.pid() != firstPid;
        }, "watchdog should relaunch the browser");

        long relaunchedPid = session.sample().pid();
        session.close();
        assertEquals(KioskSession.State.STOPPED, session.state());
        await(Duration.ofSeconds(10), () -> ProcessHandle.of(relaunchedPid).isEmpty(),
                "stop must not leave a browser behind");
    }

    @Test
    void expiredSessionIsSignedInAutomaticallyAndTheDashboardRestored() throws Exception {
        sessionExpires = true; // "/still" now bounces to the login page until the form is submitted
        KioskSettings.LoginSettings login = new KioskSettings.LoginSettings(
                true, "alice", "secret", "", "", "", "");
        KioskSettings s = new KioskSettings(base + "/still", "", 4096, 1_000_000, 0, 1, 30, true, login, "");
        session = new KioskSession(s, firstBrowser(), tmp.resolve("profile"), tmp.resolve("state.json"), true);

        session.start();

        await(Duration.ofSeconds(60), () -> {
            KioskSession.Sample sample = session.sample();
            return sample.url() != null && sample.url().endsWith("/still")
                    && "logged-in".equals(sample.loggedIn())
                    && "Steady Dashboard".equals(sample.title());
        }, "automatic login should bring the dashboard back");
    }

    // ---- the pretend system --------------------------------------------------------------------------------

    private void handle(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getPath();
        String cookie = Optional.ofNullable(exchange.getRequestHeaders().getFirst("Cookie")).orElse("");
        boolean signedIn = cookie.contains("sid=");
        if (signedIn && !path.equals("/login")) {
            cookieRequests.incrementAndGet();
        }
        if (path.equals("/still") && sessionExpires && !signedIn) {
            exchange.getResponseHeaders().add("Location", "/login");
            exchange.sendResponseHeaders(302, -1);
            exchange.close();
            return;
        }
        if (path.equals("/login")) {
            respond(exchange, LOGIN_PAGE, null);
            return;
        }
        // First visit sets the session cookie, exactly like a login the user performed once.
        respond(exchange, path.equals("/still") ? STEADY_PAGE : LEAKY_DASHBOARD, signedIn ? null : "sid=abc; Path=/");
    }

    private static void respond(HttpExchange exchange, String html, String setCookie) throws IOException {
        byte[] body = html.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("Content-Type", "text/html; charset=utf-8");
        if (setCookie != null) {
            exchange.getResponseHeaders().add("Set-Cookie", setCookie);
        }
        exchange.sendResponseHeaders(200, body.length);
        exchange.getResponseBody().write(body);
        exchange.close();
    }

    private static KioskSettings settings(String url, int heapLimitMb, int cooldownSeconds) {
        return new KioskSettings(url, "", heapLimitMb, 5_000_000, 0, 1, cooldownSeconds, true,
                KioskSettings.LoginSettings.DISABLED, "");
    }

    private static BrowserResolver.Candidate firstBrowser() throws IOException {
        return BrowserResolver.resolve(null);
    }

    private static void await(Duration timeout, BooleanSupplier condition, String what) throws InterruptedException {
        long deadline = System.nanoTime() + timeout.toNanos();
        while (System.nanoTime() < deadline) {
            if (condition.getAsBoolean()) {
                return;
            }
            Thread.sleep(250);
        }
        throw new AssertionError("timed out: " + what);
    }
}
