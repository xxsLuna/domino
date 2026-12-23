package ui.domino.runtime;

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
 * filesDir/exports/, whichever symlink the entry may be.
 */
@CapacitorPlugin(name = "DominoExport")
public class DominoExportPlugin extends Plugin {

    @PluginMethod
    public void chmod(PluginCall call) {
        File target = guarded(call);
        if (target == null) {
            call.reject("CHMOD_FAIL:path outside exports/");
            return;
        }
        Integer mode = call.getInt("mode");
        if (mode == null || mode < 0 || mode > 07777) {
            call.reject("CHMOD_FAIL:bad mode");
            return;
        }
        try {
            Os.chmod(target.getAbsolutePath(), mode);
            call.resolve();
        } catch (ErrnoException e) {
            call.reject("CHMOD_FAIL:" + e.getMessage());
        }
    }

    @PluginMethod
    public void isSymlink(PluginCall call) {
        File target = guarded(call);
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
     * The call's exports-relative `path` resolved inside filesDir/exports/,
     * or null when it is not one: textual rules first (relative, under
     * "exports", no ".."), then the canonical form — a link that resolves
     * out of the tree fails here and never gets chmodded through its target.
     */
    private File guarded(PluginCall call) {
        String raw = call.getString("path");
        if (raw == null || raw.startsWith("/") || raw.contains("..")) {
            return null;
        }
        boolean isRoot = raw.equals("exports");
        if (!isRoot && !raw.startsWith("exports/")) {
            return null;
        }
        File root = new File(getContext().getFilesDir(), "exports");
        File target = isRoot ? root : new File(root, raw.substring("exports/".length()));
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
