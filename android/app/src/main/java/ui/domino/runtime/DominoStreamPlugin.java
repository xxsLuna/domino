package ui.domino.runtime;

import android.content.pm.ApplicationInfo;
import android.util.Log;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Streaming HTTP for one thing: LLM responses (Server-Sent Events).
 *
 * CapacitorHttp's patched fetch buffers the whole body before the JS promise
 * resolves, so an SSE turn delivers nothing until the answer is complete and
 * ignores the caller's AbortSignal entirely. This plugin opens the connection
 * itself (HttpURLConnection — no new dependency), reads the body on a worker
 * thread and forwards every read as a `chunk` event.
 *
 * The contract the JS adapter (src/renderer/src/nativeStream.ts) relies on:
 *  - `start({id, url, method, headers, body, idleMs, timeoutMs})` resolves
 *    with `{id, status, statusText, headers}` as soon as the response head is
 *    known (never with the body), or rejects if no connection was made. The
 *    id is JS-supplied so `close(id)` can cancel a connect still in flight.
 *  - non-2xx is an immediate `error`: a capped slice of the error body is the
 *    message, no chunk events follow, the connection is dropped.
 *  - 2xx guarantees the order `chunk* → end | error`, and no events after a
 *    terminal one or after `close(id)`.
 *  - `close(id)` disconnects the socket (which unblocks the read) and emits
 *    nothing further; a read that still returns data after the disconnect is
 *    a failed cancel, counted and surfaced in the per-stream summary.
 *  - Body text is decoded UTF-8 incrementally (IncrementalUtf8): a multi-byte
 *    character split across socket reads carries over to the next one, so no
 *    chunk ever carries half a character.
 *  - Caps mirror the JS guard: a read (idle) timeout, an absolute deadline,
 *    and a total byte cap, so an endless stream cannot outlive its turn.
 *
 * The address fence runs in JS before start is ever called (one policy
 * module for the whole app, see @core/net/external); natively only the
 * scheme is re-checked and a redirect that leaves the request's host is
 * refused, so a 3xx cannot smuggle the stream to an unvalidated target.
 * Nothing logs headers or bodies: the one summary line per stream carries
 * host (LAN addresses masked to {@code lan-host}), status, chunk count,
 * first-chunk ms and cancel facts, and only on debuggable builds — a release
 * APK writes nothing to logcat.
 */
@CapacitorPlugin(name = "DominoStream")
public class DominoStreamPlugin extends Plugin {

    private static final String TAG = "DominoStream";
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int DEFAULT_IDLE_MS = 90_000;
    /** Last-resort guard behind the JS hard cap: JS aborts first by design. */
    private static final int DEADLINE_SLACK_MS = 15_000;
    private static final int DEFAULT_TIMEOUT_MS = 300_000;
    private static final int DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
    private static final int ERROR_BODY_CAP = 8_192;
    private static final int MAX_HEADER_ENTRIES = 32;
    private static final int MAX_HEADER_CHARS = 512;

    /** One stream's bookkeeping: who may still emit, how to cut the socket, what to report. */
    private static final class StreamState {
        /** Set by close() or after a terminal event: suppresses every later event. */
        final AtomicBoolean finished = new AtomicBoolean(false);
        /** Set by close() alone: a read that returns data afterwards is a survived cancel. */
        final AtomicBoolean closeRequested = new AtomicBoolean(false);
        volatile HttpURLConnection conn;
        final String host;
        final long startedAt = System.currentTimeMillis();
        volatile int status;
        volatile int chunks;
        volatile long firstChunkMs;
        volatile boolean cancelled;
        volatile boolean survivedClose;
        volatile boolean capped;

        StreamState(String host) {
            this.host = host;
        }
    }

    /** Raised instead of an IOException when a cap — never a socket problem — ended the read. */
    private static final class StreamLimit extends Exception {
        StreamLimit(String message) {
            super(message);
        }
    }

    private final Map<String, StreamState> streams = new ConcurrentHashMap<>();

    private final ExecutorService executor = Executors.newCachedThreadPool(runnable -> {
        Thread t = new Thread(runnable, "DominoStream");
        t.setDaemon(true);
        return t;
    });

