package fan.summer.fengyu.plugin.webkiosk;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

/**
 * One running kiosk: the browser process, its DevTools connection, the memory guard and the
 * relaunch watchdog.
 *
 * <p>Threading model. The DevTools listener callbacks are delivered serially on the HTTP client's
 * thread, so they only forward to a single-threaded {@linkplain #executor executor}; everything
 * that blocks on a protocol answer (sampling, automatic login, relaunch) runs there. RPC threads
 * ({@link #reloadNow}, {@link #close}) and the process-exit callback coordinate with that thread
 * through {@link #lock}, which guards the process/connection pair and state transitions. Reloads
 * are the exception: they wait on the page for up to a minute, so they run on whichever thread
 * asked (RPC or guard) WITHOUT the lock, serialized by a {@link #reloadBusy} flag, and a stop or
 * a relaunch that replaces the captured connection voids the in-flight reload. Volatile fields
 * carry the status snapshot and need no lock.
 *
 * <p>Fullscreen and login survive every recovery path on purpose: the window is always launched
 * with {@code --kiosk} against the same {@code --user-data-dir}, a guard reload is a plain page
 * reload (cookies and storage stay), and after any load that lands on the login page the stored
 * credentials are replayed before the dashboard URL is restored.
 */
final class KioskSession implements AutoCloseable {

    enum State { RUNNING, STOPPED, ERROR }

    /** Reason codes recorded with a guard reload. */
    static final String REASON_HEAP = "heap";
    static final String REASON_NODES = "nodes";
    static final String REASON_AGE = "age";
    static final String REASON_MANUAL = "manual";
    static final String REASON_RENDERER_CRASH = "renderer-crashed";

    /** A launch that survives this long resets the relaunch backoff. */
    private static final long STABLE_LAUNCH_MS = 60_000L;
    /** No guard reload while the page is still settling after a load (heap metrics lag the reload). */
    private static final long SETTLE_MS = 10_000L;
    private static final long MB = 1024L * 1024L;
    private static final int STDERR_TAIL_LINES = 40;
    /** The synthetic event {@link CdpClient} emits when the DevTools connection drops. */
    private static final String CDP_DISCONNECTED = "__disconnected";

    private static final Logger log = LoggerFactory.getLogger(KioskSession.class);

    /** Immutable status snapshot for the RPC layer. */
    record Sample(State state, String url, String title, long heapUsedBytes, long heapLimitBytes, long nodes,
                  String loggedIn, long launchedAtMs, long reloadCount, String lastReloadReason,
                  String lastReloadAt, String lastError, String browserName, String browserPath, long pid) {
        int heapUsedMb() { return (int) (heapUsedBytes / MB); }
        int heapSizeLimitMb() { return (int) (heapLimitBytes / MB); }
    }

    /**
     * Extra arguments a user may not override through {@code extraArgs}: they would silently break
     * the kiosk's own wiring ({@code --user-data-dir}, the DevTools port), defeat it
     * ({@code --headless}, {@code --incognito} drops the persisted login) or weaken the browser
     * without the user knowing it ({@code --remote-allow-origins} lets any page drive the kiosk
     * over DevTools, {@code --disable-web-security}, {@code --enable-automation}).
     */
    private static final Pattern RESERVED_ARG = Pattern.compile(
            "--(user-data-dir|remote-debugging-port|remote-debugging-pipe|remote-allow-origins|headless|incognito|guest"
                    + "|enable-automation|disable-web-security|disable-site-isolation-trials)(=.*)?");

    private static final String INFO_SCRIPT =
            "({ href: location.href, title: document.title, limit: (performance && performance.memory ? performance.memory.jsHeapSizeLimit : 0) })";

    private final Object lock = new Object();
    private final ScheduledExecutorService executor;
    private final AtomicBoolean afterLoadRunning = new AtomicBoolean();
    private final AtomicBoolean reloadBusy = new AtomicBoolean();
    private final Deque<String> stderrTail = new ArrayDeque<>();

