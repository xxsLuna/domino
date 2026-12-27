package ui.domino.runtime;

/**
 * The textual rule behind every exports-relative path the DominoExport
 * plugin accepts (#129) — pulled out of DominoExportPlugin.guarded so plain
 * JVM tests can run it with no Context and no filesystem, while the plugin
 * layers its canonical-form re-check on top.
 *
 * The rule: `raw` must be relative (no leading "/") and either exactly
 * "exports" or prefixed "exports/". Past that, only a path SEGMENT that is
 * exactly ".." escapes — the earlier whole-string substring check also
 * refused ordinary names like "a..b.domino", which carry no traversal at
 * all. The answer is the path RELATIVE to exports/ ("" being exports/
 * itself); null means "not an exports/ path — refuse".
 */
final class ExportPaths {

    private ExportPaths() {}

    /** `raw` as a path relative to exports/, or null when it is not one. */
    static String exportsRelative(String raw) {
        if (raw == null || raw.isEmpty() || raw.startsWith("/")) {
            return null;
        }
        String rel;
        if (raw.equals("exports")) {
            rel = "";
        } else if (raw.startsWith("exports/")) {
            rel = raw.substring("exports/".length());
        } else {
            return null;
        }
        for (String segment : rel.split("/")) {
            if (segment.equals("..")) {
                return null;
            }
        }
        return rel;
    }
}
