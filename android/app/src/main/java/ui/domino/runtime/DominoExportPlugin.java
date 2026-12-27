package ui.domino.runtime;

import android.content.Context;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.IOException;

/**
 * Permission and symlink truth for the app's own exports/ directory — the
 * two things the stock Filesystem plugin cannot answer (#118-A/B): there is
 * no chmod in that plugin, and its listings cannot tell a regular file from
 * a link. Exports are plaintext copies of user dominoes, so their modes are
 * pinned (0700 dir, 0600 file) instead of inherited from the process umask,
 * and a startup sweep must be able to drop a symlink without ever reading
 * through it.
 *
 * Every path arrives exports-relative and is checked twice — textually and
 * then again on its canonical form — so no call can reach outside
 * filesDir/exports/, whichever symlink the entry may be. The core operations
 * are static (DominoInstallPlugin's pattern) so the instrumented suite can
 * measure the exact call the WebView makes, on a real device, with a real
 * filesystem — FileProviderContractTest pins that half.
 */
@CapacitorPlugin(name = "DominoExport")
public class DominoExportPlugin extends Plugin {

    @PluginMethod
    public void chmod(PluginCall call) {
        Integer mode = call.getInt("mode");
        if (mode == null || mode < 0 || mode > 07777) {
            call.reject("CHMOD_FAIL:bad mode");
            return;
        }
        // One path rule for every chmod this plugin answers (#129): the call
        // takes the same guarded() + Os.chmod route as the static seam and the
        // device measurement — the wrapper's own copy of the logic is gone, so
        // a rule can never change on only one of the two paths again. The
        // refusal words are the wrapper's own: which step said no stays
        // readable from the console.
        try {
            securePath(getContext(), call.getString("path"), mode);
            call.resolve();
        } catch (IllegalArgumentException outside) {
            call.reject("CHMOD_FAIL:path outside exports/");
        } catch (ErrnoException e) {
            call.reject("CHMOD_FAIL:" + e.getMessage());
        }
    }

    @PluginMethod
    public void isSymlink(PluginCall call) {
        File target = guarded(call.getString("path"));
        if (target == null) {
            call.reject("LINK_FAIL:path outside exports/");
            return;
        }
        try {
            int mode = (int) Os.lstat(target.getAbsolutePath()).st_mode;
            JSObject ret = new JSObject();
            ret.put("symlink", (mode & OsConstants.S_IFMT) == OsConstants.S_IFLNK);
            call.resolve(ret);
        } catch (ErrnoException e) {
            // Gone or unreadable metadata: the sweep fails closed on rejects.
            call.reject("LINK_FAIL:" + e.getMessage());
        }
    }

    /**
     * The exports-relative chmod the JS seam (nativeExport.secureExport)
     * runs, exposed for the device-side measurement. An escape attempt
     * throws instead of silently skipping: a pin that pinned nothing must
     * fail the caller that asked for it.
     */
    public static void securePath(Context ctx, String path, int mode) throws ErrnoException {
        File target = guarded(ctx, path);
        if (target == null) {
            throw new IllegalArgumentException("path outside exports/: " + path);
        }
        Os.chmod(target.getAbsolutePath(), mode);
    }

    /** The call's path, guarded against this plugin's context. */
    private File guarded(String raw) {
        return guarded(getContext(), raw);
    }

    /**
     * The call's exports-relative `path` resolved inside filesDir/exports/,
     * or null when it is not one: the textual rule first (ExportPaths —
     * relative, under "exports", and no path segment that IS ".."; a name
     * merely CONTAINING dots like "a..b.domino" is an ordinary file), then
     * the canonical form — a link that resolves out of the tree fails here
     * and never gets chmodded through its target.
     */
    private static File guarded(Context ctx, String raw) {
        String rel = ExportPaths.exportsRelative(raw);
        if (rel == null) {
            return null;
        }
        File root = new File(ctx.getFilesDir(), "exports");
        File target = rel.isEmpty() ? root : new File(root, rel);
        try {
            String canonical = target.getCanonicalPath();
            String rootCanonical = root.getCanonicalPath();
            if (!canonical.equals(rootCanonical) && !canonical.startsWith(rootCanonical + File.separator)) {
                return null;
            }
        } catch (IOException e) {
            return null;
        }
        return target;
    }
}
