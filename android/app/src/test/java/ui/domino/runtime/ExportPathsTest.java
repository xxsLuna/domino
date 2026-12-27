package ui.domino.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

/**
 * The textual exports-relative rule (#129) as the pure function it is: an
 * escape is a path SEGMENT that is exactly "..", never the two characters
 * appearing anywhere — "a..b.domino" is an ordinary export name and the
 * old substring check refused it, and every refusal here must be a real
 * traversal or a non-exports path. The canonical-form re-check rides on
 * the instrumented FileProviderContractTest (the escape it pins:
 * securePath("../shared") must throw).
 */
public class ExportPathsTest {

    @Test
    public void theExportsRootItselfMapsToTheEmptyRelativePath() {
        assertEquals("", ExportPaths.exportsRelative("exports"));
    }

    @Test
    public void aNameCarryingTwoDotsIsAnOrdinaryExportNotAnEscape() {
        // The #129 regression: "a..b.domino" is a perfectly normal name and
        // the substring rule refused it (and "exports/..hidden.domino" too).
        assertEquals("a..b.domino", ExportPaths.exportsRelative("exports/a..b.domino"));
        assertEquals("..hidden.domino", ExportPaths.exportsRelative("exports/..hidden.domino"));
        assertEquals("x/notes..1.domino", ExportPaths.exportsRelative("exports/x/notes..1.domino"));
    }

    @Test
    public void aDotDotSegmentEscapesAndIsRefusedWhereverItSits() {
        assertNull(ExportPaths.exportsRelative(".."));
        assertNull(ExportPaths.exportsRelative("../shared"));
        assertNull(ExportPaths.exportsRelative("exports/.."));
        assertNull(ExportPaths.exportsRelative("exports/../secrets"));
        assertNull(ExportPaths.exportsRelative("exports/a/../.."));
        assertNull(ExportPaths.exportsRelative("exports/a/b/../c"));
    }

    @Test
    public void anythingNotUnderExportsIsRefused() {
        assertNull(ExportPaths.exportsRelative(null));
        assertNull(ExportPaths.exportsRelative(""));
        assertNull(ExportPaths.exportsRelative("/exports/notes.domino"));
        assertNull(ExportPaths.exportsRelative("notes.domino"));
        assertNull(ExportPaths.exportsRelative("exportss/notes.domino"));
        assertNull(ExportPaths.exportsRelative("updates/app.apk"));
    }

    @Test
    public void aSubtreeOfExportsStaysUnderIt() {
        assertEquals("sub/notes.domino", ExportPaths.exportsRelative("exports/sub/notes.domino"));
        assertEquals("sub/", ExportPaths.exportsRelative("exports/sub/"));
    }
}
