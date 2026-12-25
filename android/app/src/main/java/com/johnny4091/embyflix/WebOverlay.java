package com.johnny4091.embyflix;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Outline;
import android.net.Uri;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

/**
 * NORAD's live Santa map shown in a box on the Santa Tracker page, so Santa moves across it with nothing to press.
 * Like the guide's small live picture (LivePreview) it is drawn by Android on top of the page at the box's place. It is a
 * WebView of its own with no bridge to the app, so NORAD's site (and whatever it loads) can't reach the device, and it
 * stays on NORAD's pages. It never takes the remote's focus: the remote stays on Aurora's page.
 */
final class WebOverlay {
    private final Activity activity;
    private final FrameLayout root;
    private final Runnable onGone;
    private WebView web;
    private String url = "";

    WebOverlay(Activity activity, FrameLayout root, Runnable onGone) {
        this.activity = activity;
        this.root = root;
        this.onGone = onGone;
    }

    void start(String pageUrl, int x, int y, int w, int h) {
        if (web == null) {
            web = new WebView(activity);
            web.setBackgroundColor(Color.parseColor("#071033"));
            WebSettings s = web.getSettings();
            s.setJavaScriptEnabled(true);
            s.setDomStorageEnabled(true);
            s.setMediaPlaybackRequiresUserGesture(true); // no sound starting by itself in a box on the page
            s.setAllowFileAccess(false);
            s.setAllowContentAccess(false);
            s.setSupportMultipleWindows(false);
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            web.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    return request.isForMainFrame() && !WebPageActivity.allowed(request.getUrl()); // stays on NORAD's pages
                }

                @Override
                @SuppressWarnings("deprecation")
                public boolean shouldOverrideUrlLoading(WebView view, String u) { // Android 5 and 6
                    return !WebPageActivity.allowed(Uri.parse(u));
                }

                @Override
                public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                    // NORAD's map was too much for the device: take the box away (after this callback) and let the page say so.
                    if (view == web) root.post(() -> { release(); if (onGone != null) onGone.run(); });
                    return true;
                }
            });
            web.setFocusable(false);
            web.setFocusableInTouchMode(false);
            web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            web.setOutlineProvider(new ViewOutlineProvider() {
                @Override
                public void getOutline(View v, Outline outline) { outline.setRoundRect(0, 0, v.getWidth(), v.getHeight(), 24f); }
            });
            web.setClipToOutline(true);
            root.addView(web, new FrameLayout.LayoutParams(Math.max(w, 1), Math.max(h, 1)));
        }
        move(x, y, w, h);
        web.setVisibility(View.VISIBLE);
        web.onResume();
        if (!pageUrl.equals(url)) {
            url = pageUrl;
            web.loadUrl(pageUrl);
        }
    }

    void move(int x, int y, int w, int h) {
        if (web == null || w < 40 || h < 24) return;
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) web.getLayoutParams();
        if (lp.width != w || lp.height != h || lp.leftMargin != x || lp.topMargin != y) {
            lp.width = w; lp.height = h; lp.leftMargin = x; lp.topMargin = y; lp.gravity = Gravity.TOP | Gravity.START;
            web.setLayoutParams(lp);
        }
    }

    /** Hides the map (a menu or sheet is open over the box, or it scrolled partly off the screen); it carries on when shown again. */
    void setVisible(boolean on) {
        if (web == null) return;
        web.setVisibility(on ? View.VISIBLE : View.INVISIBLE);
    }

    /** The app went to the background (or a player opened over it): stop the map's work until it comes back. */
    void pause() {
        if (web != null) web.onPause();
    }

    void resume() {
        if (web != null && web.getVisibility() == View.VISIBLE) web.onResume();
    }

    /** Takes the map away and frees it. Safe to call at any time. */
    void release() {
        url = "";
        if (web == null) return;
        WebView w = web;
        web = null;
        ViewGroup parent = (ViewGroup) w.getParent();
        if (parent != null) parent.removeView(w);
        try { w.stopLoading(); w.destroy(); } catch (RuntimeException ignored) { /* already gone */ }
    }
}
