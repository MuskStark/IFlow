package fan.summer.fengyu.plugin.webkiosk;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

/**
 * Minimal Chrome DevTools Protocol client over the JDK's built-in {@link WebSocket} — one
 * connection to one page target. Requests are correlated by id; protocol events are delivered
 * to a single listener and can also be awaited one-shot ({@link #awaitEvent}) so callers can
 * synchronise on "page finished loading" or "renderer crashed".
 *
 * <p>Deliberately small: only what the kiosk needs (evaluate, metrics, reload, navigate, a few
 * events). Messages are text frames; binary frames never occur on a CDP connection.
 */
final class CdpClient implements AutoCloseable {

    /** A protocol event: method name plus its params object (never null; possibly empty). */
    record Event(String method, JsonObject params) {}

    /** Thrown when the DevTools endpoint rejects a command or the connection drops mid-call. */
    static final class CdpException extends RuntimeException {
        CdpException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    private static final Duration CONNECT_TIMEOUT = Duration.ofSeconds(10);

    /** Shared by every connection: HttpClient is thread-safe and each instance owns a selector thread. */
    private static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(CONNECT_TIMEOUT).build();

    private final WebSocket socket;
    private final AtomicInteger nextId = new AtomicInteger();
    private final Map<Integer, CompletableFuture<JsonObject>> pending = new ConcurrentHashMap<>();
    /** Registered one-shot waiters per method; several may wait at once (reload + dashboard restore). */
    private final Map<String, List<CompletableFuture<JsonObject>>> waiters = new ConcurrentHashMap<>();
    private volatile Consumer<Event> eventListener = event -> { };
    private volatile Throwable failure;
    private volatile boolean closed;

    private CdpClient(WebSocket socket) {
        this.socket = socket;
    }

    /** Connects to a DevTools WebSocket endpoint ({@code webSocketDebuggerUrl} of a target). */
    static CdpClient connect(URI uri) throws IOException, InterruptedException {
        CdpClient[] holder = new CdpClient[1];
        Listener listener = new Listener(holder);
        WebSocket socket;
        try {
            socket = HTTP.newWebSocketBuilder()
                    .connectTimeout(CONNECT_TIMEOUT)
                    .buildAsync(uri, listener)
                    .get(CONNECT_TIMEOUT.toSeconds() + 5, TimeUnit.SECONDS);
        } catch (ExecutionException e) {
            throw new IOException("DevTools handshake failed: " + e.getCause(), e.getCause());
        } catch (TimeoutException e) {
            throw new IOException("DevTools handshake timed out", e);
        }
        CdpClient client = new CdpClient(socket);
        holder[0] = client;
        return client;
    }

    /** Replaces the event listener; callbacks run on the HTTP client's executor and must stay short. */
    void onEvent(Consumer<Event> listener) {
        this.eventListener = listener;
    }

    /** The shared loopback HTTP client (also used to poll {@code /json/list}); never closed. */
    static HttpClient sharedHttp() {
        return HTTP;
    }

    /** Sends a command and returns its {@code result} object (never null). */
    CompletableFuture<JsonObject> send(String method, JsonObject params) {
        int id = nextId.incrementAndGet();
        JsonObject frame = new JsonObject();
        frame.addProperty("id", id);
        frame.addProperty("method", method);
        if (params != null) {
            frame.add("params", params);
        }
        CompletableFuture<JsonObject> future = new CompletableFuture<>();
        pending.put(id, future);
        socket.sendText(frame.toString(), true).whenComplete((ignored, error) -> {
            if (error != null) {
                pending.remove(id);
                future.completeExceptionally(new CdpException("send failed: " + method, error));
            }
        });
        return future;
    }

