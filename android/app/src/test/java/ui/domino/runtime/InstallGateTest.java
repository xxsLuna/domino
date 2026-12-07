package ui.domino.runtime;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

/**
 * The package/version gate (negative tests 3, 4 and 5 of the 0.8.0 design):
 * an equal or lower versionCode is refused, and so is an APK that is not
 * this application — the dialog offered "update Domino", not "replace
 * Domino with something else" or "reinstall what you already have".
 */
public class InstallGateTest {

    private static final String PKG = "ui.domino.runtime";
    private static final long CURRENT = 800;

    @Test
    public void anEqualVersionCodeIsRefused() {
        // Negative test 3.
        assertEquals(
            InstallGate.Verdict.VERSION_NOT_NEWER,
            InstallGate.gate(PKG, CURRENT, PKG, CURRENT)
        );
    }

    @Test
    public void aLowerVersionCodeIsRefused() {
        // Negative test 4.
        assertEquals(
            InstallGate.Verdict.VERSION_NOT_NEWER,
            InstallGate.gate(PKG, CURRENT - 1, PKG, CURRENT)
        );
    }

    @Test
    public void aDifferentApplicationIdIsRefused() {
        // Negative test 5: right name, wrong package.
        assertEquals(
            InstallGate.Verdict.PACKAGE_MISMATCH,
            InstallGate.gate("ui.domino.otherruntime", CURRENT + 1, PKG, CURRENT)
        );
        assertEquals(
            InstallGate.Verdict.PACKAGE_MISMATCH,
            InstallGate.gate(null, CURRENT + 1, PKG, CURRENT)
        );
    }

    @Test
    public void aStrictlyNewerBuildOfThisAppPasses() {
        assertEquals(InstallGate.Verdict.OK, InstallGate.gate(PKG, CURRENT + 1, PKG, CURRENT));
    }
}
