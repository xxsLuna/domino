package ui.domino.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Random;
import org.junit.Test;

/**
 * The UTF-8 split-safety the streaming contract promises: multi-byte
 * characters may break across socket reads at any boundary — including one
 * byte per read — and must decode whole, in order, with nothing dropped or
 * duplicated. JVM-only: no Android runtime needed.
 */
public class IncrementalUtf8Test {

    /** Feeds `text` in pieces of `piece` bytes; returns the concatenated decoder output. */
    private static String feedInPieces(String text, int piece) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        IncrementalUtf8 utf8 = new IncrementalUtf8();
        StringBuilder out = new StringBuilder();
        for (int at = 0; at < bytes.length; at += piece) {
            int len = Math.min(piece, bytes.length - at);
            utf8.feed(bytes, at, len, out::append);
        }
        out.append(utf8.end());
        return out.toString();
    }

    @Test
    public void twoByteCharacterSplitAcrossTwoReadsDecodesWhole() {
        assertEquals("é", feedInPieces("é", 1)); // C3 A9, one byte per read
        assertEquals("café准备好了", feedInPieces("café准备好了", 2));
    }

    @Test
    public void threeByteCharacterOneBytePerReadDecodesWhole() {
        assertEquals("你", feedInPieces("你", 1)); // E4 BD A0, three reads
        assertEquals("数据", feedInPieces("数据", 1));
    }

    @Test
    public void fourByteCharacterOneBytePerReadDecodesWhole() {
        assertEquals("\uD83C\uDFB5", feedInPieces("\uD83C\uDFB5", 1)); // U+1D11E, four reads
        assertEquals("a😀b🎶c", feedInPieces("a😀b🎶c", 1));
    }

    @Test
    public void wholeSseLinesSurviveEverySplitOfMixedText() {
        String sse = "data: {\"text\":\"héllo 你, 𝄞 ready 🎶!\"}\n\n".repeat(40);
        for (int piece = 1; piece <= 17; piece++) {
            assertEquals("piece=" + piece, sse, feedInPieces(sse, piece));
        }
    }

    @Test
    public void pseudoRandomChunkingNeverLosesACharacter() {
        String text = "Δοκιμή 测试 𝄞 émojis 🎶 ok\n".repeat(200);
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        Random random = new Random(7);
        IncrementalUtf8 utf8 = new IncrementalUtf8();
        StringBuilder out = new StringBuilder();
        int at = 0;
        while (at < bytes.length) {
            int len = Math.min(1 + random.nextInt(64), bytes.length - at);
            utf8.feed(bytes, at, len, out::append);
            at += len;
        }
        out.append(utf8.end());
        assertEquals(text, out.toString());
    }

    @Test
    public void outputBufferOverflowKeepsEverythingInOrder() {
        // Far more text than the char buffer: the drain path runs repeatedly.
        String text = "你a".repeat(20_000);
        ByteArrayOutputStream raw = new ByteArrayOutputStream();
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        List<String> chunks = new ArrayList<>();
        IncrementalUtf8 utf8 = new IncrementalUtf8();
        for (int at = 0; at < bytes.length; at += 8192) {
            int len = Math.min(8192, bytes.length - at);
            utf8.feed(bytes, at, len, chunks::add);
        }
        String tail = utf8.end();
        StringBuilder out = new StringBuilder();
        for (String chunk : chunks) out.append(chunk);
        out.append(tail);
        assertEquals(text, out.toString());
        assertTrue("large input must split into several chunks", chunks.size() > 3);
    }

    @Test
    public void truncatedTailBecomesOneReplacementNotSilentLoss() {
        byte[] bytes = "ok 你".getBytes(StandardCharsets.UTF_8);
        IncrementalUtf8 utf8 = new IncrementalUtf8();
        StringBuilder out = new StringBuilder();
        utf8.feed(bytes, 0, bytes.length - 1, out::append); // drops the last byte of 你
        out.append(utf8.end());
        assertEquals("ok \uFFFD", out.toString());
    }

    @Test
    public void malformedBytesBecomeReplacementsAndTheStreamContinues() {
        byte[] bytes = "a".getBytes(StandardCharsets.UTF_8);
        byte[] junk = new byte[] { (byte) 0xFF, (byte) 0xFE };
        byte[] tail = "b".getBytes(StandardCharsets.UTF_8);
        byte[] all = new byte[bytes.length + junk.length + tail.length];
        System.arraycopy(bytes, 0, all, 0, bytes.length);
        System.arraycopy(junk, 0, all, bytes.length, junk.length);
        System.arraycopy(tail, 0, all, bytes.length + junk.length, tail.length);
        assertEquals("a\uFFFD\uFFFDb", feedInPiecesBytes(all, 1));
    }

    private static String feedInPiecesBytes(byte[] bytes, int piece) {
        IncrementalUtf8 utf8 = new IncrementalUtf8();
        StringBuilder out = new StringBuilder();
        for (int at = 0; at < bytes.length; at += piece) {
            int len = Math.min(piece, bytes.length - at);
            utf8.feed(bytes, at, len, out::append);
        }
        out.append(utf8.end());
        return out.toString();
    }
}