    /** Blocking {@link #send} with a bounded wait; throws {@link CdpException} on any failure. */
    JsonObject call(String method, JsonObject params, Duration timeout) {
        try {
            return send(method, params).get(timeout.toMillis(), TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            throw new CdpException("DevTools command timed out: " + method, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new CdpException("interrupted while waiting for " + method, e);
        } catch (ExecutionException e) {
            Throwable cause = e.getCause();
            throw cause instanceof CdpException c ? c : new CdpException(
                    "DevTools command failed: " + method + " — " + cause, cause);
        }
    }

    /** Evaluates a JavaScript expression in the page and returns its {@code result.value}. */
    JsonElement evaluate(String expression, boolean awaitPromise, Duration timeout) {
        JsonObject params = new JsonObject();
        params.addProperty("expression", expression);
        params.addProperty("returnByValue", true);
        params.addProperty("awaitPromise", awaitPromise);
        JsonObject result = call("Runtime.evaluate", params, timeout);
        if (result.has("exceptionDetails")) {
            throw new CdpException("page script threw: " + result.get("exceptionDetails"), null);
        }
        JsonObject remote = result.has("result") ? result.getAsJsonObject("result") : new JsonObject();
        return remote.has("value") ? remote.get("value") : null;
    }

    /** Registers a one-shot waiter for the next {@code method} event; concurrent waiters all receive it. */
    CompletableFuture<JsonObject> awaitEvent(String method) {
        CompletableFuture<JsonObject> waiter = new CompletableFuture<>();
        waiters.computeIfAbsent(method, key -> new CopyOnWriteArrayList<>()).add(waiter);
        return waiter;
    }

    /** Blocks until the next {@code method} event or the timeout; false on timeout. */
    boolean awaitEvent(String method, Duration timeout) throws InterruptedException {
        CompletableFuture<JsonObject> waiter = awaitEvent(method);
        try {
            waiter.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
            return true;
        } catch (TimeoutException e) {
            List<CompletableFuture<JsonObject>> waiting = waiters.get(method);
            if (waiting != null) {
                waiting.remove(waiter);
            }
            return false;
        } catch (ExecutionException e) {
            throw new CdpException("wait for " + method + " failed", e.getCause());
        }
    }

    boolean isOpen() {
        return !closed && !socket.isOutputClosed();
    }

    /** The error that closed the connection unexpectedly, when one was recorded. */
    Throwable failure() {
        return failure;
    }

    @Override
    public void close() {
        if (closed) {
            return;
        }
        closed = true;
        CdpException gone = new CdpException("connection closed", null);
        pending.values().forEach(f -> f.completeExceptionally(gone));
        failWaiters(gone);
        try {
            socket.sendClose(WebSocket.NORMAL_CLOSURE, "closing");
        } catch (RuntimeException ignored) {
            // already closed
        }
        socket.abort();
    }

    private void onFrame(String text) {
        JsonObject frame;
        try {
            frame = JsonParser.parseString(text).getAsJsonObject();
        } catch (RuntimeException e) {
            return; // not JSON (never expected) — ignore rather than kill the connection
        }
        if (frame.has("id")) {
            int id = frame.get("id").getAsInt();
            CompletableFuture<JsonObject> future = pending.remove(id);
            if (future == null) {
                return;
            }
            if (frame.has("error")) {
                future.completeExceptionally(new CdpException("DevTools error: " + frame.get("error"), null));
            } else {
                JsonObject result = frame.has("result") ? frame.getAsJsonObject("result") : new JsonObject();
                future.complete(result);
            }
            return;
        }
        String method = frame.has("method") ? frame.get("method").getAsString() : "";
        JsonObject params = frame.has("params") ? frame.getAsJsonObject("params") : new JsonObject();
        List<CompletableFuture<JsonObject>> waiting = waiters.remove(method);
        if (waiting != null) {
            for (CompletableFuture<JsonObject> waiter : waiting) {
                waiter.complete(params);
            }
        }
        try {
            eventListener.accept(new Event(method, params));
        } catch (RuntimeException e) {
            // a listener bug must not tear down the protocol connection
        }
    }

    private void onGone(Throwable error) {
        if (closed) {
            return;
        }
        closed = true;
        failure = error;
        CdpException gone = new CdpException("DevTools connection lost", error);
        pending.values().forEach(f -> f.completeExceptionally(gone));
        failWaiters(gone);
        Consumer<Event> listener = eventListener;
        listener.accept(new Event("__disconnected", new JsonObject()));
    }

    private void failWaiters(CdpException gone) {
        waiters.values().stream().flatMap(List::stream).forEach(f -> f.completeExceptionally(gone));
        waiters.clear();
    }

    private static final class Listener implements WebSocket.Listener {
        private final CdpClient[] holder;
        private final StringBuilder partial = new StringBuilder();

        Listener(CdpClient[] holder) {
            this.holder = holder;
        }

        @Override
        public void onOpen(WebSocket webSocket) {
            // The JDK WebSocket delivers messages only up to the number requested (the default
            // onOpen asks for exactly one). Callbacks here never block, so grant an unbounded
            // credit once instead of re-requesting after every frame.
            webSocket.request(Long.MAX_VALUE);
        }

        @Override
        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
            partial.append(data);
            if (last) {
                String whole = partial.toString();
                partial.setLength(0);
                holder[0].onFrame(whole);
            }
            return null; // the data has been received in full
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
            holder[0].onGone(null);
            return null;
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            holder[0].onGone(error);
        }
    }
}
