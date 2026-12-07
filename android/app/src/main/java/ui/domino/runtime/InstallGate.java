package ui.domino.runtime;

/**
 * The package/version gate (design D4): the APK being handed to the installer
 * must be OUR app and strictly NEWER. Equal or lower versionCode is refused —
 * reinstalling the same build looks like a successful update but proves
 * nothing, and a downgrade over a channel without an explicit user choice is
 * not what the dialog offered.
 *
 * Pure data in, verdict out, so the comparison itself is unit-testable.
 */
public final class InstallGate {

    public enum Verdict {
        OK,
        PACKAGE_MISMATCH,
        VERSION_NOT_NEWER
    }

    private InstallGate() {}

    public static Verdict gate(
        String archivePackage,
        long archiveVersionCode,
        String currentPackage,
        long currentVersionCode
    ) {
        if (archivePackage == null || currentPackage == null || !archivePackage.equals(currentPackage)) {
            return Verdict.PACKAGE_MISMATCH;
        }
        if (archiveVersionCode <= currentVersionCode) {
            return Verdict.VERSION_NOT_NEWER;
        }
        return Verdict.OK;
    }
}