    private volatile KioskSettings settings;
    private final BrowserResolver.Candidate browser;
    private final Path profileDir;
    private final Path stateFile;
    private final boolean headless;

    private volatile Process process;
    private volatile CdpClient cdp;
    private volatile int debugPort;
    private volatile ScheduledFuture<?> sampleTask;
    private volatile boolean stopRequested;

    private volatile State state = State.STOPPED;
    private volatile long launchedAtMs;
    private volatile long reloadCount;
    private volatile String lastReloadReason;
    private volatile long lastReloadAtMs;
    private volatile String lastReloadAtIso;
    private volatile String lastError;
    private volatile long heapUsedBytes;
    private volatile long heapLimitBytes;
    private volatile long nodes;
    private volatile String currentUrl = "";
    private volatile String currentTitle = "";
    private volatile String loggedIn = "unknown";
    private volatile long settleUntilMs;
    private volatile String persistedUrl;
    /** Written by {@link #start} (RPC thread) and the guard thread; volatile for visibility. */
    private volatile int relaunchBackoff;

    KioskSession(KioskSettings settings, BrowserResolver.Candidate browser, Path profileDir, Path stateFile) {
        this(settings, browser, profileDir, stateFile, false);
    }

    /** {@code headless} replaces the kiosk window with a headless browser (tests only — never ships). */
    KioskSession(KioskSettings settings, BrowserResolver.Candidate browser, Path profileDir, Path stateFile,
                 boolean headless) {
        this.settings = settings;
        this.browser = browser;
        this.profileDir = profileDir;
        this.stateFile = stateFile;
        this.headless = headless;
        this.executor = Executors.newSingleThreadScheduledExecutor(daemonFactory());
    }

    /** Launches the browser and starts the guard. A second call on a running session is a no-op. */
    void start() throws IOException, InterruptedException {
        synchronized (lock) {
            if (state == State.RUNNING) {
                return;
            }
            stopRequested = false;
            relaunchBackoff = 0;
            lastError = null;
            state = State.ERROR;
            launchLocked(urlForLaunch());
            state = State.RUNNING;
            beginMonitoring();
        }
    }

    /**
     * Kicks off the guard after a launch: the first memory sample, and one login check. The
     * check is needed because {@code Page.enable} does not replay a load that already finished —
     * a launch straight onto a login page would otherwise never reach {@link #afterLoad}.
     */
    private void beginMonitoring() {
        scheduleSample(2);
        try {
            executor.schedule(this::afterLoad, 3, TimeUnit.SECONDS);
        } catch (RejectedExecutionException stopped) {
            // close() raced us
        }
    }

    /** Reload thresholds are re-read on every sample, so an update applies without a restart. */
    void updateSettings(KioskSettings next) {
        this.settings = next;
    }

    /** Issues a reload right now; false when the kiosk is not running or connected, or when another reload is still in flight. */
    boolean reloadNow(String reason) {
        try {
            return attemptReload(reason);
        } catch (RuntimeException e) {
            lastError = "reload failed: " + e.getMessage();
            log.warn("kiosk reload failed: {}", e.toString());
            return false;
        }
    }

    Sample sample() {
        Process alive = process;
        return new Sample(state, currentUrl, currentTitle, heapUsedBytes, heapLimitBytes, nodes, loggedIn,
                launchedAtMs, reloadCount, lastReloadReason, lastReloadAtIso, lastError, browser.name(),
                browser.path(), alive == null ? 0 : alive.pid());
    }

    State state() {
        return state;
    }

    /** User stop: closes the window and the guard. The profile is kept for the next start. */
    @Override
    public void close() {
        stopRequested = true;
        executor.shutdownNow();
        synchronized (lock) {
            state = State.STOPPED;
            killLocked();
        }
        log.info("kiosk stopped; login profile kept at {}", profileDir.getFileName());
    }

