package ui.domino.runtime;

import java.net.MalformedURLException;
import java.net.URL;
import java.util.Locale;

/**
 * The redirect fence for the APK download (design D2): every hop is parsed and
 * re-validated here instead of letting the connection follow redirects
 * silently — a 3xx could otherwise walk the request off to any host on the
 * network (or off https). The release assets start at {@code github.com} and
 * land on {@code *.githubusercontent.com}; nothing else is accepted, and the
 * hop count is capped so a Location loop cannot spin the downloader forever.
 *
 * Loopback http is allowed only for the instrumented tests, which serve a
 * fake release from 127.0.0.1; production always builds with it off.
 */
public final class RedirectPolicy {

    /** A redirect refusal, named so the UI can word it without any URL detail. */
    public static final class Violation extends Exception {
        public final String code;

        Violation(String code) {
            super(code);
            this.code = code;
        }
    }

    private final int maxHops;
    private final boolean loopbackHttpAllowed;

    /** Production fence: at most 5 redirects (a 6th is refused), https only. */
    public RedirectPolicy() {
        this(5, false);
    }

    public RedirectPolicy(int maxHops, boolean loopbackHttpAllowed) {
        this.maxHops = maxHops;
        this.loopbackHttpAllowed = loopbackHttpAllowed;
    }

    public int maxHops() {
        return maxHops;
    }

    /**
     * Validates one URL — the initial target (base {@code null}, hop 0) or a
     * resolved {@code Location} hop — and returns the parsed form. Scheme and
     * host are re-checked on every hop; credentials in the URL are refused
     * outright; a hop past the cap is refused before it is ever fetched.
     */
    public URL accept(String raw, URL base) throws Violation {
        return accept(raw, base, 0);
    }

    public URL accept(String raw, URL base, int hop) throws Violation {
        if (hop > maxHops) {
            throw new Violation("REDIRECT_HOPS");
        }
        if (raw == null || raw.isEmpty()) {
            throw new Violation("REDIRECT_HOST");
        }
        URL url;
        try {
            url = base == null ? new URL(raw) : new URL(base, raw);
        } catch (MalformedURLException e) {
            throw new Violation("REDIRECT_HOST");
        }
        if (url.getUserInfo() != null) {
            throw new Violation("REDIRECT_HOST");
        }
        String scheme = url.getProtocol() == null ? "" : url.getProtocol().toLowerCase(Locale.ROOT);
        String host = url.getHost() == null ? "" : url.getHost().toLowerCase(Locale.ROOT);
        boolean https = scheme.equals("https");
        if (!https) {
            boolean loopbackHttp = scheme.equals("http") && loopbackHttpAllowed && isLoopback(host);
            if (!loopbackHttp) {
                throw new Violation("REDIRECT_SCHEME");
            }
        }
        boolean allowedHost = host.equals("github.com") || host.endsWith(".githubusercontent.com")
            || (loopbackHttpAllowed && isLoopback(host));
        if (!allowedHost) {
            throw new Violation("REDIRECT_HOST");
        }
        return url;
    }

    private static boolean isLoopback(String host) {
        return host.equals("localhost")
            || host.equals("127.0.0.1")
            || host.equals("::1")
            || host.equals("[::1]");
    }
}
