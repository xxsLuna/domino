package ui.domino.runtime;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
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
 * thread, decodes UTF-8 incrementally (a multi-byte character split across
 * reads carries over to the next one) and forwards every read as a `chunk`
 * event. `start` answers with an id immediately; the response status and
 * headers arrive as the first `head` event so the web layer can fail fast on
 * a non-2xx. `close(id)` disconnects, which is what actually stops the
 * provider.
 *
 * Limits: connect timeout, a read (idle) timeout, and a total byte cap — the
 * web layer passes the same windows it applies to fetch. Nothing here logs
 * headers or bodies. Events: head, chunk, end, error (never both end and
 * error; none at all once the web layer has called close).
 */
@CapacitorPlugin(name = "DominoStream")
public class DominoStreamPlugin extends Plugin {

    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int DEFAULT_IDLE_MS = 120_000;
    private static final int DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
    private static final int MAX_HEADER_ENTRIES = 32;
    private static final int MAX_HEADER_CHARS = 512;

    /** A stream's terminal bookkeeping: who may still emit events, and how to cut the socket. */
    private static final class StreamState {
        /** Set once a terminal event was emitted or close() was called: suppresses any later one. */
        final AtomicBoolean finished = new AtomicBoolean(false);
        volatile HttpURLConnection conn;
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

    @PluginMethod
    public void start(PluginCall call) {
        String raw = call.getString("url");
        String lower = raw == null ? "" : raw.toLowerCase();
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            call.reject("BAD_URL");
            return;
        }
        String method = call.getString("method", "POST");
        String body = call.getString("body");
        JSObject headers = call.getObject("headers");
        Integer idleArg = call.getInt("idleMs");
        int idleMs = idleArg == null || idleArg < 1_000 ? DEFAULT_IDLE_MS : idleArg;
        Integer maxArg = call.getInt("maxBytes");
        int maxBytes = maxArg == null || maxArg < 1 ? DEFAULT_MAX_BYTES : maxArg;

        String id = UUID.randomUUID().toString();
        StreamState state = new StreamState();
        streams.put(id, state);
        JSObject ret = new JSObject();
        ret.put("id", id);
        call.resolve(ret);
        final String url = raw;
        executor.execute(() -> run(id, state, url, method, headers, body, idleMs, maxBytes));
    }

    @PluginMethod
    public void close(PluginCall call) {
        String id = call.getString("id");
        StreamState state = id == null ? null : streams.remove(id);
        if (state != null) {
            state.finished.set(true);
            HttpURLConnection conn = state.conn;
            if (conn != null) {
                conn.disconnect();
            }
        }
        // Best-effort by contract: an id that already ended resolves too.
        JSObject ret = new JSObject();
        ret.put("closed", state != null);
        call.resolve(ret);
    }

    @Override
    protected void handleOnDestroy() {
        for (StreamState state : streams.values()) {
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
        String id,
        StreamState state,
        String url,
        String method,
        JSObject headers,
        String body,
        int idleMs,
        int maxBytes
    ) {
        HttpURLConnection conn = null;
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

            JSObject head = new JSObject();
            head.put("id", id);
            head.put("status", status);
            String statusText = conn.getResponseMessage();
            head.put("statusText", statusText == null ? "" : statusText);
            head.put("headers", responseHeaders(conn));
            notifyListeners("head", head);

            // Non-2xx bodies arrive on the error stream; the web layer reads a
            // capped slice of it for the user-facing message and stops there.
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (in != null) {
                try {
                    readBody(id, in, maxBytes);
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
            if (state.finished.compareAndSet(false, true)) {
                JSObject err = new JSObject();
                err.put("id", id);
                err.put("message", describe(e));
                notifyListeners("error", err);
            }
        } finally {
            streams.remove(id);
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    /**
     * Decodes UTF-8 as bytes arrive: a partial character at a read boundary
     * stays in the decoder and completes on the next read, so no chunk ever
     * carries half a character.
     */
    private void readBody(String id, InputStream in, int maxBytes) throws Exception {
        CharsetDecoder decoder = StandardCharsets.UTF_8
            .newDecoder()
            .onMalformedInput(CodingErrorAction.REPLACE)
            .onUnmappableCharacter(CodingErrorAction.REPLACE);
        ByteBuffer bytes = ByteBuffer.allocate(8192);
        CharBuffer chars = CharBuffer.allocate(8192);
        int total = 0;
        byte[] backing = bytes.array();
        while (true) {
            int n = in.read(backing, bytes.position(), bytes.remaining());
            if (n == -1) {
                break;
            }
            total += n;
            if (total > maxBytes) {
                throw new StreamLimit("response exceeded " + maxBytes + " bytes");
            }
            bytes.position(bytes.position() + n);
            bytes.flip();
            decoder.decode(bytes, chars, false);
            drainChars(id, chars);
            bytes.compact();
        }
        bytes.flip();
        decoder.decode(bytes, chars, true);
        decoder.flush(chars);
        drainChars(id, chars);
    }

    private void drainChars(String id, CharBuffer chars) {
        chars.flip();
        if (chars.hasRemaining()) {
            JSObject chunk = new JSObject();
            chunk.put("id", id);
            chunk.put("text", chars.toString());
            notifyListeners("chunk", chunk);
        }
        chars.clear();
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

    /** A short, body-free reason: what a provider's error page contained stays on the wire. */
    private String describe(Exception e) {
        if (e instanceof StreamLimit) {
            return e.getMessage();
        }
        if (e instanceof SocketTimeoutException) {
            return "idle timeout: no data within the read window";
        }
        if (e instanceof CharacterCodingException) {
            return "undecodable response";
        }
        if (e instanceof IOException) {
            return "connection failed";
        }
        return e.getClass().getSimpleName();
    }
}