    // ---- launch ---------------------------------------------------------------------------------------------

    /**
     * Command line for the browser. {@code --kiosk} is the fullscreen lock (Esc and F11 do not
     * leave it); {@code --remote-debugging-port=0} makes Chromium pick a free loopback port and
     * publish it in {@code DevToolsActivePort} inside the profile, which needs no port planning.
     * {@code --enable-automation} is deliberately absent — it would show the "controlled by
     * automated test software" infobar in the kiosk.
     */
    static List<String> buildCommand(String executable, Path profileDir, String url, KioskSettings settings,
                                     boolean headless) {
        List<String> command = new ArrayList<>();
        command.add(executable);
        command.add(headless ? "--headless=new" : "--kiosk");
        command.add("--user-data-dir=" + profileDir);
        command.add("--remote-debugging-port=0");
        command.add("--no-first-run");
        command.add("--no-default-browser-check");
        command.add("--disable-session-crashed-bubble");
        command.add("--disable-features=TranslateUI");
        command.add("--autoplay-policy=no-user-gesture-required");
        command.add("--overscroll-history-navigation=disabled");
        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        if (os.contains("linux")) {
            command.add("--password-store=basic"); // no keyring prompt on minimal / UOS installs
        } else if (os.contains("mac")) {
            command.add("--use-mock-keychain");
        }
        for (String extra : settings.extraArgsList()) {
            if (!RESERVED_ARG.matcher(extra).matches()) {
                command.add(extra);
            }
        }
        command.add(url);
        return command;
    }

    private void launchLocked(String url) throws IOException, InterruptedException {
        Files.createDirectories(profileDir);
        // A stale port file from an earlier run must not be mistaken for this launch.
        Files.deleteIfExists(profileDir.resolve("DevToolsActivePort"));
        List<String> command = buildCommand(browser.path(), profileDir, url, settings, headless);
        log.info("launching kiosk browser {} for {}", browser.name(), originOf(url));
        Process launched = new ProcessBuilder(command).directory(profileDir.toFile()).start();
        process = launched;
        stderrTail.clear();
        drain(launched.getInputStream(), null);
        drain(launched.getErrorStream(), stderrTail);
        launched.onExit().whenComplete((dead, error) -> onProcessExit(dead));
        try {
            int port = awaitDebugPort(launched, Duration.ofSeconds(25));
            debugPort = port;
            CdpClient client = connectPage(port);
            cdp = client;
            client.onEvent(this::onCdpEvent);
            client.call("Page.enable", new JsonObject(), Duration.ofSeconds(10));
            client.call("Performance.enable", new JsonObject(), Duration.ofSeconds(10));
            launchedAtMs = System.currentTimeMillis();
            heapUsedBytes = 0;
            heapLimitBytes = 0;
            nodes = 0;
            currentUrl = url;
            currentTitle = "";
            log.info("kiosk browser up: pid={} devtoolsPort={}", launched.pid(), port);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            killLocked();
            throw e;
        } catch (IOException e) {
            killLocked();
            throw e;
        }
    }

    private int awaitDebugPort(Process launched, Duration timeout) throws IOException, InterruptedException {
        Path portFile = profileDir.resolve("DevToolsActivePort");
        long deadline = System.currentTimeMillis() + timeout.toMillis();
        while (System.currentTimeMillis() < deadline) {
            if (!launched.isAlive()) {
                throw new IOException("browser exited with code " + launched.exitValue() + stderrSuffix());
            }
            if (Files.isRegularFile(portFile)) {
                List<String> lines = Files.readAllLines(portFile, StandardCharsets.UTF_8);
                String first = lines.isEmpty() ? "" : lines.get(0).trim();
                if (first.matches("\\d{1,5}")) {
                    return Integer.parseInt(first);
                }
            }
            Thread.sleep(150);
        }
        throw new IOException("browser did not open its DevTools port in time" + stderrSuffix());
    }

