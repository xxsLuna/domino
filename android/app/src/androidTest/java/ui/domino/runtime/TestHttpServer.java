package ui.domino.runtime;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * A one-shot loopback HTTP server for the instrumented download tests: it
 * answers every request with a scripted response (200 + body, or 302 +
 * Location, optionally "stalling" with more bytes left unwritten), counting
 * requests so the tests can assert that refused hops were never followed.
 * Plain http on 127.0.0.1 is exactly the exception the test fence makes;
 * production builds accept https release hosts only.
 */
final class TestHttpServer implements Closeable {

    /** One scripted answer: status line, optional Location, optional body. */
    static final class Response {
        final int status;
        final String location;
        final byte[] body;
        final long stallMillis;

        Response(int status, String location, byte[] body, long stallMillis) {
            this.status = status;
            this.location = location;
            this.body = body;
            this.stallMillis = stallMillis;
        }

        static Response ok(byte[] body, long stallMillis) {
            return new Response(200, null, body, stallMillis);
        }

        static Response found(String location) {
            return new Response(302, location, null, 0);
        }
    }

    private final ServerSocket socket;
    private final Thread thread;
    private final Deque<Response> script = new ArrayDeque<>();
    private volatile Response repeat;
    private final AtomicInteger requests = new AtomicInteger();
    private volatile RuntimeException failure;

    TestHttpServer(Response... responses) throws IOException {
        for (Response response : responses) {
            script.push(response);
        }
        socket = new ServerSocket(0, 8, java.net.InetAddress.getByName("127.0.0.1"));
        thread = new Thread(this::serve, "TestHttpServer");
        thread.setDaemon(true);
        thread.start();
    }

    /** Serves the same response forever (for redirect-chain scripts). */
    void setRepeat(Response response) {
        repeat = response;
    }

    String url(String path) {
        return "http://127.0.0.1:" + socket.getLocalPort() + path;
    }

    int requestCount() {
        return requests.get();
    }

    RuntimeException failure() {
        return failure;
    }

    @Override
    public void close() throws IOException {
        thread.interrupt();
        socket.close();
    }

    private void serve() {
        try {
            while (!socket.isClosed()) {
                try (Socket client = socket.accept()) {
                    requests.incrementAndGet();
                    drainRequest(client);
                    Response response = !script.isEmpty() ? script.pop() : repeat;
                    if (response == null) {
                        break;
                    }
                    write(client, response);
                } catch (IOException ignored) {
                    // A closed early connection is a cancelled download —
                    // exactly one of the things under test.
                }
            }
        } catch (RuntimeException e) {
            failure = e;
        }
    }

    private static void drainRequest(Socket client) throws IOException {
        InputStream in = client.getInputStream();
        byte[] buf = new byte[2048];
        int seen = 0;
        while (seen < 4) { // past the CRLF CRLF that ends the request head
            int n = in.read(buf);
            if (n == -1) {
                return;
            }
            for (int i = 0; i < n; i++) {
                if (buf[i] == '\r' || buf[i] == '\n') {
                    seen++;
                } else {
                    seen = 0;
                }
            }
        }
    }

    private static void write(Socket client, Response response) throws IOException {
        OutputStream out = client.getOutputStream();
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ")
            .append(response.status)
            .append(response.status == 200 ? " OK" : " Found")
            .append("\r\n");
        if (response.location != null) {
            head.append("Location: ").append(response.location).append("\r\n");
        }
        if (response.status == 200 && response.body != null) {
            head.append("Content-Type: application/vnd.android.package-archive\r\n")
                .append("Content-Length: ").append(response.body.length).append("\r\n");
        }
        head.append("Connection: close\r\n\r\n");
        out.write(head.toString().getBytes(StandardCharsets.US_ASCII));
        if (response.body != null) {
            int chunk = 64 * 1024;
            for (int written = 0; written < response.body.length; written += chunk) {
                int n = Math.min(chunk, response.body.length - written);
                if (response.stallMillis > 0 && written == chunk) {
                    // Enough delivered to raise progress, then silence: the
                    // cancel under test lands in this window.
                    sleepQuietly(response.stallMillis);
                }
                out.write(response.body, written, n);
            }
        }
        out.flush();
    }

    private static void sleepQuietly(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
