package ui.domino.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.fail;

import java.net.URL;
import org.junit.Test;

/**
 * The redirect fence's negative proofs (negative tests 9 and 10 of the
 * 0.8.0 design): a hop onto an unlisted host and a hop chain past the cap are
 * both refused by the policy alone — no connection to the new target is ever
 * opened, so a hostile Location cannot even be probed, let alone followed.
 */
public class RedirectPolicyTest {

    private static final String START =
        "https://github.com/xxsLuna/domino/releases/download/v0.8.0/domino-ui-0.8.0-android.apk";

    private static URL start() throws Exception {
        return new URL(START);
    }

    private static String hop(RedirectPolicy policy, String base, String location, int hop) throws Exception {
        try {
            policy.accept(location, base == null ? null : new URL(base), hop);
            return "ok";
        } catch (RedirectPolicy.Violation v) {
            return v.code;
        }
    }

    @Test
    public void theAssetOriginAndItsCdnAreAccepted() throws Exception {
        RedirectPolicy policy = new RedirectPolicy();
        assertNotNull("the release URL itself must pass", policy.accept(START, null));
        URL hop = policy.accept(
            "https://objects.githubusercontent.com/objects/abc",
            start(),
            1
        );
        assertEquals("objects.githubusercontent.com", hop.getHost());
    }

    @Test
    public void httpsIsMandatoryOnEveryHop() throws Exception {
        RedirectPolicy policy = new RedirectPolicy();
        // The initial target over plain http: refused.
        assertEquals("REDIRECT_SCHEME", hop(policy, null, "http://github.com/x/y.apk", 0));
        // A downgrade hop off the cdn: refused.
        assertEquals(
            "REDIRECT_SCHEME",
            hop(policy, START, "http://objects.githubusercontent.com/objects/abc", 1)
        );
    }

    @Test
    public void aRedirectToAnUnlistedHostIsRefused() throws Exception {
        // Negative test 9: the allowed origin 302s to evil.example.
        RedirectPolicy policy = new RedirectPolicy();
        assertEquals("REDIRECT_HOST", hop(policy, START, "https://evil.example/x.apk", 1));
        // Protocol-relative and bare-relative Locations resolve against the
        // base — and an off-origin result is still refused.
        assertEquals("REDIRECT_HOST", hop(policy, START, "//evil.example/x.apk", 1));
        // Credentials smuggled into an otherwise-listed host: refused too.
        assertEquals("REDIRECT_HOST", hop(policy, START, "https://me@github.com/x.apk", 1));
        // A broken Location cannot be followed either.
        assertEquals("REDIRECT_HOST", hop(policy, START, "", 1));
    }

    @Test
    public void theSixthHopIsRefused() throws Exception {
        // Negative test 10: 3xx chains are capped; the 6th redirect dies
        // before its target is contacted.
        RedirectPolicy policy = new RedirectPolicy();
        assertEquals(5, policy.maxHops());
        assertEquals("ok", hop(policy, START, "https://objects.githubusercontent.com/h5", 5));
        assertEquals("REDIRECT_HOPS", hop(policy, START, "https://github.com/h6", 6));
        assertEquals("REDIRECT_HOPS", hop(policy, START, "https://github.com/h7", 7));
    }

    @Test
    public void loopbackHttpIsAllowedOnlyForTheTestFence() throws Exception {
        RedirectPolicy test = new RedirectPolicy(5, true);
        assertNotNull(test.accept("http://127.0.0.1:8080/pkg.apk", null));
        // Even there, a hop to a non-loopback host stays refused.
        try {
            test.accept("https://evil.example/x.apk", new URL("http://127.0.0.1:8080/a"), 1);
            fail("evil.example must not pass the test fence either");
        } catch (RedirectPolicy.Violation v) {
            assertEquals("REDIRECT_HOST", v.code);
        }
        // And plain http off loopback is refused on the scheme alone.
        try {
            test.accept("http://objects.githubusercontent.com/x", new URL("http://127.0.0.1:8080/a"), 1);
            fail("http off-loopback must not pass the test fence");
        } catch (RedirectPolicy.Violation v) {
            assertEquals("REDIRECT_SCHEME", v.code);
        }
    }
}
