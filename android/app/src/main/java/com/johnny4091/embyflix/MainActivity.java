package com.johnny4091.embyflix;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.KeyguardManager;
import android.app.UiModeManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageInstaller;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.Settings;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.view.inputmethod.InputMethodManager;
import android.widget.FrameLayout;

import androidx.core.content.FileProvider;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebViewAssetLoader;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/** Hosts the Aurora web app (bundled in assets/) in a full-screen WebView. */
public class MainActivity extends Activity {
    private static final String APP_HOST = "appassets.androidplatform.net";
    /** Updates come only from this repository's releases. */
    private static final String UPDATE_URL_PREFIX = "https://github.com/johnny4091-allstar/johnny4091-allstar/releases/download/";
    private static final String START_URL = "https://" + APP_HOST + "/assets/index.html";

    private FrameLayout root;
    private WebView webView;
    /** The running main screen, so the live player (a separate screen over it) can ask the page for things, like another category's channels. */
    private static MainActivity instance;
    static void callPage(final String js) {
        final MainActivity m = instance;
        if (m != null) m.runOnUiThread(() -> { if (m.webView != null) m.webView.evaluateJavascript(js, null); });
    }
    /** The small live picture in the Live TV guide (null until the guide asks for one). */
    private LivePreview preview;
    /** NORAD's live Santa map in the box on the Santa Tracker page (see WebOverlay). */
    private WebOverlay overlay;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private boolean playerMode;
    private boolean radioAwake; // the radio is playing: the screen stays lit even when no video player is open
    /**
     * HTTP for services that don't allow cross-site calls from a web page (Jellyseerr).
     * Result goes to window.auroraHttpDone(id, {status, body, setCookie}); status 0 means a network error.
     */
    private void nativeHttp(String id, String method, String url, String headersJson, String body) {
        JSONObject result = new JSONObject();
        HttpURLConnection conn = null;
        try {
            JSONObject headers = new JSONObject(headersJson == null || headersJson.isEmpty() ? "{}" : headersJson);
            String at = url;
            int status;
            final String firstHost = new URL(url).getHost();
            StringBuilder cookies = new StringBuilder();
            for (int hop = 0; ; hop++) {
                if (!at.startsWith("https://") && !at.startsWith("http://")) throw new IOException("unsupported address");
                conn = (HttpURLConnection) new URL(at).openConnection();
                conn.setRequestMethod(method);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(30000);
                // Followed below, so a move between http and https (common with TV providers) works too.
                conn.setInstanceFollowRedirects(false);
                boolean sameHost = new URL(at).getHost().equalsIgnoreCase(firstHost);
                for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                    String key = it.next();
                    // Sign-in details go only to the host that was asked, never on to wherever a redirect points.
                    if (!sameHost && key.matches("(?i)cookie|authorization|x-api-key|x-emby-token|x-emby-authorization")) continue;
                    conn.setRequestProperty(key, headers.getString(key));
                }
                if (body != null && !body.isEmpty()) {
                    conn.setDoOutput(true);
                    try (OutputStream out = conn.getOutputStream()) {
                        out.write(body.getBytes(StandardCharsets.UTF_8));
                    }
                }
                status = conn.getResponseCode();
                // Keep just the name=value part of each cookie (from every step of a redirect), to send back on later calls.
                for (Map.Entry<String, List<String>> h : conn.getHeaderFields().entrySet()) {
                    if (h.getKey() == null || !h.getKey().equalsIgnoreCase("Set-Cookie")) continue;
                    for (String c : h.getValue()) {
                        if (cookies.length() > 0) cookies.append("; ");
                        cookies.append(c.split(";", 2)[0].trim());
                    }
                }
                String next = status >= 300 && status < 400 && "GET".equals(method) && hop < 5 ? conn.getHeaderField("Location") : null;
                if (next == null) break;
                conn.disconnect();
                at = new URL(new URL(at), next).toString();
            }
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            result.put("status", status);
            result.put("body", in == null ? "" : readAll(in));
            result.put("setCookie", cookies.toString());
        } catch (Exception e) {
            try {
                result.put("status", 0).put("error", String.valueOf(e.getMessage()));
            } catch (Exception ignored) {
                // Leave the result empty.
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
        String js = "window.auroraHttpDone && window.auroraHttpDone(" + JSONObject.quote(id) + "," + result + ")";
        runOnUiThread(() -> webView.evaluateJavascript(js, null));
    }

    private static final int REQUEST_LIVE = 7;
    private static final int REQUEST_VOD = 8;
    private static final int REQUEST_UNLOCK = 9;

    // ---- App lock (phones only): the phone's own PIN, pattern or fingerprint to open Aurora ----
    private static final long LOCK_AFTER_MS = 60_000;
    private boolean appLockOn, locked, unlocking, inPlayer, tvDevice, resumed, allowShots;
    /** Set when a reminder notification opened the app: the page to show (read once by the page). */
    private static volatile String pendingHash;
    /**
     * Shared with the player screens: when any Aurora screen was last left (elapsed time, so changing the phone's clock
     * can't dodge it), and whether the lock is on. A player the viewer comes back to after a minute away closes itself
     * and the app lock asks for the PIN; before this, the players sat outside the lock.
     */
    /** How many player screens exist right now (they add and remove themselves). */
    static volatile int playersAlive;
    private long playerLaunchedAt;
    static volatile boolean lockActive;
    static volatile long awayAt;
    static void noteLeft() { awayAt = SystemClock.elapsedRealtime(); }
    static boolean lockDue() { return lockActive && awayAt > 0 && SystemClock.elapsedRealtime() - awayAt > LOCK_AFTER_MS; }
    private View lockView;

    private boolean deviceSecure() {
        KeyguardManager km = (KeyguardManager) getSystemService(KEYGUARD_SERVICE);
        return km != null && km.isDeviceSecure();
    }

    /** Covers the app and asks for the phone's lock. Never on a TV, and not if the phone has no screen lock. */
    private void lockNow() {
        if (tvDevice || !appLockOn || locked || !deviceSecure()) return;
        locked = true;
        // Nothing under the cover may be reached by keyboard, remote or a screen reader.
        webView.clearFocus();
        webView.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        if (lockView == null) {
            FrameLayout cover = new FrameLayout(this);
            cover.setBackgroundColor(Color.parseColor("#070C1C"));
            android.widget.LinearLayout col = new android.widget.LinearLayout(this);
            col.setOrientation(android.widget.LinearLayout.VERTICAL);
            col.setGravity(android.view.Gravity.CENTER);
            android.widget.TextView title = new android.widget.TextView(this);
            title.setText("Aurora is locked");
            title.setTextColor(Color.WHITE);
            title.setTextSize(22);
            android.widget.TextView button = new android.widget.TextView(this);
            button.setText("Unlock");
            button.setTextColor(Color.parseColor("#031317"));
            button.setBackgroundColor(Color.parseColor("#2AD4D0"));
            button.setTextSize(18);
            button.setPadding(80, 36, 80, 36);
            android.widget.LinearLayout.LayoutParams lp = new android.widget.LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.topMargin = 60;
            button.setOnClickListener(v -> requestUnlock());
            col.addView(title);
            col.addView(button, lp);
            cover.addView(col, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            cover.setClickable(true); // nothing underneath can be touched
            lockView = cover;
        }
        if (lockView.getParent() == null) {
            root.addView(lockView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        requestUnlock();
    }

    @SuppressWarnings("deprecation")
    private void requestUnlock() {
        if (unlocking) return;
        KeyguardManager km = (KeyguardManager) getSystemService(KEYGUARD_SERVICE);
        Intent confirm = km == null ? null : km.createConfirmDeviceCredentialIntent("Unlock Aurora", "Confirm it's you to open Aurora.");
        if (confirm == null) { unlock(); return; }
        unlocking = true;
        try {
            startActivityForResult(confirm, REQUEST_UNLOCK);
        } catch (Exception e) {
            unlocking = false;
        }
    }

    private void unlock() {
        locked = false;
        awayAt = 0;
        if (webView != null) webView.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        if (lockView != null && lockView.getParent() != null) root.removeView(lockView);
    }

    /** Is a player really open? A flag left set by mistake (no player screen exists any more) is cleared, so playing never goes dead. */
    private boolean playerBusy() {
        if (!inPlayer) return false;
        if (playersAlive <= 0 && SystemClock.elapsedRealtime() - playerLaunchedAt > 4000) {
            inPlayer = false;
            pageLog("A stuck 'player is open' flag was cleared");
            return false;
        }
        return true;
    }

    /** A line for the app log (Settings → Show app log), so what the native side did can be read afterwards. */
    private void pageLog(String message) {
        if (webView != null) webView.evaluateJavascript("window.auroraNativeLog && window.auroraNativeLog(" + JSONObject.quote(message) + ")", null);
    }

    /** Tells the page which channel was last watched when the native live player closes. */
    @SuppressWarnings("deprecation")
    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_UNLOCK) {
            unlocking = false;
            if (resultCode == RESULT_OK) unlock();
            return;
        }
        if (requestCode == REQUEST_VOD || requestCode == REQUEST_LIVE) {
            inPlayer = false;
            // Away from Aurora for over a minute while in the player (it closed itself): lock now.
            if (!locked && !unlocking && lockDue()) lockNow();
            if (!locked && !unlocking) awayAt = 0;
        }
        if (requestCode == REQUEST_VOD) {
            String result = data == null ? null : data.getStringExtra(VodPlayerActivity.RESULT_JSON);
            webView.evaluateJavascript("window.auroraVodClosed && window.auroraVodClosed("
                    + (result == null ? "null" : result) + ")", null);
            return;
        }
        if (requestCode != REQUEST_LIVE) return;
        LivePlayerActivity.pendingChannels = null;
        int index = data == null ? -1 : data.getIntExtra(LivePlayerActivity.RESULT_INDEX, -1);
        String stats = "null";
        if (data != null) {
            try {
                stats = new JSONObject().put("stalls", data.getIntExtra(LivePlayerActivity.RESULT_STALLS, 0))
                        .put("minutes", data.getIntExtra(LivePlayerActivity.RESULT_MINUTES, 0))
                        .put("buffer", String.valueOf(data.getStringExtra(LivePlayerActivity.RESULT_BUFFER)))
                        .put("favs", new org.json.JSONArray(data.getStringExtra(LivePlayerActivity.RESULT_FAVS) == null ? "[]" : data.getStringExtra(LivePlayerActivity.RESULT_FAVS)))
                        .put("visited", new org.json.JSONArray(data.getStringExtra(LivePlayerActivity.RESULT_VISITED) == null ? "[]" : data.getStringExtra(LivePlayerActivity.RESULT_VISITED)))
                        .put("groups", data.getBooleanExtra(LivePlayerActivity.RESULT_GROUPS, false))
                        .put("starts", data.getIntExtra(LivePlayerActivity.RESULT_STARTS, 0))
                        .put("startAvg", data.getIntExtra(LivePlayerActivity.RESULT_START_AVG, 0))
                        .put("startMax", data.getIntExtra(LivePlayerActivity.RESULT_START_MAX, 0))
                        .put("startSlow", data.getIntExtra(LivePlayerActivity.RESULT_START_SLOW, 0))
                        .put("startKbps", data.getIntExtra(LivePlayerActivity.RESULT_START_KBPS, 0))
                        .put("diag", String.valueOf(data.getStringExtra(LivePlayerActivity.RESULT_DIAG) == null ? "" : data.getStringExtra(LivePlayerActivity.RESULT_DIAG)))
                        .put("failed", data.getIntExtra(LivePlayerActivity.RESULT_FAILED, 0))
                        .put("failedName", String.valueOf(data.getStringExtra(LivePlayerActivity.RESULT_FAILED_NAME)))
                        .put("failedCode", data.getIntExtra(LivePlayerActivity.RESULT_FAILED_CODE, 0))
                        .put("deviceFailed", data.getStringExtra(LivePlayerActivity.RESULT_DEVICE_FAILED) == null ? "" : data.getStringExtra(LivePlayerActivity.RESULT_DEVICE_FAILED)).toString();
            } catch (Exception ignored) {
                // No stats.
            }
        }
        webView.evaluateJavascript("window.auroraLiveClosed && window.auroraLiveClosed(" + index + "," + stats + ")", null);
    }

    private static final String CREDENTIAL_KEY = "aurora-credentials";

    /** AES key that lives in Android's key store and can't be read out of it, even by this app. */
    private static SecretKey credentialKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (keyStore.containsAlias(CREDENTIAL_KEY)) {
            return ((KeyStore.SecretKeyEntry) keyStore.getEntry(CREDENTIAL_KEY, null)).getSecretKey();
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(CREDENTIAL_KEY,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        return generator.generateKey();
    }

    private static String readAll(InputStream in) throws IOException {
        try (InputStream input = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = input.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > 16 * 1024 * 1024) throw new IOException("the answer is too large");
            }
            return out.toString("UTF-8");
        }
    }

    /** A downloaded update waiting for the "install unknown apps" permission. */
    private File pendingApk;
    /** The last downloaded update, for "Try again" when the installer didn't show. */
    private File downloadedApk;
    private static final String ACTION_INSTALL_STATUS = "com.johnny4091.embyflix.INSTALL_STATUS";
    private BroadcastReceiver installReceiver;

    /** Screenshots and recordings are blocked only while the app lock is on and the customer hasn't allowed them. */
    private void applySecureFlag() {
        runOnUiThread(() -> {
            if (lockActive && !allowShots) getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
        });
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        instance = this;
        CrashRecorder.install(this);
        new Thread(() -> CacheCleaner.tidy(getApplicationContext()), "cache-tidy").start(); // keeps the app's own cache small
        captureLaunchHash(getIntent());
        tvDevice = detectTv();
        appLockOn = getSharedPreferences("aurora", MODE_PRIVATE).getBoolean("appLock", false);
        lockActive = appLockOn && !tvDevice;
        allowShots = getSharedPreferences("aurora", MODE_PRIVATE).getBoolean("allowShots", false);
        if (lockActive && !allowShots) getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE); // no picture of the app in the recents list

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#070C1C"));
        setContentView(root);
        createWebView();

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(START_URL);
        }
        lockNow();
    }

    /** Builds the WebView that shows the app. Also used to start over if Android stops the WebView's engine. */
    @SuppressLint("SetJavaScriptEnabled")
    private void createWebView() {
        webView = new WebView(this) {
            // TV remote: while a text box has the focus, Up and Down go to the keyboard system before the page, and with
            // no on-screen keyboard open nothing uses them, so the remote got stuck there (Settings → Help & feedback,
            // just below "Streaming quality"). With the keyboard closed, hand them to the page's own navigation instead.
            // With the keyboard open, they still move around the keyboard.
            @Override
            public boolean dispatchKeyEventPreIme(KeyEvent event) {
                int code = event.getKeyCode();
                if (tvDevice && (code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN)
                        && onCheckIsTextEditor() && !keyboardShowing(this)) {
                    if (event.getAction() == KeyEvent.ACTION_DOWN) {
                        evaluateJavascript("window.embyflixKey && window.embyflixKey('" + (code == KeyEvent.KEYCODE_DPAD_UP ? "up" : "down") + "')", null);
                    }
                    return true;
                }
                return super.dispatchKeyEventPreIme(event);
            }
        };
        // No scroll bars along the edges (the page scrolls with the remote or a swipe).
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        // Keep the page's engine at full priority while the live TV player covers it. By default Android
        // treats it as background work and stops it first when memory runs short, and the app then had to
        // load everything again when the viewer pressed Back.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }
        webView.setBackgroundColor(Color.parseColor("#070C1C"));
        root.addView(webView, 0, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        // The app is only ever loaded from its own bundled address; nothing needs the phone's files.
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        // Allow http:// Emby servers even though the app itself is served from https://.
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        // Honour the page's viewport width so TV mode can lay out on a fixed canvas scaled to the screen.
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(false);
        settings.setUserAgentString(settings.getUserAgentString() + " AuroraAndroid/" + versionName());

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                restartWebView(view);
                return true; // handled: keep the app running
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (APP_HOST.equals(uri.getHost())) return false;
                // Links to anything else open in the regular browser.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException ignored) {
                    // No browser installed; ignore the link.
                }
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customView = view;
                customViewCallback = callback;
                root.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                webView.setVisibility(View.GONE);
                setSystemBarsHidden(true);
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            }

            @Override
            public void onHideCustomView() {
                exitFullscreen();
            }

            @Override
            public Bitmap getDefaultVideoPoster() {
                // Avoid the grey placeholder WebView draws before a video starts.
                return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
            }
        });

        webView.addJavascriptInterface(new NativeBridge(), "EmbyFlixAndroid");

        webView.setFocusable(true);
        webView.setFocusableInTouchMode(true);
        webView.requestFocus();
    }

    /**
     * Android stopped the WebView's engine, usually to free memory for the live TV player on a TV box. Without
     * this the whole app would close; instead start the app page again in a fresh WebView.
     */
    private final java.util.ArrayDeque<Long> restarts = new java.util.ArrayDeque<>();

    private void restartWebView(WebView gone) {
        if (gone != webView || isFinishing() || isDestroyed()) return;
        if (overlay != null) overlay.release(); // the page is starting again: the Santa map's box goes with it
        // A page that dies as soon as it loads would otherwise restart for ever: after 3 in a minute, give up.
        long nowMs = SystemClock.elapsedRealtime();
        while (!restarts.isEmpty() && nowMs - restarts.peekFirst() > 60_000) restarts.pollFirst();
        if (restarts.size() >= 3) {
            android.widget.Toast.makeText(this, "Aurora ran out of memory. Close other apps and open it again.", android.widget.Toast.LENGTH_LONG).show();
            finish();
            return;
        }
        restarts.addLast(nowMs);
        if (customView != null) {
            root.removeView(customView);
            customView = null;
            customViewCallback = null;
        }
        root.removeView(gone);
        gone.destroy();
        createWebView();
        webView.loadUrl(START_URL);
        // While a player has the screen (the usual reason Android reclaimed the engine) the new page waits, paused, until
        // the app is back in front, rather than loading everything on top of the player's memory.
        if (!resumed) webView.onPause();
        if (playerMode) {
            playerMode = false;
            setSystemBarsHidden(false);
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        }
    }

    private String versionName() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "1";
        }
    }

    private void exitFullscreen() {
        if (customView == null) return;
        root.removeView(customView);
        customView = null;
        webView.setVisibility(View.VISIBLE);
        setSystemBarsHidden(playerMode);
        setRequestedOrientation(playerMode
                ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        if (customViewCallback != null) {
            customViewCallback.onCustomViewHidden();
            customViewCallback = null;
        }
    }

    @SuppressWarnings("deprecation")
    private void setSystemBarsHidden(boolean on) {
        View decor = getWindow().getDecorView();
        if (on) {
            decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    | View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        } else {
            decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
        }
    }

    private boolean detectTv() {
        UiModeManager uiMode = (UiModeManager) getSystemService(UI_MODE_SERVICE);
        return (uiMode != null && uiMode.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION)
                || getPackageManager().hasSystemFeature(PackageManager.FEATURE_LEANBACK)
                // Many Android TV boxes report neither of the above, but none has a touchscreen.
                || !getPackageManager().hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN);
    }

    /** Whether the on-screen keyboard is open over this view. */
    private static boolean keyboardShowing(View v) {
        WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(v);
        return insets != null && insets.isVisible(WindowInsetsCompat.Type.ime());
    }

    /** Remote buttons the web page can't receive reliably are forwarded to window.embyflixKey(). */
    private static String remoteAction(int keyCode) {
        switch (keyCode) {
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
            case KeyEvent.KEYCODE_HEADSETHOOK: return "playpause";
            case KeyEvent.KEYCODE_MEDIA_PLAY: return "play";
            case KeyEvent.KEYCODE_MEDIA_PAUSE: return "pause";
            case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD: return "ff";
            case KeyEvent.KEYCODE_MEDIA_REWIND: return "rw";
            case KeyEvent.KEYCODE_MEDIA_NEXT: return "next";
            case KeyEvent.KEYCODE_CHANNEL_UP: return "chup";
            case KeyEvent.KEYCODE_CHANNEL_DOWN: return "chdown";
            case KeyEvent.KEYCODE_GUIDE:
            case KeyEvent.KEYCODE_TV: return "guide";
            default: return null;
        }
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        // While locked only Back works: no key (keyboard, remote, media key) may reach the page under the cover.
        if (locked) return event.getKeyCode() == KeyEvent.KEYCODE_BACK ? super.dispatchKeyEvent(event) : true;
        // OK on a TV remote is sent in three parts (pressed, held, released) so the page can tell a press from a hold
        // (hold OK on a channel or title: add to Favorites). A plain press acts as before.
        if (customView == null && event.getKeyCode() == KeyEvent.KEYCODE_DPAD_CENTER) {
            String part = null;
            if (event.getAction() == KeyEvent.ACTION_DOWN) part = event.getRepeatCount() == 0 ? "selectdown" : event.getRepeatCount() == 1 ? "selecthold" : null;
            else if (event.getAction() == KeyEvent.ACTION_UP) part = "selectup";
            if (part != null) webView.evaluateJavascript("window.embyflixKey && window.embyflixKey('" + part + "')", null);
            return true;
        }
        String action = customView == null ? remoteAction(event.getKeyCode()) : null;
        if (action != null) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                webView.evaluateJavascript("window.embyflixKey && window.embyflixKey('" + action + "')", null);
            }
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (locked) { moveTaskToBack(true); return; }
        if (customView != null) {
            exitFullscreen();
            return;
        }
        // Let the web app close the player, details pop-up, or go back to Home first.
        // "true": the page handled it. "false": nothing left to close, leave. "null": the page threw an error, so don't leave on
        // a half-working page. No answer at all (a page that has hung): leave after a moment, so Back never goes dead.
        final boolean[] answered = {false};
        webView.evaluateJavascript("window.embyflixBack ? window.embyflixBack() : false", value -> {
            answered[0] = true;
            if ("false".equals(value)) finish();
        });
        webView.postDelayed(() -> { if (!answered[0] && !isFinishing()) finish(); }, 3000);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    @Override
    protected void onPause() {
        super.onPause();
        resumed = false;
        stopPreview(); // the guide's small picture and its provider connection don't carry on in the background
        if (overlay != null) overlay.pause();
        // Save the playback position before the WebView stops running the page.
        webView.evaluateJavascript("window.auroraPause && window.auroraPause()", null);
        webView.onPause();
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (!unlocking) noteLeft();
    }

    @Override
    protected void onStart() {
        super.onStart();
        // Away for a while (not just watching something in the player): ask again.
        if (!locked && !unlocking && !inPlayer && lockDue()) lockNow();
        // Back within the grace period: forget when we left, or an old time would lock the app right after the next
        // movie (when the player closes, the result handler checks the time the player recorded).
        if (!locked && !unlocking && !inPlayer) awayAt = 0;
    }

    private static void captureLaunchHash(Intent intent) {
        String h = intent == null ? null : intent.getStringExtra(Reminders.EXTRA_OPEN);
        if (h != null && h.startsWith("#/")) pendingHash = h;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureLaunchHash(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        listenToRadio();
        webView.onResume();
        if (overlay != null) overlay.resume();
        webView.evaluateJavascript("window.auroraRadioSync && window.auroraRadioSync()", null);
        webView.evaluateJavascript("window.auroraPreviewEvent && window.auroraPreviewEvent('resumed')", null);
        // Opened from a reminder notification: the page picks the target up (it also looks when it comes to the front).
        if (pendingHash != null) webView.evaluateJavascript("window.auroraTakeLaunch && window.auroraTakeLaunch()", null);
        // Back from the "install unknown apps" screen: carry on with the update.
        if (pendingApk != null && canInstallPackages()) installPendingApk();
    }

    @SuppressWarnings("deprecation")
    private int versionCode() {
        try {
            android.content.pm.PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return Build.VERSION.SDK_INT >= 28 ? (int) info.getLongVersionCode() : info.versionCode;
        } catch (Exception e) {
            return 0;
        }
    }

    /** Sends update progress to window.auroraUpdate() in the page. */
    private void notifyUpdate(String state, Object value) {
        try {
            JSONObject json = new JSONObject().put("state", state);
            if (value instanceof Integer) json.put("pct", value);
            else if (value != null) json.put("message", String.valueOf(value));
            String js = "window.auroraUpdate && window.auroraUpdate(" + json + ")";
            runOnUiThread(() -> webView.evaluateJavascript(js, null));
        } catch (Exception ignored) {
            // Nothing useful to report.
        }
    }

    /** Remote Help: the page drawn into a picture the old way (blank on devices that draw the page with the graphics chip, but all that older Android offers). */
    private android.graphics.Bitmap drawnShot(int bw, int bh, float sc) {
        try {
            android.graphics.Bitmap bm = android.graphics.Bitmap.createBitmap(bw, bh, android.graphics.Bitmap.Config.RGB_565);
            android.graphics.Canvas c = new android.graphics.Canvas(bm);
            c.scale(sc, sc);
            webView.draw(c);
            return bm;
        } catch (Throwable e) {
            return null;
        }
    }

    /** Remote Help: turns the picture into a JPEG off the main thread and hands it to the page (window.auroraShot(id, base64 or "")). */
    private void sendShot(String id, android.graphics.Bitmap shot, int quality) {
        new Thread(() -> {
            String b64 = "";
            try {
                if (shot != null) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream(60000);
                    shot.compress(android.graphics.Bitmap.CompressFormat.JPEG, Math.max(20, Math.min(80, quality)), out);
                    shot.recycle();
                    b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
                }
            } catch (Throwable ignored) {
                b64 = "";
            }
            final String js = "window.auroraShot && window.auroraShot(" + JSONObject.quote(id) + ",\"" + b64 + "\")";
            runOnUiThread(() -> webView.evaluateJavascript(js, null));
        }, "aurora-shot").start();
    }

    /** The size of an app's own files on disk (its APK and split APKs). Its data and cache are not counted: Android only tells those to an app the viewer gave special access. */
    private static long appSize(android.content.pm.ApplicationInfo ai) {
        long n = 0;
        try {
            if (ai.sourceDir != null) n += new File(ai.sourceDir).length();
            if (ai.splitSourceDirs != null) for (String s : ai.splitSourceDirs) n += new File(s).length();
        } catch (Throwable ignored) { /* unknown size */ }
        return n;
    }

    private void downloadUpdate(String url) {
        HttpURLConnection conn = null;
        try {
            File dir = new File(getCacheDir(), "updates");
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("no storage");
            File apk = new File(dir, "Aurora.apk");
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            int status = conn.getResponseCode();
            if (status >= 400) throw new IOException("HTTP " + status);
            // GitHub hands the file over from its own download servers; anything else is refused.
            String host = conn.getURL().getHost();
            if (!"https".equals(conn.getURL().getProtocol()) || !(host.equals("github.com") || host.endsWith(".github.com") || host.endsWith(".githubusercontent.com"))) {
                throw new IOException("the download came from an unexpected place");
            }
            long total = conn.getContentLengthLong(), done = 0;
            int lastPct = -1;
            try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(apk)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    done += n;
                    int pct = total > 0 ? (int) (done * 100 / total) : -1;
                    if (pct >= 0 && pct != lastPct) {
                        lastPct = pct;
                        notifyUpdate("progress", pct);
                    }
                }
            }
            if (total > 0 && done != total) throw new IOException("the download was cut short");
            downloadedApk = apk;
            pendingApk = apk;
            runOnUiThread(this::installPendingApk);
        } catch (Exception e) {
            notifyUpdate("error", e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /**
     * May this app install packages? Android 8 added a per-app switch for it (and the method to read it). Android 7 and older
     * (the Lite app, Fire OS 6) have none: calling it there crashed the app right after the download, so the update prompt
     * came back on every launch. On those versions the system installer asks for "unknown sources" itself.
     */
    private boolean canInstallPackages() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        try {
            return getPackageManager().canRequestPackageInstalls();
        } catch (Throwable t) {
            return true;
        }
    }

    @SuppressLint("InlinedApi") // only reached when canInstallPackages() is false, which never happens below Android 8
    private void installPendingApk() {
        File apk = pendingApk;
        if (apk == null) return;
        if (!canInstallPackages()) {
            notifyUpdate("permission", null);
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
                return; // onResume continues once it's allowed
            } catch (ActivityNotFoundException e) {
                // Some TV boxes have no such screen; try the installer anyway, which asks on its own.
            }
        }
        pendingApk = null;
        notifyUpdate("installing", null);
        // Android's installer service: the way app stores install updates, and the one TV boxes reliably show.
        // The older "open this file" route (below) is the fallback, and what "Try again" uses.
        new Thread(() -> {
            try {
                installWithSession(apk);
            } catch (Exception e) {
                runOnUiThread(() -> openInstaller(apk));
            }
        }, "aurora-install").start();
    }

    private void installWithSession(File apk) throws IOException {
        registerInstallReceiver();
        PackageInstaller installer = getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(getPackageName());
        params.setSize(apk.length());
        int id = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(id)) {
            try (InputStream in = new FileInputStream(apk); OutputStream out = session.openWrite("aurora.apk", 0, apk.length())) {
                byte[] buf = new byte[256 * 1024];
                for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
                session.fsync(out);
            }
            Intent status = new Intent(ACTION_INSTALL_STATUS).setPackage(getPackageName());
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent sender = PendingIntent.getBroadcast(this, id, status, flags);
            session.commit(sender.getIntentSender());
        } catch (IOException | RuntimeException e) {
            try { installer.abandonSession(id); } catch (Exception ignored) { /* already gone */ }
            throw e;
        }
    }

    /** Hears back from the installer service: show its confirmation screen, or report a failure. */
    private void registerInstallReceiver() {
        if (installReceiver != null) return;
        installReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
                if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                    @SuppressWarnings("deprecation")
                    Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                    if (confirm == null) { openInstaller(downloadedApk); return; }
                    try {
                        startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                    } catch (Exception e) {
                        openInstaller(downloadedApk);
                    }
                } else if (status == PackageInstaller.STATUS_FAILURE_ABORTED) {
                    notifyUpdate("cancelled", null);
                } else if (status != PackageInstaller.STATUS_SUCCESS) {
                    String message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
                    notifyUpdate("error", "the installer said: " + (message == null ? "status " + status : message));
                }
            }
        };
        IntentFilter filter = new IntentFilter(ACTION_INSTALL_STATUS);
        // Not exported on any Android version: other apps must not be able to send it a made-up result.
        androidx.core.content.ContextCompat.registerReceiver(this, installReceiver, filter, androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED);
    }

    /** The older route: open the file with the system installer. */
    private void openInstaller(File apk) {
        if (apk == null || !apk.exists()) { notifyUpdate("error", "the download is gone; press Update now again"); return; }
        try {
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".updates", apk);
            Intent install = new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            notifyUpdate("installing", null);
            startActivity(install);
        } catch (Exception e) {
            notifyUpdate("error", e.getMessage());
        }
    }

    @Override
    protected void onDestroy() {
        if (instance == this) instance = null;
        RadioService.listener = null;
        if (installReceiver != null) {
            try { unregisterReceiver(installReceiver); } catch (Exception ignored) { /* not registered */ }
        }
        stopPreview();
        root.removeAllViews();
        webView.destroy();
        super.onDestroy();
    }

    /**
     * The page's box (x, y, w, h in the page's own CSS pixels, viewW the page's width in them) in screen pixels. The scale is
     * worked out from the real width of the WebView, not from devicePixelRatio, which some TVs report differently from how
     * they actually draw the page.
     */
    private int[] previewRect(double x, double y, double w, double h, double viewW) {
        double scale = viewW > 0 && webView.getWidth() > 0 ? webView.getWidth() / viewW : getResources().getDisplayMetrics().density;
        return new int[] { (int) Math.round(x * scale) + webView.getLeft(), (int) Math.round(y * scale) + webView.getTop(), (int) Math.round(w * scale), (int) Math.round(h * scale) };
    }

    /** Pause or stop the radio service (only if it is running: this never starts it). */
    private void radioCommand(String action) {
        if ("stopped".equals(RadioService.lastState)) return;
        runOnUiThread(() -> {
            try { startService(new Intent(this, RadioService.class).setAction(action)); } catch (Exception ignored) { /* not allowed to start from here */ }
        });
    }

    /** Passes the radio service's news (playing, paused, a new song title...) on to the page. */
    private void listenToRadio() {
        RadioService.listener = (state, title) -> {
            if (webView == null) return;
            try {
                String js = "window.auroraRadioEvent && window.auroraRadioEvent(" + new JSONObject().put("state", state).put("title", title == null ? "" : title) + ")";
                runOnUiThread(() -> { if (webView != null) webView.evaluateJavascript(js, null); });
            } catch (Exception ignored) { /* nothing useful to report */ }
        };
    }

    /** Frees the guide's small live picture. Tells the page, which carries on when the app comes back. */
    private void stopPreview() {
        if (preview == null) return;
        boolean was = preview.running();
        preview.release();
        if (was && webView != null) webView.evaluateJavascript("window.auroraPreviewEvent && window.auroraPreviewEvent('released')", null);
    }

    /** Methods the web app can call as window.EmbyFlixAndroid.*. */
    private class NativeBridge {
        private final boolean tv = detectTv();

        @JavascriptInterface
        public boolean isTv() {
            return tv;
        }

        /** Settings → Clear cache: empties the picture/page cache and the downloaded guides and channel lists. Returns {"freedBytes": n}. */
        @JavascriptInterface
        public String clearCache() {
            long freed = CacheCleaner.clear(getApplicationContext());
            runOnUiThread(() -> { if (webView != null) webView.clearCache(true); });
            return "{\"freedBytes\":" + freed + "}";
        }

        @JavascriptInterface
        public int getVersionCode() {
            return versionCode();
        }

        @JavascriptInterface
        public String getVersionName() {
            return versionName();
        }

        /** Maker and model, e.g. "Arris FibeTV", so the admin dashboard can tell devices apart. */
        @JavascriptInterface
        public String getDeviceName() {
            String maker = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
            String model = Build.MODEL == null ? "" : Build.MODEL.trim();
            if (!maker.isEmpty() && model.toLowerCase().startsWith(maker.toLowerCase())) return model;
            String name = (maker.isEmpty() ? "" : Character.toUpperCase(maker.charAt(0)) + maker.substring(1) + " ") + model;
            return name.trim().isEmpty() ? "Android device" : name.trim();
        }

        /**
         * Makes the XMLTV guide at url ready in the background. Then window.auroraEpgDone(id, data) gets a short
         * summary ({channels, programmes}) or {error}; the page asks for listings with epgLookup.
         */
        @JavascriptInterface
        public void loadEpg(String id, String url, String userAgent) {
            new Thread(() -> {
                // Reading a big guide is long, busy work: keep it behind the app's screens and video.
                android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
                String result;
                try {
                    String ua = userAgent == null || userAgent.isEmpty() ? "Aurora/" + versionName() + " (Android)" : userAgent;
                    result = EpgLoader.load(MainActivity.this, url, ua);
                } catch (Throwable e) {
                    result = "{\"error\":" + JSONObject.quote(e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()) + "}";
                }
                String js = "window.auroraEpgDone && window.auroraEpgDone(" + JSONObject.quote(id) + "," + result + ")";
                runOnUiThread(() -> webView.evaluateJavascript(js, null));
            }, "aurora-epg").start();
        }

        /** Guide entries for the channels the page is showing; see EpgLoader.lookup. */
        @JavascriptInterface
        public String epgLookup(String url, String requestJson) {
            return EpgLoader.lookup(url, requestJson);
        }

        /**
         * Remote Help: a small picture of what the Aurora page is showing, for the support person the viewer gave their code to.
         * Only this app's own page is drawn (never another app or the device's screens). Answers window.auroraShot(id, base64 JPEG or "").
         */
        @JavascriptInterface
        public void captureScreen(String id, int maxWidth, int quality) {
            runOnUiThread(() -> {
                try {
                    int w = webView.getWidth(), h = webView.getHeight();
                    if (w <= 0 || h <= 0) { sendShot(id, null, quality); return; }
                    float sc = Math.min(1f, Math.max(160, Math.min(1280, maxWidth)) / (float) w);
                    int bw = Math.max(1, Math.round(w * sc)), bh = Math.max(1, Math.round(h * sc));
                    // The page is drawn by the graphics chip, and drawing such a view into a plain picture gives a blank one. Copying what
                    // the window really shows (Android 8 and up) gives the true picture; older devices fall back to drawing the view.
                    if (android.os.Build.VERSION.SDK_INT >= 26) {
                        final android.graphics.Bitmap bm = android.graphics.Bitmap.createBitmap(bw, bh, android.graphics.Bitmap.Config.ARGB_8888);
                        int[] at = new int[2];
                        webView.getLocationInWindow(at);
                        android.graphics.Rect src = new android.graphics.Rect(at[0], at[1], at[0] + w, at[1] + h);
                        android.view.PixelCopy.request(getWindow(), src, bm, result -> {
                            if (result == android.view.PixelCopy.SUCCESS) sendShot(id, bm, quality);
                            else { bm.recycle(); sendShot(id, drawnShot(bw, bh, sc), quality); }
                        }, new android.os.Handler(android.os.Looper.getMainLooper()));
                        return;
                    }
                    sendShot(id, drawnShot(bw, bh, sc), quality);
                } catch (Throwable e) {
                    sendShot(id, null, quality); // out of memory or a window that can't be copied: no picture this time
                }
            });
        }

        /**
         * Remote Help, Apps: the apps the viewer installed (not the ones that came with the device), biggest first, and how full the
         * storage is: {"total": bytes, "free": bytes, "apps": [{"pkg", "name", "size", "self"}]}. Only asked for during a help session.
         */
        @JavascriptInterface
        public String listApps() {
            try {
                android.content.pm.PackageManager pm = getPackageManager();
                org.json.JSONArray arr = new org.json.JSONArray();
                java.util.List<android.content.pm.ApplicationInfo> all = pm.getInstalledApplications(0);
                java.util.Collections.sort(all, (a, b) -> Long.compare(appSize(b), appSize(a)));
                for (android.content.pm.ApplicationInfo ai : all) {
                    if ((ai.flags & (android.content.pm.ApplicationInfo.FLAG_SYSTEM | android.content.pm.ApplicationInfo.FLAG_UPDATED_SYSTEM_APP)) != 0) continue;
                    if (arr.length() >= 150) break;
                    arr.put(new JSONObject().put("pkg", ai.packageName).put("name", String.valueOf(pm.getApplicationLabel(ai)))
                            .put("size", appSize(ai)).put("self", ai.packageName.equals(getPackageName())));
                }
                android.os.StatFs fs = new android.os.StatFs(android.os.Environment.getDataDirectory().getPath());
                return new JSONObject().put("total", fs.getTotalBytes()).put("free", fs.getAvailableBytes()).put("apps", arr).toString();
            } catch (Throwable e) {
                return "{\"error\":" + JSONObject.quote(String.valueOf(e.getMessage())) + "}";
            }
        }

        /** Remote Help, Apps: opens the system's own "Do you want to uninstall this app?" screen. The viewer decides. Never this app. */
        @JavascriptInterface
        public boolean uninstallApp(String pkg) {
            if (pkg == null || !pkg.matches("[A-Za-z0-9_.]{3,200}") || pkg.equals(getPackageName())) return false;
            try {
                getPackageManager().getApplicationInfo(pkg, 0); // it has to be installed
                Intent i = new Intent(Intent.ACTION_DELETE, Uri.parse("package:" + pkg));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                runOnUiThread(() -> { try { startActivity(i); } catch (Throwable ignored) { /* no uninstaller on this device */ } });
                return true;
            } catch (Throwable e) {
                return false;
            }
        }

        /** Leaves the app: the page calls it when the viewer answers Exit to "Do you really want to exit?". */
        @JavascriptInterface
        public void exitApp() {
            runOnUiThread(() -> { if (!isFinishing()) finish(); });
        }

        /** Like loadEpg, but first asks the Guard for its copy of the guide (made once for every device). */
        @JavascriptInterface
        public void loadEpgVia(String id, String url, String userAgent, String guardUrl, String token, String userId) {
            EpgLoader.useGuard(guardUrl, token, userId);
            loadEpg(id, url, userAgent);
        }

        /** What the guide is doing while it loads (downloading or reading, how far): see EpgLoader.progress. */
        @JavascriptInterface
        public String epgProgress() {
            return EpgLoader.progress();
        }

        /** How many of the given channels the guide covers; see EpgLoader.count. */
        @JavascriptInterface
        public String epgCount(String url, String requestJson) {
            return EpgLoader.count(url, requestJson);
        }

        /** Fetches a picture the page couldn't load itself; window.auroraImageDone(id, dataUrl or ""). */
        @JavascriptInterface
        public void fetchImage(String id, String url, String userAgent) {
            new Thread(() -> {
                String dataUrl = "";
                HttpURLConnection conn = null;
                try {
                    conn = (HttpURLConnection) new URL(url).openConnection();
                    conn.setConnectTimeout(8000);
                    conn.setReadTimeout(8000);
                    conn.setInstanceFollowRedirects(true);
                    if (userAgent != null && !userAgent.isEmpty()) conn.setRequestProperty("User-Agent", userAgent);
                    if (conn.getResponseCode() < 400) {
                        String type = conn.getContentType();
                        if (type == null || !type.startsWith("image/")) type = "image/png";
                        try (InputStream in = conn.getInputStream()) {
                            ByteArrayOutputStream buf = new ByteArrayOutputStream();
                            byte[] chunk = new byte[16384];
                            for (int n; (n = in.read(chunk)) > 0 && buf.size() < 600_000; ) buf.write(chunk, 0, n);
                            if (buf.size() < 600_000) dataUrl = "data:" + type.split(";")[0] + ";base64," + Base64.encodeToString(buf.toByteArray(), Base64.NO_WRAP);
                        }
                    }
                } catch (Exception ignored) {
                    // No picture.
                } finally {
                    if (conn != null) conn.disconnect();
                }
                String js = "window.auroraImageDone && window.auroraImageDone(" + JSONObject.quote(id) + "," + JSONObject.quote(dataUrl) + ")";
                runOnUiThread(() -> webView.evaluateJavascript(js, null));
            }, "aurora-image").start();
        }

        /** Details of a crash from the last time the app ran ("" if none); reading clears it. */
        @JavascriptInterface
        public String getLastCrash() {
            return CrashRecorder.take(MainActivity.this);
        }

        /** The page's answer to the split screen's request for categories or one category's channels (kind "cats", "cat" or "error"). */
        @JavascriptInterface
        public void multiData(String kind, String id, String json) {
            LivePlayerActivity.multiData(kind, id, json);
        }

        /** Plays M3U / Xtream live channels in the native player. channelsJson: [{name, url, logo, num, now}]. */
        @JavascriptInterface
        public void playLive(String channelsJson, int index, String group, String userAgent, String reportJson) {
            runOnUiThread(() -> {
                // A double tap (or a double OK press) must not open a second player: a second stream from the provider
                // can push a one-connection account over its limit.
                if (playerBusy()) { pageLog("Live player request ignored: a player is already open"); return; }
                if (preview != null) preview.release(); // one provider connection at a time
                LivePlayerActivity.pendingChannels = channelsJson;
                inPlayer = true;
                playerLaunchedAt = SystemClock.elapsedRealtime();
                Intent intent = new Intent(MainActivity.this, LivePlayerActivity.class);
                intent.putExtra(LivePlayerActivity.EXTRA_INDEX, index);
                intent.putExtra(LivePlayerActivity.EXTRA_GROUP, group);
                intent.putExtra(LivePlayerActivity.EXTRA_USER_AGENT, userAgent);
                intent.putExtra(LivePlayerActivity.EXTRA_REPORT, reportJson);
                startActivityForResult(intent, REQUEST_LIVE);
            });
        }

        // ----- Radio (Aurora Guard 1.63.0): plays in a service so it carries on with the screen off -----
        @JavascriptInterface
        public void radioPlay(String url, String name, String logo) {
            if (url == null || !url.startsWith("https://") || url.length() > 400) return;
            runOnUiThread(() -> {
                Intent i = new Intent(MainActivity.this, RadioService.class).setAction(RadioService.ACTION_PLAY)
                        .putExtra(RadioService.EXTRA_URL, url).putExtra(RadioService.EXTRA_NAME, name == null ? "Radio" : name);
                try {
                    if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
                } catch (Exception e) {
                    pageLog("Radio could not start: " + e.getMessage());
                    webView.evaluateJavascript("window.auroraRadioEvent && window.auroraRadioEvent({state:'error'})", null);
                }
            });
        }

        @JavascriptInterface
        public void radioPause() { radioCommand(RadioService.ACTION_PAUSE); }

        @JavascriptInterface
        public void radioStop() { radioCommand(RadioService.ACTION_STOP); }

        /** What the radio is doing now, for the page when it comes back to the front: {state, title}. */
        @JavascriptInterface
        public String radioState() {
            try { return new JSONObject().put("state", RadioService.lastState).put("title", RadioService.lastTitle).toString(); } catch (Exception e) { return "{}"; }
        }

        // ----- The small live picture in the Live TV guide (x, y, w, h in screen pixels of the page) -----
        @JavascriptInterface
        public void previewStart(String url, String userAgent, double x, double y, double w, double h, double viewW, boolean software) {
            runOnUiThread(() -> {
                if (inPlayer || !resumed) return;
                if (preview == null) preview = new LivePreview(MainActivity.this, root,
                        () -> webView.evaluateJavascript("window.auroraPreviewEvent && window.auroraPreviewEvent('failed')", null));
                int[] r = previewRect(x, y, w, h, viewW);
                preview.start(url, userAgent, r[0], r[1], r[2], r[3], software);
            });
        }

        @JavascriptInterface
        public void previewMove(double x, double y, double w, double h, double viewW) {
            runOnUiThread(() -> {
                if (preview == null) return;
                int[] r = previewRect(x, y, w, h, viewW);
                preview.move(r[0], r[1], r[2], r[3]);
            });
        }

        @JavascriptInterface
        public void previewVisible(boolean on) {
            runOnUiThread(() -> { if (preview != null) preview.setVisible(on); });
        }

        @JavascriptInterface
        public void previewStop() {
            runOnUiThread(() -> { if (preview != null) preview.release(); });
        }

        /** Plays an Emby movie or episode in the native player; specJson is described in VodPlayerActivity. */
        @JavascriptInterface
        public void playVod(String specJson) {
            runOnUiThread(() -> {
                if (playerBusy()) { pageLog("Player request ignored: a player is already open"); return; }
                if (preview != null) preview.release();
                inPlayer = true;
                playerLaunchedAt = SystemClock.elapsedRealtime();
                Intent intent = new Intent(MainActivity.this, VodPlayerActivity.class);
                intent.putExtra(VodPlayerActivity.EXTRA_SPEC, specJson);
                try {
                    startActivityForResult(intent, REQUEST_VOD);
                } catch (RuntimeException e) {
                    inPlayer = false;
                    pageLog("The player screen could not be opened: " + e);
                }
            });
        }

        /**
         * What this device's decoders handle, so Emby sends files as they are whenever it can:
         * {"video": ["h264", "hevc", …], "audio": ["aac", "ac3", …], "hevc10": true, "maxWidth": 3840}.
         */
        @JavascriptInterface
        public String getCodecs() {
            return Codecs.describe();
        }

        /**
         * NORAD's live Santa map in the box on the Santa Tracker page, drawn over the page at the box's place (x, y, w, h in page
         * pixels; viewW is the page's width). Only NORAD's site. The page moves it, hides it under a menu, and stops it when it leaves.
         */
        @JavascriptInterface
        public boolean webOverlayStart(String url, double x, double y, double w, double h, double viewW) {
            final Uri u;
            try { u = Uri.parse(url); } catch (RuntimeException e) { return false; }
            if (!WebPageActivity.allowed(u)) return false;
            runOnUiThread(() -> {
                if (inPlayer || !resumed) return;
                if (overlay == null) overlay = new WebOverlay(MainActivity.this, root,
                        () -> webView.evaluateJavascript("window.auroraSantaEvent && window.auroraSantaEvent('gone')", null));
                int[] r = previewRect(x, y, w, h, viewW);
                overlay.start(u.toString(), r[0], r[1], r[2], r[3]);
            });
            return true;
        }

        @JavascriptInterface
        public void webOverlayMove(double x, double y, double w, double h, double viewW) {
            runOnUiThread(() -> {
                if (overlay == null) return;
                int[] r = previewRect(x, y, w, h, viewW);
                overlay.move(r[0], r[1], r[2], r[3]);
            });
        }

        @JavascriptInterface
        public void webOverlayVisible(boolean on) {
            runOnUiThread(() -> { if (overlay != null) overlay.setVisible(on); });
        }

        @JavascriptInterface
        public void webOverlayStop() {
            runOnUiThread(() -> { if (overlay != null) overlay.release(); });
        }

        /** The Santa Tracker: NORAD's site full screen in a window of its own, apart from the app (see WebPageActivity). Only that site. */
        @JavascriptInterface
        public boolean openWebPage(String url) {
            final Uri u;
            try { u = Uri.parse(url); } catch (RuntimeException e) { return false; }
            if (!WebPageActivity.allowed(u)) return false;
            runOnUiThread(() -> {
                if (preview != null) preview.release(); // the Live TV guide's small picture
                try {
                    startActivity(new Intent(MainActivity.this, WebPageActivity.class).putExtra(WebPageActivity.EXTRA_URL, u.toString()));
                } catch (RuntimeException e) {
                    pageLog("The Santa Tracker could not be opened: " + e);
                }
            });
            return true;
        }

        /** Opens a YouTube video in the YouTube app. Returns false if there isn't one (the page then plays it itself). */
        @JavascriptInterface
        public boolean openYouTube(String videoId) {
            if (videoId == null || !videoId.matches("[\\w-]{11}")) return false;
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse("vnd.youtube:" + videoId))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
                return true;
            } catch (ActivityNotFoundException e) {
                return false;
            }
        }

        /** Encrypts text with the key-store key; returns "iv:ciphertext" in Base64, or null on failure. */
        @JavascriptInterface
        public String encrypt(String plain) {
            try {
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, credentialKey());
                byte[] sealed = cipher.doFinal(plain.getBytes(StandardCharsets.UTF_8));
                return Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + ":" + Base64.encodeToString(sealed, Base64.NO_WRAP);
            } catch (Exception e) {
                return null;
            }
        }

        /** Reverses encrypt(); null if the text can't be decrypted (for example after the key store was reset). */
        @JavascriptInterface
        public String decrypt(String blob) {
            try {
                String[] parts = blob.split(":", 2);
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, credentialKey(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
                return new String(cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
            } catch (Exception e) {
                return null;
            }
        }

        @JavascriptInterface
        public void httpRequest(String id, String method, String url, String headersJson, String body) {
            new Thread(() -> nativeHttp(id, method, url, headersJson, body), "aurora-http").start();
        }

        /**
         * Gets a channel list from the TV provider (see IptvFetcher). Then window.auroraIptvDone(id, {status, stale,
         * error}); the page reads the text with iptvOpen / iptvRead.
         */
        @JavascriptInterface
        public void iptvFetch(String id, String url, String userAgent, double maxAgeMs, boolean allowStale, boolean liveOnly, int timeoutMs) {
            new Thread(() -> {
                String ua = userAgent == null || userAgent.isEmpty() ? "Aurora/" + versionName() + " (Android)" : userAgent;
                JSONObject r = IptvFetcher.fetch(MainActivity.this, url, ua, (long) maxAgeMs, allowStale, liveOnly, timeoutMs);
                String js = "window.auroraIptvDone && window.auroraIptvDone(" + JSONObject.quote(id) + "," + r + ")";
                runOnUiThread(() -> webView.evaluateJavascript(js, null));
            }, "aurora-iptv").start();
        }

        @JavascriptInterface
        public int iptvOpen(String url, boolean liveOnly) {
            return IptvFetcher.open(MainActivity.this, url, liveOnly);
        }

        @JavascriptInterface
        public String iptvRead(int handle, int maxChars) {
            return IptvFetcher.read(handle, maxChars);
        }

        @JavascriptInterface
        public void iptvClose(int handle) {
            IptvFetcher.close(handle);
        }

        /** Downloads the APK at url and opens the system installer. Progress goes to window.auroraUpdate(). */
        @JavascriptInterface
        public void installUpdate(String url) {
            if (url == null || !url.startsWith(UPDATE_URL_PREFIX)) {
                notifyUpdate("error", "unexpected download address");
                return;
            }
            new Thread(() -> downloadUpdate(url), "aurora-update").start();
        }

        /** "Try again" on the update screen: open the downloaded update with the system installer. */
        @JavascriptInterface
        public void openInstaller() {
            runOnUiThread(() -> {
                if (downloadedApk != null && downloadedApk.exists()) MainActivity.this.openInstaller(downloadedApk);
                else notifyUpdate("error", "the download is gone; press Update now again");
            });
        }

        /** Phones: whether the phone has a screen lock Aurora can ask for. Always false on a TV. */
        @JavascriptInterface
        public boolean canAppLock() {
            return !tv && deviceSecure();
        }

        /** Turns the start-up lock on or off. Ignored on a TV. */
        @JavascriptInterface
        public void setAppLock(boolean on) {
            if (tv) return;
            appLockOn = on;
            lockActive = on;
            applySecureFlag();
            getSharedPreferences("aurora", MODE_PRIVATE).edit().putBoolean("appLock", on).apply();
        }

        /** Offline downloads (see Downloads.java). Returns "" when started, otherwise a sentence for the customer. */
        @JavascriptInterface
        public String startDownload(String itemId, String url, String token, String title, String subtitle, String ext, boolean wifiOnly) {
            return Downloads.start(getApplicationContext(), itemId, url, token, title, subtitle, ext, wifiOnly);
        }

        @JavascriptInterface
        public String downloadsList() {
            return Downloads.list(getApplicationContext());
        }

        @JavascriptInterface
        public void removeDownload(String itemId) {
            Downloads.remove(getApplicationContext(), itemId);
        }

        @JavascriptInterface
        public void removeAllDownloads() {
            Downloads.removeAll(getApplicationContext());
        }

        @JavascriptInterface
        public String downloadsStorage() {
            return Downloads.storage(getApplicationContext());
        }

        /** A game reminder: a notification at this time (ms since 1970) that opens Live TV → Sports. */
        @JavascriptInterface
        public void scheduleReminder(String id, String title, String text, double whenMs) {
            Reminders.schedule(getApplicationContext(), id, title, text, (long) whenMs);
        }

        @JavascriptInterface
        public void cancelReminder(String id) {
            Reminders.cancel(getApplicationContext(), id);
        }

        /** Whether notifications can be shown (Android 13 and newer ask the customer first). */
        @JavascriptInterface
        public boolean canNotify() {
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) return false;
            android.app.NotificationManager nm = (android.app.NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            return nm == null || nm.areNotificationsEnabled();
        }

        /** Asks for the notification permission (Android 13 and newer). */
        @JavascriptInterface
        public void requestNotifyPermission() {
            if (Build.VERSION.SDK_INT < 33) return;
            runOnUiThread(() -> requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 77));
        }

        /** The page asked for by the notification the customer tapped (once), or "". */
        @JavascriptInterface
        public String takeLaunchHash() {
            String h = pendingHash == null ? "" : pendingHash;
            pendingHash = null;
            return h;
        }

        /** While the lock is on the window is hidden from screenshots and recordings; this lets the customer allow them. Ignored on a TV. */
        @JavascriptInterface
        public void setAllowScreenshots(boolean on) {
            if (tv) return;
            allowShots = on;
            applySecureFlag();
            getSharedPreferences("aurora", MODE_PRIVATE).edit().putBoolean("allowShots", on).apply();
        }

        /** Opens the on-screen keyboard for the focused text field (needed with a TV remote). */
        @JavascriptInterface
        public void showKeyboard() {
            runOnUiThread(() -> {
                webView.requestFocus();
                InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                if (imm == null) return;
                // Give the page a moment to focus its text box, then ask. A polite (implicit) request is silently ignored on
                // Fire TV and some other boxes, because their remote counts as a hardware keyboard: it says "shown" and nothing
                // appears. So a TV asks firmly straight away, and if the keyboard still hasn't come up it asks again another way.
                webView.postDelayed(() -> {
                    boolean shown = imm.showSoftInput(webView, tvDevice ? InputMethodManager.SHOW_FORCED : InputMethodManager.SHOW_IMPLICIT);
                    if (!shown) imm.showSoftInput(webView, InputMethodManager.SHOW_FORCED);
                }, 150);
                webView.postDelayed(() -> {
                    if (keyboardShowing(webView) || !webView.hasFocus()) return;
                    // Still no keyboard: the newer way, through the window, then a toggle as the last resort.
                    WindowInsetsControllerCompat controller = ViewCompat.getWindowInsetsController(webView);
                    if (controller != null) controller.show(WindowInsetsCompat.Type.ime());
                }, 700);
                webView.postDelayed(() -> {
                    if (keyboardShowing(webView) || !webView.hasFocus() || !webView.onCheckIsTextEditor()) return;
                    imm.showSoftInput(webView, InputMethodManager.SHOW_FORCED);
                }, 1400);
            });
        }

        /** The radio is playing: keep the screen lit (and the TV's screensaver away), as while a video plays. Off again when it pauses or stops. */
        @JavascriptInterface
        public void keepScreenOn(boolean on) {
            runOnUiThread(() -> {
                radioAwake = on;
                if (on || playerMode) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        /** Video player open: keep the screen on, hide the system bars and turn to landscape. */
        @JavascriptInterface
        public void setPlayerMode(boolean on) {
            runOnUiThread(() -> {
                playerMode = on;
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else if (!radioAwake) getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON); // the radio may still be playing
                if (customView == null) {
                    setSystemBarsHidden(on);
                    setRequestedOrientation(on
                            ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                            : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                }
            });
        }
    }
}
