package ui.domino.runtime;

import static org.junit.Assert.assertEquals;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;

/**
 * Signature continuity as pure comparison (negative tests 1 and 2 of the
 * 0.8.0 design): the signer SET must match exactly. An empty candidate is
 * "unsigned", and any difference in either direction is a mismatch — there
 * is no "close enough" and no trusting the installer to sort it out later.
 * The inputs here are the same normalized SHA-256 hexes the plugin extracts
 * on device; extraction against real archives is pinned instrumented.
 */
public class SignerCompareTest {

    private static final String A = "950e63ed12f4764f94627aeacfa936444f368e9e4cdf9e92273dfd5d9c1b5cb4";
    private static final String B = "a4b49d203bccd2fb2840e61677b8d760c503aa872ea32e92e0f12e0c5a9143b0";

    @Test
    public void anUnsignedApkIsRefused() {
        // Negative test 2: a parseable but signer-less APK must not reach
        // the installer at all.
        assertEquals(
            SignerCompare.Verdict.UNSIGNED,
            SignerCompare.compare(Collections.<String>emptyList(), Collections.singletonList(A))
        );
    }

    @Test
    public void aDifferentSignerIsRefused() {
        // Negative test 1: one differing signer (here, the only one) kills it.
        assertEquals(
            SignerCompare.Verdict.MISMATCH,
            SignerCompare.compare(Collections.singletonList(B), Collections.singletonList(A))
        );
    }

    @Test
    public void anExtraOrMissingSignerIsRefused() {
        List<String> installed = Collections.singletonList(A);
        assertEquals(
            SignerCompare.Verdict.MISMATCH,
            SignerCompare.compare(Arrays.asList(A, B), installed)
        );
        assertEquals(
            SignerCompare.Verdict.MISMATCH,
            SignerCompare.compare(Collections.singletonList(A), Arrays.asList(A, B))
        );
        // A candidate missing every signer is "unsigned" before it is a
        // mismatch — the refusal reason the user hears is the same one.
        assertEquals(
            SignerCompare.Verdict.UNSIGNED,
            SignerCompare.compare(Collections.<String>emptyList(), installed)
        );
    }

    @Test
    public void theSameSetPassesRegardlessOfOrderOrCase() {
        List<String> installed = Arrays.asList(A, B);
        List<String> candidate = Arrays.asList(B.toUpperCase(), A);
        assertEquals(SignerCompare.Verdict.OK, SignerCompare.compare(candidate, installed));
    }

    @Test
    public void anAppReportingNoSignersRefusesEverything() {
        // Unknown current state is not "matches unknown": refuse.
        assertEquals(
            SignerCompare.Verdict.MISMATCH,
            SignerCompare.compare(Collections.singletonList(A), Collections.<String>emptyList())
        );
    }
}