    /**
     * Attaches to the dashboard page target. A fresh profile may also open an internal page
     * (a welcome or new-tab page); the first real http(s) page is the dashboard and the rest are
     * closed so the kiosk shows exactly one page.
     */
    private CdpClient connectPage(int port) throws IOException, InterruptedException {
        long deadline = System.currentTimeMillis() + 15_000;
        HttpClient http = CdpClient.sharedHttp();
        URI listUri = URI.create("http://127.0.0.1:" + port + "/json/list");
        while (System.currentTimeMillis() < deadline) {
            HttpResponse<String> response = http.send(
                    HttpRequest.newBuilder(listUri).GET().timeout(Duration.ofSeconds(5)).build(),
                    HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() == 200) {
                JsonArray targets = JsonParser.parseString(response.body()).getAsJsonArray();
                JsonObject chosen = null;
                List<String> others = new ArrayList<>();
                for (JsonElement element : targets) {
                    JsonObject target = element.getAsJsonObject();
                    if (!"page".equals(text(target, "type"))) {
                        continue;
                    }
                    if (chosen == null && text(target, "url").startsWith("http")
                            && !text(target, "webSocketDebuggerUrl").isBlank()) {
                        chosen = target;
                    } else {
                        others.add(text(target, "id"));
                    }
                }
                if (chosen != null) {
                    for (String id : others) {
                        closeTarget(http, URI.create("http://127.0.0.1:" + port + "/json/close/" + id));
                    }
                    return CdpClient.connect(URI.create(text(chosen, "webSocketDebuggerUrl")));
                }
            }
            Thread.sleep(200);
        }
        throw new IOException("browser opened no page to attach to" + stderrSuffix());
    }