    /**
     * Opens the connection and answers with status + headers once the head is
     * known. Rejects only when no connection was made at all (bad target,
     * connect failure); every post-handshake failure arrives as an error
     * event, keeping the `chunk* → end | error` order whole.
     */
    @PluginMethod
    public void start(PluginCall call) {
        String id = call.getString("id");
        if (id == null || id.isEmpty()) {
            call.reject("BAD_ID");
            return;
        }
        String raw = call.getString("url");
        String lower = raw == null ? "" : raw.toLowerCase();
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            // The address fence (private ranges, credentials, https rules) is
            // the JS side's job before this call; the scheme is the one check
            // this class cannot be talked out of.
            call.reject("BAD_URL:scheme");
            return;
        }
        if (streams.containsKey(id)) {
            call.reject("BAD_ID:in use");
            return;
        }
        String method = call.getString("method", "POST");
        String body = call.getString("body");
        JSObject headers = call.getObject("headers");
        int idleMs = clamped(call.getInt("idleMs"), DEFAULT_IDLE_MS, 1_000);
        int timeoutMs = clamped(call.getInt("timeoutMs"), DEFAULT_TIMEOUT_MS, 1_000);
        int maxBytes = clamped(call.getInt("maxBytes"), DEFAULT_MAX_BYTES, 1);

