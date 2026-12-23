package ui.domino.runtime;

import android.graphics.Color;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.activity.SystemBarStyle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // App-owned plugin reading "Open with" documents (content://… streams);
        // it must be registered before super.onCreate() builds the bridge.
        registerPlugin(DominoDocumentPlugin.class);
        // Streaming HTTP for LLM SSE: CapacitorHttp's patched fetch buffers the
        // whole body, so streamed answers need their own native connection.
        registerPlugin(DominoStreamPlugin.class);
        // 0.8.0 self-update: native APK download, verification gates and the
        // one-time-grant FileProvider handoff to the system installer.
        registerPlugin(DominoInstallPlugin.class);
        // #118-A/B: pinned 0700/0600 modes for exports/ and the symlink truth
        // its startup sweep needs — neither exists in the stock Filesystem.
        registerPlugin(DominoExportPlugin.class);
        // Draw behind the status/navigation bars; the web app pads itself with
        // the safe-area insets Capacitor's SystemBars plugin provides.
        // Bars start DARK (light icons, transparent): auto-detection keyed off
        // the old light window theme and washed the dark UI with a light
        // scrim. The web still refines the style per opened app via SystemBars.
        EdgeToEdge.enable(
            this,
            SystemBarStyle.dark(Color.TRANSPARENT),
            SystemBarStyle.dark(Color.TRANSPARENT)
        );
        super.onCreate(savedInstanceState);
    }
}
