package com.johnny4091.embyflix;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.util.Locale;

/**
 * A website shown full screen in a window of its own: the Santa Tracker on NORAD's site (noradsanta.org).
 * It is kept apart from Aurora: this WebView has no bridge to the app, so the site (and whatever it loads) can't reach
 * the device the way Aurora's own screens can, and it stays on the sites allowed below. Back goes back a page, then
 * returns to Aurora.
 */
public class WebPageActivity extends Activity {
    static final String EXTRA_URL = "url";

    private WebView web;

    /** Only NORAD's Santa site (and its subdomains) can be opened here, by Aurora or by a link inside it. */
    static boolean allowed(Uri u) {
        if (u == null || !"https".equals(u.getScheme()) || u.getHost() == null) return false;
        String h = u.getHost().toLowerCase(Locale.US);
        return h.equals("noradsanta.org") || h.endsWith(".noradsanta.org");
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Uri start = Uri.parse(String.valueOf(getIntent().getStringExtra(EXTRA_URL)));
        if (!allowed(start)) { finish(); return; }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#060a1a"));
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#060a1a"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return leave(request.getUrl(), request.isForMainFrame());
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) { // Android 5 and 6
                return leave(Uri.parse(url), true);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                finish(); // the page's renderer crashed or ran out of memory: back to Aurora rather than taking the app down
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient());
        web.setFocusable(true);
        web.setFocusableInTouchMode(true);
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        hideBars();
        web.loadUrl(start.toString());
        web.requestFocus();
    }

    /**
     * True when a page change is not followed here. NORAD's own pages open in this window (and anything inside a frame of theirs);
     * a link to another site goes to the device's browser if it has one, and otherwise nowhere.
     */
    private boolean leave(Uri u, boolean mainFrame) {
        if (!mainFrame || allowed(u)) return false;
        if (u != null && ("https".equals(u.getScheme()) || "http".equals(u.getScheme()))) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, u).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            } catch (ActivityNotFoundException ignored) {
                // a TV with no browser: stay on the tracker
            }
        }
        return true;
    }

    @SuppressWarnings("deprecation")
    private void hideBars() {
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideBars();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (web != null) web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.stopLoading();
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