    private void closeTarget(HttpClient http, URI uri) {
        try {
            http.send(HttpRequest.newBuilder(uri).GET().timeout(Duration.ofSeconds(5)).build(),
                    HttpResponse.BodyHandlers.discarding());
        } catch (IOException | InterruptedException e) {
            if (e instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            log.debug("could not close an extra browser page: {}", e.toString());
        }
    }

    private void killLocked() {
        Process alive = process;
        CdpClient client = cdp;
        process = null;
        cdp = null;
        if (client != null) {
            client.close();
        }
        if (alive != null) {
            alive.toHandle().descendants().forEach(ProcessHandle::destroyForcibly);
            alive.destroyForcibly();
            try {
                alive.waitFor(5, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    // ---- recovery -------------------------------------------------------------------------------------------

    private void onProcessExit(Process dead) {
        submit(() -> {
            synchronized (lock) {
                if (dead != process) {
                    return; // a killed predecessor or a superseded process — not ours
                }
                process = null;
                CdpClient client = cdp;
                cdp = null;
                if (client != null) {
                    client.close();
                }
                if (stopRequested) {
                    state = State.STOPPED;
                    return;
                }
                lastError = "browser exited (code " + dead.exitValue() + ")" + stderrSuffix();
                log.warn("kiosk browser exited (code {}); {}", dead.exitValue(),
                        settings.autoRelaunch() ? "relaunching" : "auto-relaunch is off");
                if (!settings.autoRelaunch()) {
                    state = State.STOPPED;
                    return;
                }
                state = State.ERROR;
                scheduleRelaunchLocked();
            }
        });
    }

    private void onCdpEvent(CdpClient.Event event) {
        switch (event.method()) {
            case "Inspector.targetCrashed" -> submit(this::recoverRendererCrash);
            case "Page.loadEventFired" -> submit(this::afterLoad);
            case CDP_DISCONNECTED -> submit(this::reconnectOrRelaunch);
            default -> { }
        }
    }

    /**
     * A crashed tab shows "Aw, Snap" in a kiosk. Ask the browser to reload it first (it starts a
     * fresh renderer); if the reload is not possible, relaunch the whole browser.
     */
    private void recoverRendererCrash() {
        if (stopRequested || state != State.RUNNING) {
            return;
        }
        log.warn("kiosk page renderer crashed; recovering");
        lastError = "page renderer crashed; recovered by reload";
        try {
            if (!attemptReload(REASON_RENDERER_CRASH)) {
                return; // another reload (e.g. a manual one) is already renewing the page
            }
        } catch (RuntimeException reloadFailed) {
            synchronized (lock) {
                if (stopRequested) {
                    state = State.STOPPED; // close() raced the recovery: a stop, not a failure
                    return;
                }
                try {
                    relaunchLocked("renderer crash");
                } catch (InterruptedException stopped) {
                    Thread.currentThread().interrupt();
                    state = State.STOPPED;
                }
            }
        }
    }

    private void reconnectOrRelaunch() {
        synchronized (lock) {
            if (stopRequested || state != State.RUNNING) {
                return;
            }
            Process alive = process;
            if (alive == null || !alive.isAlive()) {
                return; // the process-exit path owns recovery
            }
            try {
                CdpClient client = connectPage(debugPort);
                cdp = client;
                client.onEvent(this::onCdpEvent);
                client.call("Page.enable", new JsonObject(), Duration.ofSeconds(10));
                client.call("Performance.enable", new JsonObject(), Duration.ofSeconds(10));
                log.info("kiosk DevTools connection restored");
            } catch (Exception e) {
                try {
                    relaunchLocked("lost DevTools connection");
                } catch (InterruptedException stopped) {
                    Thread.currentThread().interrupt();
                    state = State.STOPPED;
                }
                return;
            }
        }
        // While the connection was down the page may have navigated (e.g. onto the login page),
        // and Page.enable does not replay that load — run the same post-load check a launch does.
        submit(this::afterLoad);
    }

    private void relaunchLocked(String why) throws InterruptedException {
        killLocked();
        if (stopRequested) {
            state = State.STOPPED; // close() arrived while a relaunch was pending: stop, don't launch
            return;
        }
        try {
            launchLocked(urlForLaunch());
            state = State.RUNNING;
            beginMonitoring();
            log.info("kiosk relaunched after {}", why);
        } catch (IOException | RuntimeException e) {
            if (stopRequested) {
                state = State.STOPPED; // close() interrupted the launch: a stop, not a failure
                return;
            }
            lastError = "relaunch failed: " + e.getMessage();
            log.warn("kiosk relaunch failed: {}", e.toString());
            state = State.ERROR;
            scheduleRelaunchLocked();
        }
    }

    /** Backoff 2s, 4s, … capped at 60s, so a browser that cannot start never spins the CPU. */
    private void scheduleRelaunchLocked() {
        if (stopRequested) {
            return;
        }
        long delaySeconds = Math.min(60L, 2L << Math.min(relaunchBackoff, 5));
        relaunchBackoff++;
        try {
            executor.schedule(() -> {
                synchronized (lock) {
                    if (stopRequested || process != null) {
                        return;
                    }
                    try {
                        relaunchLocked("watchdog");
                    } catch (InterruptedException stopped) {
                        Thread.currentThread().interrupt();
                        state = State.STOPPED;
                    }
                }
            }, delaySeconds, TimeUnit.SECONDS);
        } catch (RejectedExecutionException shuttingDown) {
            // stop() raced us — nothing to relaunch
        }
    }

    // ---- memory guard ---------------------------------------------------------------------------------------

    private void scheduleSample(long delaySeconds) {
        ScheduledFuture<?> previous = sampleTask;
        if (previous != null) {
            previous.cancel(false);
        }
        if (stopRequested) {
            return;
        }
        try {
            sampleTask = executor.schedule(this::sampleOnce, delaySeconds, TimeUnit.SECONDS);
        } catch (RejectedExecutionException shuttingDown) {
            // stopped
        }
    }

    private void sampleOnce() {
        KioskSettings current = settings;
        try {
            CdpClient client = cdp;
            if (client == null || state != State.RUNNING) {
                return;
            }
            long heap = 0;
            long nodeCount = 0;
            JsonObject metrics = client.call("Performance.getMetrics", new JsonObject(), Duration.ofSeconds(10));
            for (JsonElement element : metrics.getAsJsonArray("metrics")) {
                JsonObject metric = element.getAsJsonObject();
                String name = text(metric, "name");
                if ("JSHeapUsedSize".equals(name)) {
                    heap = metric.get("value").getAsLong();
                } else if ("Nodes".equals(name)) {
                    nodeCount = metric.get("value").getAsLong();
                }
            }
            heapUsedBytes = heap;
            nodes = nodeCount;
            readPageInfo(client);
            loggedIn = AutoLogin.isLoginPage(currentUrl, current.autoLogin().loginPattern())
                    ? "login-page" : "logged-in";
            rememberUrl();
            if (System.currentTimeMillis() - launchedAtMs > STABLE_LAUNCH_MS) {
                relaunchBackoff = 0;
            }
            String reason = decideReloadReason(current);
            if (reason != null) {
                log.info("memory guard: reloading the kiosk page ({}) — heap={}MB nodes={}",
                        reason, heap / MB, nodeCount);
                if (state == State.RUNNING && !stopRequested) {
                    attemptReload(reason);
                }
            }
        } catch (CdpClient.CdpException connectionTrouble) {
            // A dropped connection is recovered by the __disconnected / process-exit paths.
            log.debug("kiosk sample skipped: {}", connectionTrouble.getMessage());
        } catch (RuntimeException e) {
            log.warn("kiosk sample failed: {}", e.toString());
        } finally {
            scheduleSample(Math.max(5, current.checkIntervalSeconds()));
        }
    }

    private void readPageInfo(CdpClient client) {
        JsonElement info = client.evaluate(INFO_SCRIPT, false, Duration.ofSeconds(10));
        if (info != null && info.isJsonObject()) {
            JsonObject page = info.getAsJsonObject();
            String href = text(page, "href");
            if (!href.isBlank()) {
                currentUrl = href;
            }
            currentTitle = text(page, "title");
            heapLimitBytes = page.has("limit") ? page.get("limit").getAsLong() : 0;
        }
    }

    /** Why the guard should reload now, or null. The settle window and the cooldown run first. */
    private String decideReloadReason(KioskSettings current) {
        long now = System.currentTimeMillis();
        if (now < settleUntilMs) {
            return null;
        }
        long sinceLast = now - lastReloadAtMs;
        if (lastReloadAtMs > 0 && sinceLast < current.minReloadIntervalSeconds() * 1000L) {
            return null;
        }
        if (heapUsedBytes >= current.heapLimitMb() * MB) {
            return REASON_HEAP;
        }
        if (nodes >= current.nodeLimit()) {
            return REASON_NODES;
        }
        long sinceReset = now - Math.max(lastReloadAtMs, launchedAtMs);
        if (current.maxSessionMinutes() > 0 && sinceReset >= current.maxSessionMinutes() * 60_000L) {
            return REASON_AGE;
        }
        return null;
    }

    /** Persists the current page so a relaunch reopens where the display was, not on the entry page. */
    private void rememberUrl() {
        String url = currentUrl;
        if (!url.startsWith("http") || url.equals(persistedUrl) || !sameOrigin(url, settings.url())) {
            return;
        }
        try {
            JsonObject state = new JsonObject();
            state.addProperty("lastUrl", url);
            Files.createDirectories(stateFile.getParent());
            Files.writeString(stateFile, state.toString(), StandardCharsets.UTF_8);
            persistedUrl = url;
        } catch (IOException e) {
            log.debug("could not persist the kiosk page url: {}", e.toString());
        }
    }

    // ---- reload + login -------------------------------------------------------------------------------------

    /**
     * Runs one reload outside the session lock — a reload waits on the page for up to a minute
     * and must not stall {@link #close} or an RPC status behind it. At most one reload runs at a
     * time ({@code false} when another is still in flight); a stop or a relaunch that replaces
     * the captured connection voids the attempt silently, without counting it. The load event is
     * awaited but not required: dashboards that hold long-polling requests open during parsing
     * can delay it, and the event still triggers {@link #afterLoad} when it arrives.
     *
     * @return true when the reload was issued and completed
     */
    private boolean attemptReload(String reason) {
        if (!reloadBusy.compareAndSet(false, true)) {
            return false;
        }
        try {
            CdpClient client = cdp;
            if (client == null || !client.isOpen()) {
                throw new CdpClient.CdpException("kiosk page is not connected", null);
            }
            CompletableFuture<JsonObject> loaded = client.awaitEvent("Page.loadEventFired");
            JsonObject params = new JsonObject();
            params.addProperty("ignoreCache", false);
            client.call("Page.reload", params, Duration.ofSeconds(10));
            awaitLoaded(loaded);
            if (stopRequested || cdp != client) {
                return false; // stop or relaunch superseded this reload — not counted
            }
            recordReload(reason);
            afterLoad();
            return true;
        } finally {
            reloadBusy.set(false);
        }
    }

    private void awaitLoaded(CompletableFuture<JsonObject> loaded) {
        long deadline = System.currentTimeMillis() + 45_000;
        while (!stopRequested && System.currentTimeMillis() < deadline) {
            try {
                loaded.get(500, TimeUnit.MILLISECONDS);
                return;
            } catch (TimeoutException keepWaiting) {
                // poll again so stop() is honoured promptly
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            } catch (Exception connectionLost) {
                return;
            }
        }
    }

    private void recordReload(String reason) {
        reloadCount++;
        lastReloadReason = reason;
        lastReloadAtMs = System.currentTimeMillis();
        lastReloadAtIso = Instant.now().toString();
        settleUntilMs = lastReloadAtMs + SETTLE_MS;
    }

    /**
     * Runs after every page load. Off the login page there is nothing to do; on it, the stored
     * credentials are replayed and the dashboard URL restored. Re-entrant calls are skipped so a
     * late load event does not start a second sign-in while one is in flight.
     */
    private void afterLoad() {
        if (!afterLoadRunning.compareAndSet(false, true)) {
            return;
        }
        try {
            CdpClient client = cdp;
            if (client == null || stopRequested) {
                return;
            }
            JsonElement href = client.evaluate("location.href", false, Duration.ofSeconds(10));
            String url = href == null || href.isJsonNull() ? "" : href.getAsString();
            KioskSettings.LoginSettings login = settings.autoLogin();
            if (!AutoLogin.isLoginPage(url, login.loginPattern())) {
                loggedIn = "logged-in";
                return;
            }
            loggedIn = "login-page";
            if (!login.hasCredentials()) {
                log.info("kiosk is on the login page and automatic login is not configured");
                return;
            }
            log.info("kiosk landed on the login page; signing in automatically");
            AutoLogin.Outcome outcome = AutoLogin.submit(client, login);
            if (!outcome.submitted() || !AutoLogin.waitUntilLeftLogin(client, login.loginPattern(), Duration.ofSeconds(30))) {
                lastError = "automatic login failed: " + outcome.detail();
                log.warn("kiosk automatic login failed: {}", outcome.detail());
                return;
            }
            loggedIn = "logged-in";
            openDashboard(client, login.loginPattern());
        } catch (CdpClient.CdpException e) {
            log.debug("kiosk post-load check skipped: {}", e.getMessage());
        } catch (RuntimeException e) {
            log.warn("kiosk post-load check failed: {}", e.toString());
        } finally {
            afterLoadRunning.set(false);
        }
    }

    /** After a sign-in the system usually lands on its home page; bring the dashboard back. */
    private void openDashboard(CdpClient client, Pattern loginPattern) {
        String dashboard = settings.url();
        if (AutoLogin.isLoginPage(dashboard, loginPattern)) {
            return; // the configured page is the login entry itself — the system redirects on its own
        }
        JsonElement current = client.evaluate("location.href", false, Duration.ofSeconds(10));
        String url = current == null || current.isJsonNull() ? "" : current.getAsString();
        if (samePage(dashboard, url)) {
            return;
        }
        CompletableFuture<JsonObject> loaded = client.awaitEvent("Page.loadEventFired");
        JsonObject params = new JsonObject();
        params.addProperty("url", dashboard);
        client.call("Page.navigate", params, Duration.ofSeconds(10));
        awaitLoaded(loaded);
        log.info("kiosk returned to the dashboard after sign-in");
    }

    // ---- helpers --------------------------------------------------------------------------------------------

    /** The page to open: the last page shown on the configured site, else the configured URL. */
    private String urlForLaunch() {
        try {
            if (Files.isRegularFile(stateFile)) {
                String last = text(JsonParser.parseString(Files.readString(stateFile, StandardCharsets.UTF_8))
                        .getAsJsonObject(), "lastUrl");
                if (last.startsWith("http") && sameOrigin(last, settings.url())) {
                    return last;
                }
            }
        } catch (Exception ignored) {
            // unreadable state — fall through to the configured URL
        }
        return settings.url();
    }

    private void submit(Runnable task) {
        try {
            executor.execute(task);
        } catch (RejectedExecutionException stopped) {
            // close() already ran
        }
    }

    private void drain(InputStream stream, Deque<String> tail) {
        Thread thread = new Thread(() -> {
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (tail != null) {
                        synchronized (tail) {
                            tail.addLast(line);
                            while (tail.size() > STDERR_TAIL_LINES) {
                                tail.removeFirst();
                            }
                        }
                    }
                }
            } catch (IOException closed) {
                // process ended
            }
        }, "kiosk-browser-output");
        thread.setDaemon(true);
        thread.start();
    }

    /** Last lines of the browser's stderr, for diagnosing a browser that will not start. */
    private String stderrSuffix() {
        List<String> lines;
        synchronized (stderrTail) {
            lines = new ArrayList<>(stderrTail);
        }
        StringBuilder out = new StringBuilder();
        for (int i = Math.max(0, lines.size() - 3); i < lines.size(); i++) {
            String line = lines.get(i).trim();
            if (!line.isEmpty()) {
                out.append(" — ").append(line.length() > 160 ? line.substring(0, 160) + "…" : line);
            }
        }
        return out.toString();
    }

    private static boolean sameOrigin(String a, String b) {
        return Objects.equals(originOf(a), originOf(b));
    }

    private static boolean samePage(String a, String b) {
        String left = a == null ? "" : a;
        String right = b == null ? "" : b;
        return stripFragment(left).equals(stripFragment(right));
    }

    private static String stripFragment(String url) {
        int hash = url.indexOf('#');
        return hash >= 0 ? url.substring(0, hash) : url;
    }

    private static String originOf(String url) {
        try {
            URI uri = URI.create(url.trim());
            String host = uri.getHost();
            if (host == null) {
                return "";
            }
            return (uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT)) + "://"
                    + host.toLowerCase(Locale.ROOT) + (uri.getPort() < 0 ? "" : ":" + uri.getPort());
        } catch (IllegalArgumentException e) {
            return "";
        }
    }

    private static String text(JsonObject object, String key) {
        return object.has(key) && !object.get(key).isJsonNull() ? object.get(key).getAsString() : "";
    }

    private static ThreadFactory daemonFactory() {
        return runnable -> {
            Thread thread = new Thread(runnable, "kiosk-guard");
            thread.setDaemon(true);
            return thread;
        };
    }
}