        StreamState state = new StreamState(hostOf(raw));
        streams.put(id, state);
        executor.execute(() ->
            run(call, id, state, raw, method, headers, body, idleMs, timeoutMs, maxBytes)
        );
    }

    /**
     * Disconnects and silences the stream. Resolves even for an id that
     * already ended: cancel is a request, not a query. A cancel that the
     * socket ignored is visible here as `survived` and in the summary line.
     */
    @PluginMethod
    public void close(PluginCall call) {
        String id = call.getString("id");
        StreamState state = id == null ? null : streams.remove(id);
        boolean survived = false;
        if (state != null) {
            state.cancelled = true;
            state.closeRequested.set(true);
            state.finished.set(true);
            HttpURLConnection conn = state.conn;
            if (conn != null) {
                conn.disconnect();
            }
            survived = state.survivedClose;
        }
        JSObject ret = new JSObject();
        ret.put("closed", state != null);
        ret.put("survived", survived);
        call.resolve(ret);
    }

    @Override
    protected void handleOnDestroy() {
        for (StreamState state : streams.values()) {
            state.cancelled = true;
            state.closeRequested.set(true);
            state.finished.set(true);
            HttpURLConnection conn = state.conn;
            if (conn != null) {
                conn.disconnect();
            }
        }
        streams.clear();
        executor.shutdownNow();
    }

    private void run(
        PluginCall call,
        String id,
        StreamState state,
        String url,
        String method,
        JSObject headers,
        String body,
        int idleMs,
        int timeoutMs,
        int maxBytes
    ) {
        HttpURLConnection conn = null;
        boolean headDelivered = false;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            state.conn = conn;
            if (state.finished.get()) {
                return; // closed before we got here
            }
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(idleMs);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod(method);
            applyRequestHeaders(conn, headers);
            byte[] payload = body == null ? null : body.getBytes(StandardCharsets.UTF_8);
            if (payload != null) {
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(payload.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(payload);
                }
            }
            int status = conn.getResponseCode();
            state.status = status;
            if (!sameHost(conn.getURL(), url)) {
                // Redirects are followed only within the origin the fence
                // checked: a hop elsewhere could land on a private network.
                throw new StreamLimit("redirected to an unchecked host");
            }

            JSObject head = new JSObject();
            head.put("id", id);
            head.put("status", status);
            String statusText = conn.getResponseMessage();
            head.put("statusText", statusText == null ? "" : statusText);
            head.put("headers", responseHeaders(conn));
            call.resolve(head);
            headDelivered = true;

            if (status < 200 || status >= 300) {
                // Non-2xx is an immediate error: the (capped, header-free)
                // provider detail goes with it and the stream ends.
                InputStream err = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                throw new ImmediateError(readCapped(err));
            }
            InputStream in = conn.getInputStream();
            if (in != null) {
                try {
                    readBody(id, state, in, maxBytes, timeoutMs);
                } finally {
                    in.close();
                }
            }
            if (state.finished.compareAndSet(false, true)) {
                JSObject end = new JSObject();
                end.put("id", id);
                notifyListeners("end", end);
            }
        } catch (Exception e) {
            if (!headDelivered) {
                // No stream ever opened: the start promise carries the reason.
                streams.remove(id);
                call.reject(describe(e));
            } else if (state.finished.get()) {
                // Closed while reading: a post-close exception just means the
                // disconnect did its job — the summary line records the cancel.
                state.cancelled = true;
            } else if (e instanceof ImmediateError) {
                report(id, state, ((ImmediateError) e).body);
            } else {
                report(id, state, describe(e));
            }
        } finally {
            streams.remove(id);
            if (conn != null) {
                conn.disconnect();
            }
            summary(id, state);
        }
    }

    /** An error raised after the start call resolved — carries the message directly. */
    private static final class ImmediateError extends Exception {
        final String body;

        ImmediateError(String body) {
            super(body);
            this.body = body;
        }
    }

    private void report(String id, StreamState state, String message) {
        if (state.finished.compareAndSet(false, true)) {
            JSObject err = new JSObject();
            err.put("id", id);
            err.put("message", message);
            notifyListeners("error", err);
        }
    }

    /**
     * Decodes UTF-8 as bytes arrive (IncrementalUtf8 carries partial
     * characters across reads) and enforces the caps: total bytes, absolute
     * deadline, and the socket's own idle timeout. A read that completes
     * after close() marks the cancel as survived.
     */
    private void readBody(String id, StreamState state, InputStream in, int maxBytes, int timeoutMs)
        throws Exception {
        IncrementalUtf8 utf8 = new IncrementalUtf8();
        byte[] buf = new byte[8192];
        long deadline = System.currentTimeMillis() + timeoutMs + DEADLINE_SLACK_MS;
        int total = 0;
        while (true) {
            int n = in.read(buf);
            if (state.closeRequested.get()) {
                // Data delivered despite the disconnect: the cancel did not
                // cut the request off. A plain EOF after close is benign.
                if (n > 0) {
                    state.survivedClose = true;
                }
                return;
            }
            if (n == -1) {
                break;
            }
            total += n;
            if (total > maxBytes) {
                state.capped = true;
                throw new StreamLimit("response exceeded " + maxBytes + " bytes");
            }
            if (System.currentTimeMillis() > deadline) {
                throw new StreamLimit("response exceeded its deadline");
            }
            utf8.feed(buf, 0, n, text -> emitChunk(id, state, text));
        }
        String tail = utf8.end();
        if (!tail.isEmpty() && !state.closeRequested.get()) {
            emitChunk(id, state, tail);
        }
    }

    private void emitChunk(String id, StreamState state, String text) {
        if (state.firstChunkMs == 0) {
            state.firstChunkMs = System.currentTimeMillis() - state.startedAt;
        }
        state.chunks++;
        JSObject chunk = new JSObject();
        chunk.put("id", id);
        chunk.put("text", text);
        notifyListeners("chunk", chunk);
    }

    /**
     * The one log line per stream — diagnostics a device run can read, nothing
     * else, and only on debuggable builds: a release APK must leave no trace
     * of the session in logcat, and this line's host can map the user's LAN
     * when the provider is a box at home. The debuggable test mirrors what
     * Capacitor's own call log keys on (FLAG_DEBUGGABLE), so the same build
     * gate covers both. A private or loopback host is masked to a fixed
     * label; a public provider host is safe to name.
     */
    private void summary(String id, StreamState state) {
        if ((getContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0) {
            return;
        }
        Log.i(
            TAG,
            "stream host=" + maskHost(state.host) +
            " status=" + state.status +
            " chunks=" + state.chunks +
            " firstChunkMs=" + state.firstChunkMs +
            " cancelled=" + (state.cancelled ? 1 : 0) +
            " survivedClose=" + (state.survivedClose ? 1 : 0) +
            " capped=" + (state.capped ? 1 : 0)
        );
    }

    /**
     * LAN form of a host for the log: RFC1918, loopback, link-local, ULA and
     * local names collapse to {@code lan-host}; anything public (and the
     * unknown-host "?") passes through. The ranges match the JS policy module
     * (src/core/net/external.ts) — same rules, enforced on both sides.
     */
    private static String maskHost(String host) {
        if (host == null || host.isEmpty() || host.equals("?")) {
            return "?";
        }
        String h = host.toLowerCase();
        int close = h.indexOf(']');
        if (close >= 0) {
            // Bracketed IPv6: drop any :port that follows the closing bracket.
            if (close + 1 < h.length() && h.charAt(close + 1) == ':') {
                h = h.substring(0, close + 1);
            }
            h = h.replaceAll("^\\[|\\]$", "");
        } else {
            int port = h.lastIndexOf(':');
            if (port > 0 && h.indexOf(':') == port) {
                h = h.substring(0, port); // one IPv4 :port suffix
            }
        }
        boolean ipv6 = h.indexOf(':') > 0;
        if (h.equals("localhost") || h.endsWith(".localhost") || h.endsWith(".local")
            || h.equals("internal") || h.endsWith(".internal")
            || h.startsWith("10.") || h.startsWith("127.") || h.startsWith("169.254.")
            || h.startsWith("192.168.")
            || (ipv6 && (h.startsWith("fc") || h.startsWith("fd") || h.equals("::1")))
            || h.matches("^172\\.(1[6-9]|2\\d|3[01])\\..*")) {
            return "lan-host";
        }
        return host;
    }

    /** A capped slice of the error body, or an empty string; the detail, not the spool. */
    private String readCapped(InputStream in) {
        if (in == null) {
            return "";
        }
        try (InputStream stream = in) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[2048];
            int total = 0;
            while (total < ERROR_BODY_CAP) {
                int n = stream.read(chunk, 0, Math.min(chunk.length, ERROR_BODY_CAP - total));
                if (n == -1) {
                    break;
                }
                total += n;
                buf.write(chunk, 0, n);
            }
            return new String(buf.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }

    private void applyRequestHeaders(HttpURLConnection conn, JSObject headers) {
        if (headers == null) {
            return;
        }
        Iterator<String> keys = headers.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            if (key == null) {
                continue;
            }
            String lower = key.toLowerCase();
            // Length, host and connection are the connection's to decide.
            if (lower.equals("content-length") || lower.equals("host") || lower.equals("connection")) {
                continue;
            }
            Object value = headers.opt(key);
            try {
                conn.setRequestProperty(key, value == null ? "" : String.valueOf(value));
            } catch (Exception ignored) {
                // A header the connection refuses must not sink the request.
            }
        }
    }

    /** Single-valued, lowercase, size-capped — enough for content-type and retry-after. */
    private JSObject responseHeaders(HttpURLConnection conn) {
        JSObject out = new JSObject();
        Map<String, List<String>> fields = conn.getHeaderFields();
        if (fields == null) {
            return out;
        }
        int count = 0;
        for (Map.Entry<String, List<String>> entry : fields.entrySet()) {
            String key = entry.getKey(); // null is the status line
            List<String> values = entry.getValue();
            if (key == null || values == null || values.isEmpty()) {
                continue;
            }
            if (++count > MAX_HEADER_ENTRIES) {
                break;
            }
            String value = values.get(0);
            out.put(
                key.toLowerCase(),
                value.length() > MAX_HEADER_CHARS ? value.substring(0, MAX_HEADER_CHARS) : value
            );
        }
        return out;
    }

    private static int clamped(Integer given, int fallback, int minimum) {
        return given == null || given < minimum ? fallback : given;
    }

    private static String hostOf(String url) {
        try {
            return new URL(url).getHost();
        } catch (Exception e) {
            return "?";
        }
    }

    /** True while a redirect stayed on the origin the JS fence checked. */
    private static boolean sameHost(URL finalUrl, String requestUrl) {
        try {
            String a = finalUrl.getHost().toLowerCase();
            int pa = finalUrl.getPort();
            String b = new URL(requestUrl).getHost().toLowerCase();
            int pb = new URL(requestUrl).getPort();
            if (pa < 0) pa = finalUrl.getDefaultPort();
            if (pb < 0) pb = new URL(requestUrl).getDefaultPort();
            return a.equals(b) && pa == pb;
        } catch (Exception e) {
            return false;
        }
    }

    /** A short, body-free reason: what a provider's error page contained stays on the wire. */
    private String describe(Exception e) {
        if (e instanceof StreamLimit) {
            return e.getMessage();
        }
        if (e instanceof SocketTimeoutException) {
            return "idle timeout: no data within the read window";
        }
        if (e instanceof IOException) {
            return "connection failed";
        }
        return e.getClass().getSimpleName();
    }
}
