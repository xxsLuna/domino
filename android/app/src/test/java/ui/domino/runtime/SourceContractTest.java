package ui.domino.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.io.File;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;

/**
 * The two contracts the spec pins in SOURCE rather than at runtime
 * (negatives 16b and 17b; the source half of 17a), because a same-uid
 * openFile probe proves nothing and a paths file is only truly bounded
 * by its text:
 *
 * - 16b: no shipped code ever asks for a WRITE grant on a content URI —
 *   no FLAG_GRANT_WRITE_URI_PERMISSION, no openFile(..., "w"/"rw").
 *   (The instrumented grant check is 15a/15b; the intent flag check is
 *   16a, pinned where the intent is built.)
 * - 17a (source): the install intent's type is the package-archive
 *   CONSTANT and the plugin never calls getType() to pick it.
 * - 17b: res/xml/file_paths.xml exposes updates/ and exports/ (#112) and
 *   nothing else.
 */
public class SourceContractTest {

    /** Where the plugin lives, relative to the module dir the tests run in. */
    private static final Path MAIN_SRC = new File("src/main/java").toPath();
    private static final Path MANIFEST = new File("src/main/AndroidManifest.xml").toPath();
    private static final Path PATHS_XML = new File("src/main/res/xml/file_paths.xml").toPath();

    private static String read(Path path) {
        try {
            return new String(Files.readAllBytes(path), StandardCharsets.UTF_8);
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    private static List<Path> shippedSources() {
        try (Stream<Path> walk = Files.walk(MAIN_SRC)) {
            List<Path> out = new ArrayList<>();
            walk.filter(p -> p.toString().endsWith(".java") || p.toString().endsWith(".kt"))
                .forEach(out::add);
            return out;
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    @Test
    public void noShippedCodeAsksForAWriteGrant() {
        // Negative 16b, the whole-repo half: WRITE is not in this app's
        // grant vocabulary at all. Test sources may MENTION the flag to
        // assert its absence; shipped sources may not use it.
        List<String> offenders = new ArrayList<>();
        for (Path source : shippedSources()) {
            String text = read(source);
            if (text.contains("FLAG_GRANT_WRITE_URI_PERMISSION")) {
                offenders.add(source + " requests a WRITE grant");
            }
            if (text.matches("(?s).*\\.openFile\\([^)]*\"(rw?|wa?)\"[^)]*\\).*")) {
                offenders.add(source + " opens a content URI for writing");
            }
        }
        assertEquals("no shipped source may request a WRITE grant: " + offenders,
            0, offenders.size());
        // Positive control: the READ grant really is in the shipped code,
        // so the grep above is looking at live source, not an empty set.
        assertTrue(read(MAIN_SRC.resolve("ui/domino/runtime/DominoInstallPlugin.java"))
            .contains("FLAG_GRANT_READ_URI_PERMISSION"));
    }

    @Test
    public void theInstallIntentTypeIsAConstantNotATypeLookup() {
        // Negative 17a, source half: the plugin builds the installer intent
        // with the constant type and never asks a ContentResolver what the
        // MIME type "is" — getType belongs to the provider, not to us.
        String plugin = read(MAIN_SRC.resolve("ui/domino/runtime/DominoInstallPlugin.java"));
        assertTrue("the constant type must be there",
            plugin.contains("\"application/vnd.android.package-archive\""));
        assertFalse("no getType round-trip when choosing the install type",
            plugin.contains("getType("));
    }

    @Test
    public void thePathsFileExposesUpdatesAndExportsAndNothingElse() {
        // Negative 17b, widened by #112: parse the exposure surface itself.
        // Exactly two entries, both files-path, pointing at updates/ and
        // exports/ — the install handoff and the share handoff, the only two
        // files this app ever lends out. No path=".", no cache roots, no
        // external roots (adding one for the export is the wrong fix #112
        // rejects), nothing that could address the marker.
        String xml = read(PATHS_XML).replaceAll("(?s)<!--.*?-->", "");
        long entries = java.util.regex.Pattern
            .compile("<(files-path|external-path|cache-path|external-files-path|external-cache-path|root-path)\\b")
            .matcher(xml).results().count();
        assertEquals("exactly two exposed paths", 2, entries);
        assertTrue("the install entry is the updates/ files-path",
            xml.contains("<files-path name=\"updates\" path=\"updates/\""));
        assertTrue("the share entry is the exports/ files-path",
            xml.contains("<files-path name=\"exports\" path=\"exports/\""));
        assertFalse("no catch-all root", xml.contains("path=\".\""));
        assertTrue("no root-path escape hatch", !xml.contains("root-path"));
        // The two entries are files-path, so no external/cache root may
        // appear at all: exposure stays inside filesDir.
        assertFalse("no external root", xml.contains("external-path"));
        assertFalse("no cache root", xml.contains("cache-path"));
    }

    @Test
    public void theManifestCarriesTheInstallPermissionAndQuery() {
        // D4/D6's declarations, pinned statically: the install permission
        // is requested and the installer intent is visible (without the
        // query, resolveActivity would lie on API 30+ and D6's NO_INSTALLER
        // branch would fire on every phone).
        String manifest = read(MANIFEST);
        assertTrue(manifest.contains("android.permission.REQUEST_INSTALL_PACKAGES"));
        assertTrue("the installer intent is queried",
            manifest.contains("application/vnd.android.package-archive")
                && manifest.contains("<queries>"));
    }

    @Test
    public void theProviderIsTheStandardClassWithoutAnIntentFilter() {        // D3-a's manifest shape: standard androidx class, exported=false,
        // grantUriPermissions=true, and no intent-filter on the provider.
        String manifest = read(MANIFEST);
        assertTrue(manifest.contains("android:name=\"androidx.core.content.FileProvider\""));
        assertTrue(manifest.contains("android:authorities=\"${applicationId}.fileprovider\""));
        assertTrue(manifest.contains("android:exported=\"false\""));
        assertTrue(manifest.contains("android:grantUriPermissions=\"true\""));
        int provider = manifest.indexOf("<provider");
        int end = manifest.indexOf("</provider>", provider);
        assertTrue(provider >= 0 && end > provider);
        assertFalse("no intent-filter", manifest.substring(provider, end).contains("intent-filter"));
        // And exactly one provider: a second one would be a second surface.
        int second = manifest.indexOf("<provider", provider + 1);
        assertEquals("exactly one provider declaration", -1, second);
    }
}
