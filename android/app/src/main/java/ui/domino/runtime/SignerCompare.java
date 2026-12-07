package ui.domino.runtime;

import java.util.Collection;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Signature continuity (design D1) as a pure comparison over normalized
 * signer identities (lowercase SHA-256 hex of each signing certificate).
 * The candidate APK must carry EXACTLY the same signer set as this installed
 * app: an unsigned APK (empty set) is refused, and so is any difference —
 * one extra signer, one missing signer, a different signer. The installer
 * would refuse a mismatch eventually, but silently and late, so this is the
 * real defense line: mismatch means delete the file and fall back, not pray.
 */
public final class SignerCompare {

    public enum Verdict {
        OK,
        UNSIGNED,
        MISMATCH
    }

    private SignerCompare() {}

    public static Verdict compare(Collection<String> archiveSigners, Collection<String> currentSigners) {
        Set<String> candidate = normalize(archiveSigners);
        Set<String> installed = normalize(currentSigners);
        if (candidate.isEmpty()) {
            return Verdict.UNSIGNED;
        }
        if (installed.isEmpty()) {
            // This app reports no signers (cannot happen for an installed
            // APK): refuse rather than treat "unknown" as "unknown matches".
            return Verdict.MISMATCH;
        }
        return candidate.equals(installed) ? Verdict.OK : Verdict.MISMATCH;
    }

    private static Set<String> normalize(Collection<String> signers) {
        Set<String> out = new HashSet<>();
        if (signers != null) {
            for (String signer : signers) {
                if (signer != null && !signer.isEmpty()) {
                    out.add(signer.toLowerCase(Locale.ROOT));
                }
            }
        }
        return out;
    }
}
