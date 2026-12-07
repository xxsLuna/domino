package ui.domino.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * The attempt marker (design D8) as pure file logic: written whole (the
 * reader either sees valid JSON or nothing), consumed exactly once, and a
 * broken file is quietly not-news — it must never block an update offer.
 */
public class UpdateMarkerTest {

    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private static UpdateMarker sample() {
        return new UpdateMarker("0.8.0", "2026-12-07T09:00:00Z", "domino-ui-0.8.0-android.apk");
    }

    @Test
    public void aMarkerSurvivesWriteParseRoundTrip() throws Exception {
        File path = new File(folder.getRoot(), UpdateMarker.FILE_NAME);
        UpdateMarker.writeAtomically(path, sample());
        assertTrue(path.isFile());
        assertFalse("the temp file must be renamed away", new File(path.getParentFile(), path.getName() + ".tmp").exists());

        UpdateMarker read = UpdateMarker.readAndDelete(path);
        assertEquals("0.8.0", read.version);
        assertEquals("2026-12-07T09:00:00Z", read.at);
        assertEquals("domino-ui-0.8.0-android.apk", read.asset);
    }

    @Test
    public void aMarkerIsConsumedExactlyOnce() throws Exception {
        File path = new File(folder.getRoot(), UpdateMarker.FILE_NAME);
        UpdateMarker.writeAtomically(path, sample());
        assertEquals("0.8.0", UpdateMarker.readAndDelete(path).version);
        assertNull("a consumed marker gives no second answer", UpdateMarker.readAndDelete(path));
    }

    @Test
    public void brokenMarkersAreIgnoredButStillConsumed() throws Exception {
        String[] broken = {
            "",                                              // empty
            "{\"version\":\"0.8.0\"}",                        // missing fields
            "{\"version\":\"0\",\"at\":\"nope\",\"asset\":\"x.apk\"}", // malformed shapes
            "{\"version\":\"../evil\",\"at\":\"2026-12-07T09:00:00Z\",\"asset\":\"a b.apk\"}",
            "not json at all {{{",
        };
        for (String text : broken) {
            File path = folder.newFile();
            try (FileOutputStream out = new FileOutputStream(path)) {
                out.write(text.getBytes(StandardCharsets.UTF_8));
            }
            assertNull("must read as no-news: " + text, UpdateMarker.readAndDelete(path));
            assertFalse("a broken marker is still deleted", path.exists());
        }
    }

    @Test
    public void aTornMarkerNeverParsesAsHalfTrue() {
        // What a killed temp+rename could leave behind if the rename ever
        // wrote in place: a prefix is missing fields, so it is not-news.
        assertNull(UpdateMarker.parse("{\"version\":\"0.8.0\",\"at\":\"2026-12-"));
    }
}
