package ui.domino.runtime;

import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.function.Consumer;

/**
 * A UTF-8 decoder that survives arbitrary read boundaries: bytes are fed in
 * as socket reads deliver them, and a multi-byte character split across
 * feeds — even one byte at a time — completes in the feed that finishes it,
 * never as two replacement characters. Malformed input is replaced rather
 * than fatal: one bad frame in a long answer is not worth dropping the turn.
 *
 * Not thread-safe; one stream reads it from exactly one worker thread.
 */
final class IncrementalUtf8 {

    private final CharsetDecoder decoder = StandardCharsets.UTF_8
        .newDecoder()
        .onMalformedInput(CodingErrorAction.REPLACE)
        .onUnmappableCharacter(CodingErrorAction.REPLACE);
    private ByteBuffer bytes = allocate(4096);
    private final CharBuffer chars = CharBuffer.allocate(8192);
    private boolean ended;

    /** Takes the bytes of one socket read; hands over every character completed by it. */
    void feed(byte[] data, int offset, int length, Consumer<String> out) {
        if (ended) {
            throw new IllegalStateException("decoder already ended");
        }
        int at = offset;
        int remaining = length;
        while (remaining > 0) {
            int take = Math.min(remaining, bytes.remaining());
            bytes.put(data, at, take);
            at += take;
            remaining -= take;
            bytes.flip();
            decoder.decode(bytes, chars, false);
            boolean consumed = bytes.position() > 0;
            bytes.compact();
            if (chars.remaining() < 1024) {
                drain(out);
            }
            if (take == 0 && !consumed) {
                // Pathological (no decoder output for a full buffer of
                // input): grow rather than spin. Valid UTF-8 never gets here,
                // because a partial character holds at most three bytes.
                grow();
            }
        }
    }

    /** Flushes any trailing partial character (as a replacement) and returns the last text. */
    String end() {
        if (!ended) {
            ended = true;
            bytes.flip();
            decoder.decode(bytes, chars, true);
            decoder.flush(chars);
        }
        StringBuilder tail = new StringBuilder();
        drainInto(tail);
        return tail.toString();
    }

    private void drain(Consumer<String> out) {
        chars.flip();
        if (chars.hasRemaining()) {
            out.accept(chars.toString());
        }
        chars.clear();
    }

    private void drainInto(StringBuilder into) {
        chars.flip();
        while (chars.hasRemaining()) {
            into.append(chars.get());
        }
        chars.clear();
    }

    private static ByteBuffer allocate(int capacity) {
        ByteBuffer buffer = ByteBuffer.allocate(capacity);
        buffer.limit(capacity); // writable up to the top from the start
        return buffer;
    }

    /**
     * The decode loop wrote everything it could and still cannot take a
     * byte: no decoder output was produced (a single character longer than
     * the output room). Grow the input buffer so the next feed can complete
     * the sequence.
     */
    private void grow() {
        ByteBuffer bigger = allocate(Math.max(bytes.capacity() * 2, 8192));
        bytes.flip();
        bigger.put(bytes);
        bytes = bigger;
    }
}
