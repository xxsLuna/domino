package ui.domino.runtime;

import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/**
 * Reads a document another app handed over ("Open with", a mail attachment):
 * the web layer receives the content://… (or legacy file://…) URI from the
 * VIEW intent but cannot open the stream itself, so this plugin does it
 * through the ContentResolver. It counts bytes as it reads and refuses
 * anything past maxBytes before a huge file ever reaches the WebView, and it
 * reports the provider's display name — the web loader checks that name
 * before parsing, because .domino has no registered MIME type and the intent
 * filter therefore also catches other text files.
 *
 * Rejections are reason codes: "TOO_BIG", or "READ_FAIL:…" for anything else.
 */
@CapacitorPlugin(name = "DominoDocument")
public class DominoDocumentPlugin extends Plugin {

    @PluginMethod
    public void read(PluginCall call) {
        String raw = call.getString("uri");
        if (raw == null || raw.isEmpty()) {
            call.reject("READ_FAIL:no uri");
            return;
        }
        Integer max = call.getInt("maxBytes");
        int maxBytes = max == null || max < 1 ? 4_000_000 : max;
        Uri uri = Uri.parse(raw);
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if (!scheme.equals("content") && !scheme.equals("file")) {
            call.reject("READ_FAIL:unsupported scheme " + scheme);
            return;
        }
        String name = displayName(uri, raw);
        try (InputStream in = getContext().getContentResolver().openInputStream(uri)) {
            if (in == null) {
                call.reject("READ_FAIL:unreadable uri");
                return;
            }
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[65536];
            int total = 0;
            while (true) {
                int n = in.read(chunk);
                if (n == -1) {
                    break;
                }
                total += n;
                if (total > maxBytes) {
                    call.reject("TOO_BIG");
                    return;
                }
                buf.write(chunk, 0, n);
            }
            JSObject ret = new JSObject();
            ret.put("name", name);
            ret.put("text", new String(buf.toByteArray(), StandardCharsets.UTF_8));
            call.resolve(ret);
        } catch (Exception e) {
            String why = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            call.reject("READ_FAIL:" + why);
        }
    }

    /** The providing app's display name, falling back to the URI's last path segment. */
    private String displayName(Uri uri, String raw) {
        if (ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) {
            try (Cursor c = getContext()
                .getContentResolver()
                .query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (idx >= 0) {
                        String name = c.getString(idx);
                        if (name != null && !name.isEmpty()) {
                            return name;
                        }
                    }
                }
            } catch (Exception ignored) {
                // Some providers refuse the metadata query: fall back to the path.
            }
        }
        String path = uri.getPath();
        if (path != null && !path.isEmpty()) {
            String trimmed = path.endsWith("/") ? path.substring(0, path.length() - 1) : path;
            int slash = trimmed.lastIndexOf('/');
            String last = slash >= 0 ? trimmed.substring(slash + 1) : trimmed;
            if (!last.isEmpty()) {
                return last;
            }
        }
        return raw;
    }
}
