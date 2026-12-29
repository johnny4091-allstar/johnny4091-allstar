package com.johnny4091.embyflix;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.common.Tracks;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.TransferListener;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy;
import androidx.media3.ui.PlayerView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Full-screen player for Emby movies and episodes. ExoPlayer plays most files as they are (MKV, MP4, HEVC,
 * AC3 …), so Emby rarely has to convert them, and when it does, ExoPlayer handles Emby's HLS stream far more
 * smoothly than the WebView's video element.
 *
 * The page works out what to play (Emby's PlaybackInfo) and hands over a JSON spec:
 * {url, hls, startMs, title, subtitle, subs: [{url, lang, label, format}], introStartMs, introEndMs, creditsMs,
 *  nextTitle, report: {base, auth, itemId, mediaSourceId, playSessionId, playMethod, deviceId, audioIndex, subtitleIndex}}
 * This screen tells Emby the position itself (so Continue Watching is right), and returns
 * {positionMs, ended, next, error, ready} to the page when it closes.
 */
@OptIn(markerClass = UnstableApi.class)
public class VodPlayerActivity extends Activity {
    static final String EXTRA_SPEC = "spec";
    static final String RESULT_JSON = "result";

    private static final int ACCENT = Color.parseColor("#2AD4D0");
    private static final long SEEK_MS = 10000;
    private static final long PROGRESS_MS = 10000;
    private static final int MAX_RETRIES = 4;
    private static final int START_RETRIES = 2; // tries before the first picture
    /** An error this close to the end counts as the end. */
    private static final long END_SLACK_MS = 30000;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService reports = Executors.newSingleThreadExecutor();

    private JSONObject spec, report;
    private String url, playMethod;
    private boolean hls;
    private final List<MediaItem.SubtitleConfiguration> subs = new ArrayList<>();
    private long introStart = -1, introEnd = -1, credits = -1;
    // No intro marker from the server: a rough "skip ahead" for the first minutes of an episode (0 = off).
    private long fallbackSkipMs = 0, fallbackFromMs = 3000, fallbackUntilMs = 33000;
    private boolean fallbackDone = false;
    private String nextTitle = "";

    private ExoPlayer player;
    private PlayerView playerView;
    private AuroraLoader loader;
    private AuroraControls controls;
    /** Darkens the picture while a running video buffers, under the Aurora loader. */
    private View dim;
    private TextView status, skipIntro, nextButton;
    /** A quality picked in the player: the page plays the video again from here at that quality. */
    private long qualityPick;

    /** Where to start (again) when the player is (re)built. */
    private long resumeMs;
    private boolean everReady, ended, stopped, closing, reportedStart, touched;
    private int retries;
    private long endStuckSince, stallSince, loadingSince;
    private int stalls;
    private long stalledMs, stallStart, playingSince;
    private boolean wasReady, seeking;
    /** How long a film may sit buffering before the player reconnects; the page can set it (Admin → Playback). */
    private long stallMs = 30000;
    private String error;
    /** The page can try another way if this one never starts (see canFallback in the spec); then we leave by ourselves. */
    private boolean canFallback, autoFallback;
    /** What arrived before a video that never started was given up on (bytes, the tracks it found), for the app log. */
    private final AtomicLong bytesIn = new AtomicLong();
    private String note;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        MainActivity.playersAlive++;
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        hideSystemBars();
        try {
            spec = new JSONObject(getIntent().getStringExtra(EXTRA_SPEC));
        } catch (Exception e) {
            finish();
            return;
        }
        url = spec.optString("url");
        if (url.isEmpty()) { finish(); return; }
        hls = spec.optBoolean("hls");
        resumeMs = Math.max(0, spec.optLong("startMs"));
        introStart = spec.optLong("introStartMs", -1);
        introEnd = spec.optLong("introEndMs", -1);
        fallbackSkipMs = spec.optLong("fallbackSkipMs", 0);
        fallbackFromMs = spec.optLong("fallbackFromMs", 3000);
        fallbackUntilMs = spec.optLong("fallbackUntilMs", 33000);
        credits = spec.optLong("creditsMs", -1);
        nextTitle = spec.optString("nextTitle", "");
        report = spec.optJSONObject("report");
        if (report == null) report = new JSONObject();
        playMethod = report.optString("playMethod", "DirectPlay");
        canFallback = spec.optBoolean("canFallback");
        int stallSeconds = spec.optInt("stallSeconds", 30);
        if (stallSeconds >= 8 && stallSeconds <= 120) stallMs = stallSeconds * 1000L;
        JSONArray s = spec.optJSONArray("subs");
        for (int i = 0; s != null && i < s.length(); i++) {
            JSONObject o = s.optJSONObject(i);
            if (o == null || o.optString("url").isEmpty()) continue;
            String format = o.optString("format", "vtt").toLowerCase();
            String mime = format.equals("srt") || format.equals("subrip") ? MimeTypes.APPLICATION_SUBRIP
                    : format.equals("ass") || format.equals("ssa") ? MimeTypes.TEXT_SSA : MimeTypes.TEXT_VTT;
            subs.add(new MediaItem.SubtitleConfiguration.Builder(Uri.parse(o.optString("url")))
                    .setMimeType(mime)
                    .setLanguage(o.optString("lang", null))
                    .setLabel(o.optString("label", null))
                    .setSelectionFlags(o.optBoolean("selected") ? C.SELECTION_FLAG_DEFAULT : 0)
                    .build());
        }
        buildViews();
        buildPlayer();
    }

    // ---------- Player ----------

    /**
     * How much video to hold in memory: a third of what this device allows the app, 32-160 MB. Films are
     * often 10-40 Mbps when sent as they are, so 64 MB was only 13-50 seconds and a slow moment on the
     * internet stopped playback. This screen has little else in memory, unlike live TV's channel list.
     */
    private int bufferBytes() {
        ActivityManager am = (ActivityManager) getSystemService(ACTIVITY_SERVICE);
        int heapMb = am == null ? 192 : Math.max(am.getMemoryClass(), am.getLargeMemoryClass());
        int mb = Math.max(32, Math.min(160, heapMb / 3));
        if (am != null && am.isLowRamDevice()) mb = 32;
        return mb * 1024 * 1024;
    }

    private void buildPlayer() {
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setUserAgent("Aurora (Android)")
                .setAllowCrossProtocolRedirects(true)
                .setConnectTimeoutMs(15000)
                .setReadTimeoutMs(20000)
                .setTransferListener(new TransferListener() {
                    @Override public void onTransferInitializing(DataSource source, DataSpec dataSpec, boolean isNetwork) { }
                    @Override public void onTransferStart(DataSource source, DataSpec dataSpec, boolean isNetwork) { }
                    @Override public void onBytesTransferred(DataSource source, DataSpec dataSpec, boolean isNetwork, int bytes) { bytesIn.addAndGet(bytes); }
                    @Override public void onTransferEnd(DataSource source, DataSpec dataSpec, boolean isNetwork) { }
                });
        // Start quickly, then build up a deep buffer so a slow moment on the internet doesn't stop the film.
        DefaultLoadControl loadControl = new DefaultLoadControl.Builder()
                .setBufferDurationsMs(30000, 180000, 2500, 5000)
                .setTargetBufferBytes(bufferBytes())
                .setPrioritizeTimeOverSizeThresholds(false)
                .build();
        // The device's decoders first, then FFmpeg software decoders for anything it can't play (Settings can turn them off).
        DefaultRenderersFactory renderers = Decoders.factory(this, spec.optBoolean("softwareDecoders", true));
        player = new ExoPlayer.Builder(this, renderers)
                .setLoadControl(loadControl)
                .setAudioAttributes(new androidx.media3.common.AudioAttributes.Builder()
                        .setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true) // pause for a call, play nicely with other apps
                .setHandleAudioBecomingNoisy(true) // headphones unplugged or Bluetooth lost: pause, don't blast the speaker
                .setWakeMode(C.WAKE_MODE_NETWORK)
                .setSeekBackIncrementMs(SEEK_MS)
                .setSeekForwardIncrementMs(SEEK_MS)
                // ExoPlayer's own habit is to try a failing address 3 more times, each waiting out the full timeout, before it
                // reports anything: minutes of spinning with no word. One try, then our own retry (with a message) takes over.
                .setMediaSourceFactory(new DefaultMediaSourceFactory(this)
                        .setLoadErrorHandlingPolicy(new DefaultLoadErrorHandlingPolicy(1))
                        .setDataSourceFactory(new DefaultDataSource.Factory(this, http)))
                .build();
        player.addListener(new Player.Listener() {
            @Override
            public void onPlaybackStateChanged(int state) {
                // Stalls while watching (not the start, and not after a seek), with how long they lasted.
                long nowMs = System.currentTimeMillis();
                if (state == Player.STATE_BUFFERING && wasReady && !seeking) { stalls++; stallStart = nowMs; }
                else if (state != Player.STATE_BUFFERING && stallStart != 0) { stalledMs += nowMs - stallStart; stallStart = 0; }
                boolean midPlay = wasReady;
                wasReady = state == Player.STATE_READY;
                seeking = false;
                if (state == Player.STATE_BUFFERING && status.getVisibility() != View.VISIBLE) showLoader(midPlay || everReady);
                else if (state != Player.STATE_BUFFERING) loader.hide();
                if (state == Player.STATE_READY) {
                    retries = 0;
                    status.setVisibility(View.GONE);
                    if (!everReady) {
                        everReady = true;
                        controls.hide();
                    }
                    if (playingSince == 0) playingSince = System.currentTimeMillis();
                    if (!reportedStart) {
                        reportedStart = true;
                        sendReport("/Sessions/Playing", null);
                        handler.removeCallbacks(progress);
                        handler.postDelayed(progress, PROGRESS_MS);
                    }
                } else if (state == Player.STATE_ENDED) {
                    ended = true;
                    close(!nextTitle.isEmpty());
                }
            }

            @Override
            public void onPositionDiscontinuity(Player.PositionInfo oldPosition, Player.PositionInfo newPosition, int reason) {
                if (reason == Player.DISCONTINUITY_REASON_SEEK || reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT) seeking = true;
            }

            @Override
            public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
                // Paused or playing by the viewer (not just buffering, which is not a pause).
                if (reportedStart && !closing) sendReport("/Sessions/Playing/Progress", playWhenReady ? "Unpause" : "Pause");
            }

            @Override
            public void onPlayerError(PlaybackException e) {
                onError(e);
            }
        });
        applyLanguagePrefs();
        playerView.setPlayer(player);
        controls.setPlayer(player);
        MediaItem.Builder item = new MediaItem.Builder().setUri(url).setSubtitleConfigurations(subs);
        if (hls) item.setMimeType(MimeTypes.APPLICATION_M3U8);
        player.setMediaItem(item.build(), resumeMs);
        player.prepare();
        player.setPlayWhenReady(true);
        showLoader(false);
        handler.removeCallbacks(markers);
        handler.post(markers);
    }

    /** The viewer's Emby language settings: which audio track to pick, and when subtitles come on. */
    private void applyLanguagePrefs() {
        String audioLang = spec.optString("audioLang"), subLang = spec.optString("subLang"), subMode = spec.optString("subMode");
        TrackSelectionParameters.Builder p = player.getTrackSelectionParameters().buildUpon();
        if (!audioLang.isEmpty()) p.setPreferredAudioLanguage(audioLang);
        if ("None".equals(subMode)) {
            p.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true);
        } else if ("Always".equals(subMode)) {
            if (!subLang.isEmpty()) p.setPreferredTextLanguage(subLang);
            p.setSelectUndeterminedTextLanguage(true);
        }
        // Default / Smart / OnlyForced: subtitles the file marks as default or forced, or one picked in Aurora.
        player.setTrackSelectionParameters(p.build());
    }

    private void releasePlayer() {
        handler.removeCallbacks(progress);
        handler.removeCallbacks(markers);
        handler.removeCallbacks(retry);
        if (player == null) return;
        resumeMs = Math.max(0, player.getCurrentPosition());
        if (playerView != null) playerView.setPlayer(null);
        player.release();
        player = null;
    }

    private final Runnable retry = () -> {
        if (player == null) return;
        player.seekTo(resumeMs);
        player.prepare();
        player.setPlayWhenReady(true);
    };

    private void onError(PlaybackException e) {
        if (player == null || closing) return;
        String why = e.getErrorCodeName();
        // A failure in the last moments is the end of the video, not a fault: Emby's converted stream often
        // lists a little more than it delivers, so the final piece fails to load. Carry on as if it ended.
        long pos = player.getCurrentPosition(), dur = player.getDuration();
        if (everReady && dur != C.TIME_UNSET && dur > 0
                && (pos >= dur - END_SLACK_MS || (credits > 0 && pos >= credits))) {
            ended = true;
            close(!nextTitle.isEmpty());
            return;
        }
        // A file the device can't play as it is: let the page ask Emby to convert it instead.
        if (!"Transcode".equals(playMethod) && (isDecodeError(e) || (!everReady && !isTransientNetworkError(e)))) {
            error = "unplayable:" + why;
            close(false);
            return;
        }
        // Otherwise it's usually the connection: pick up where it stopped.
        retries++;
        resumeMs = Math.max(0, player.getCurrentPosition());
        // Before anything has played, don't keep trying for long: two tries, then the next step (convert it, or tell the viewer).
        if (retries <= (everReady ? MAX_RETRIES : START_RETRIES)) {
            status.setText("Reconnecting…");
            status.setVisibility(View.VISIBLE);
            loader.hide();
            handler.removeCallbacks(retry);
            handler.postDelayed(retry, 1500L * retries);
        } else {
            // A file that never started even after reconnecting: let the page ask Emby to convert it.
            if (!everReady && !"Transcode".equals(playMethod)) { error = "unplayable:" + why; close(false); return; }
            error = "failed:" + why + httpSuffix(e);
            // Nothing played and the page has another way to try: don't ask the viewer, hand back at once.
            if (!everReady && canFallback) { autoFallback = true; close(false); return; }
            status.setText("This video stopped playing (" + why + ").\nPress OK to try again, or Back to leave.");
            status.setVisibility(View.VISIBLE);
        }
    }

    /** " 500" when the server answered with an HTTP error (so the admin can tell a refusal from a dead connection). */
    private static String httpSuffix(PlaybackException e) {
        for (Throwable t = e; t != null; t = t.getCause()) {
            if (t instanceof androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) {
                return " " + ((androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) t).responseCode;
            }
            if (t.getCause() == t) break;
        }
        return "";
    }

    /** A dropped or slow connection, or the server briefly failing (5xx, timeout, too many requests): worth retrying. */
    private static boolean isTransientNetworkError(PlaybackException e) {
        int c = e.errorCode;
        if (c == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED || c == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT) return true;
        for (Throwable t = e; t != null; t = t.getCause()) {
            if (t instanceof androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) {
                int code = ((androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) t).responseCode;
                return code >= 500 || code == 408 || code == 429;
            }
            if (t.getCause() == t) break;
        }
        return false;
    }

    private static boolean isDecodeError(PlaybackException e) {
        int c = e.errorCode;
        return (c >= PlaybackException.ERROR_CODE_DECODER_INIT_FAILED && c <= PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED)
                || (c >= PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED && c <= PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED)
                || c == PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED;
    }

    /** Shows Skip Intro during the intro and Next Episode once the credits start. */
    private final Runnable markers = new Runnable() {
        @Override public void run() {
            if (player == null) return;
            long pos = player.getCurrentPosition(), dur = player.getDuration();
            boolean inIntro = introStart >= 0 && introEnd > introStart && pos >= introStart && pos < introEnd - 1000;
            boolean guessIntro = !inIntro && introStart < 0 && fallbackSkipMs > 0 && !fallbackDone && pos >= fallbackFromMs && pos < fallbackUntilMs;
            String skipLabel = guessIntro ? "Skip " + (fallbackSkipMs / 1000) + " seconds" : "Skip Intro";
            if (!skipLabel.contentEquals(skipIntro.getText())) skipIntro.setText(skipLabel);
            // A real intro takes the remote's focus (OK skips it). The rough guess doesn't, so OK still pauses.
            setVisible(skipIntro, inIntro || guessIntro, !guessIntro);
            long nextAt = credits > 0 ? credits : (dur > 0 ? dur - 30000 : -1);
            setVisible(nextButton, !nextTitle.isEmpty() && nextAt > 0 && pos >= nextAt);
            // Stuck loading in the last seconds (the final piece never arrives): that's the end.
            boolean stuckAtEnd = everReady && dur != C.TIME_UNSET && dur > 0 && pos >= dur - END_SLACK_MS
                    && player.getPlayWhenReady() && player.getPlaybackState() == Player.STATE_BUFFERING;
            // Stuck loading mid-film with no error (a stalled connection, or Emby's converting stalled):
            // reconnect at the same spot rather than spinning for ever.
            boolean buffering = everReady && player.getPlayWhenReady() && player.getPlaybackState() == Player.STATE_BUFFERING && !stuckAtEnd;
            if (!buffering) stallSince = 0;
            else if (stallSince == 0) stallSince = System.currentTimeMillis();
            else if (System.currentTimeMillis() - stallSince > stallMs && retries < MAX_RETRIES) {
                stallSince = 0;
                retries++;
                resumeMs = Math.max(0, player.getCurrentPosition());
                status.setText("Reconnecting…");
                status.setVisibility(View.VISIBLE);
                handler.removeCallbacks(retry);
                handler.post(retry);
            }
            // Never got going at all (the server accepted the request but sends nothing): give up on this way of
            // playing. A file played as it is gets converted by Emby instead; a conversion is tried again.
            // (Not while the "Press OK to try again" screen is up: that failure, with its real error, is already recorded.)
            boolean loading = !everReady && error == null && player.getPlayWhenReady() && player.getPlaybackState() != Player.STATE_READY;
            if (!loading) loadingSince = 0;
            else if (loadingSince == 0) loadingSince = System.currentTimeMillis();
            if (loading) {
                long waitedMs = System.currentTimeMillis() - loadingSince;
                if (waitedMs > 6000) {
                    // Say what is happening instead of a bare spinner (a converted video can take a while to get going).
                    long waited = waitedMs / 1000;
                    boolean converting = "Transcode".equals(playMethod);
                    loader.setMessage((waited > 20 ? "Still waiting for the server…" : converting ? "The server is getting this video ready…" : "Starting…") + "  " + waited + " s"
                            + (retries > 0 ? "  ·  try " + (retries + 1) : ""));
                }
                // A file played as it is gets less time than a conversion (which can take a while to begin): when it hasn't started in
                // 25 seconds it isn't going to, and the page has the server convert it (and remembers that for this device).
                boolean asIs = !"Transcode".equals(playMethod);
                if (waitedMs > (asIs ? (stallMs > 30000 ? stallMs : 25000L) : Math.max(40000L, stallMs))) {
                    loadingSince = 0;
                    if (asIs) { note = startNote(waitedMs); error = "unplayable:StartTimeout"; close(false); return; }
                    if (retries < START_RETRIES) {
                        retries++;
                        resumeMs = Math.max(0, player.getCurrentPosition());
                        status.setText("Reconnecting…");
                        status.setVisibility(View.VISIBLE);
                        handler.removeCallbacks(retry);
                        handler.post(retry);
                    } else { error = "failed:StartTimeout"; autoFallback = canFallback; close(false); return; }
                }
            }
            if (!stuckAtEnd) endStuckSince = 0;
            else if (endStuckSince == 0) endStuckSince = System.currentTimeMillis();
            else if (System.currentTimeMillis() - endStuckSince > 8000) {
                ended = true;
                close(!nextTitle.isEmpty());
                return;
            }
            if (status.getVisibility() == View.VISIBLE) loader.hide(); // a message (Reconnecting, an error) takes the middle of the screen
            handler.postDelayed(this, 1000);
        }
    };

    private void setVisible(TextView button, boolean show) { setVisible(button, show, true); }

    private void setVisible(TextView button, boolean show, boolean takeFocus) {
        boolean shown = button.getVisibility() == View.VISIBLE;
        if (show == shown) return;
        button.setVisibility(show ? View.VISIBLE : View.GONE);
        if (show && takeFocus && !controls.isUp()) button.requestFocus();
    }

    private final Runnable progress = new Runnable() {
        @Override public void run() {
            if (player == null) return;
            sendReport("/Sessions/Playing/Progress", "TimeUpdate");
            handler.postDelayed(this, PROGRESS_MS);
        }
    };

    // ---------- Reporting to Emby ----------

    private long positionMs() {
        return player != null ? Math.max(0, player.getCurrentPosition()) : resumeMs;
    }

    private void sendReport(String path, String event) {
        if (report.optString("base").isEmpty() || reports.isShutdown()) return;
        try {
            JSONObject body = new JSONObject()
                    .put("ItemId", report.optString("itemId"))
                    .put("MediaSourceId", report.optString("mediaSourceId"))
                    .put("PlaySessionId", report.optString("playSessionId"))
                    .put("PositionTicks", positionMs() * 10000L)
                    .put("IsPaused", player == null || !player.getPlayWhenReady())
                    .put("IsMuted", false)
                    .put("VolumeLevel", 100)
                    .put("PlayMethod", playMethod)
                    .put("CanSeek", true);
            if (report.has("audioIndex")) body.put("AudioStreamIndex", report.optInt("audioIndex"));
            if (report.has("subtitleIndex")) body.put("SubtitleStreamIndex", report.optInt("subtitleIndex"));
            if (event != null) body.put("EventName", event);
            post(path, body.toString(), "POST");
        } catch (Exception ignored) {
            // Reporting is best effort.
        }
    }

    private void post(String path, String body, String method) {
        String base = report.optString("base"), auth = report.optString("auth"), key = report.optString("apiKey");
        if (reports.isShutdown()) return;
        reports.execute(() -> {
            HttpURLConnection conn = null;
            for (int attempt = 0; attempt < 2; attempt++) {
                try {
                    String u = base + path + (path.contains("?") ? "&" : "?") + "api_key=" + Uri.encode(key);
                    conn = (HttpURLConnection) new URL(u).openConnection();
                    conn.setRequestMethod(method);
                    conn.setConnectTimeout(10000);
                    conn.setReadTimeout(15000);
                    if (!auth.isEmpty()) conn.setRequestProperty("X-Emby-Authorization", auth);
                    if (body != null) {
                        conn.setDoOutput(true);
                        conn.setRequestProperty("Content-Type", "application/json");
                        try (OutputStream out = conn.getOutputStream()) { out.write(body.getBytes("UTF-8")); }
                    }
                    if (conn.getResponseCode() < 500) return;
                } catch (Exception ignored) {
                    // Try once more below.
                } finally {
                    if (conn != null) conn.disconnect();
                }
                try { Thread.sleep(1500); } catch (InterruptedException e) { return; }
            }
        });
    }

    /** Playback is over (for now): the final position, and let Emby stop converting the video. */
    private void reportStopped() {
        if (reportedStart) {
            reportedStart = false;
            handler.removeCallbacks(progress);
            sendReport("/Sessions/Playing/Stopped", null);
        }
        // Even if it never got as far as playing, tell Emby to stop converting: it would otherwise keep going (and each
        // retry would add another).
        if ("Transcode".equals(playMethod)) {
            post("/Videos/ActiveEncodings?DeviceId=" + Uri.encode(report.optString("deviceId"))
                    + "&PlaySessionId=" + Uri.encode(report.optString("playSessionId")), null, "DELETE");
        }
    }

    // ---------- Views ----------

    private int dp(float v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private TextView button(String label) {
        TextView b = new TextView(this);
        b.setText(label);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setTextColor(Color.WHITE);
        b.setPadding(dp(22), dp(12), dp(22), dp(12));
        b.setFocusable(true);
        b.setClickable(true);
        // White and round-ended like the Basic player's Skip Intro; the remote's highlight adds a ring in the Aurora colour.
        b.setTextColor(Color.parseColor("#04101F"));
        GradientDrawable off = new GradientDrawable();
        off.setColor(Color.WHITE);
        off.setCornerRadius(dp(26));
        GradientDrawable on = new GradientDrawable();
        on.setColor(Color.WHITE);
        on.setStroke(dp(3), ACCENT);
        on.setCornerRadius(dp(26));
        StateListDrawable bg = new StateListDrawable();
        bg.addState(new int[]{android.R.attr.state_focused}, on);
        bg.addState(new int[]{android.R.attr.state_pressed}, on);
        bg.addState(new int[]{}, off);
        b.setBackground(bg);
        b.setVisibility(View.GONE);
        return b;
    }

    private void buildViews() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        playerView = new PlayerView(this);
        // Aurora's own controls (below) in place of the plain Android ones, drawn like the Basic player's.
        playerView.setUseController(false);
        playerView.setShowBuffering(PlayerView.SHOW_BUFFERING_NEVER); // the Aurora loader below replaces the built-in circle
        playerView.setKeepScreenOn(true);
        root.addView(playerView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // A tap on the picture brings the controls up (the player view only takes taps itself while its own controls are on).
        View tapArea = new View(this);
        tapArea.setOnClickListener(v -> controls.toggle());
        root.addView(tapArea, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        dim = new View(this);
        dim.setBackgroundColor(Color.parseColor("#8C000000"));
        dim.setVisibility(View.GONE);
        root.addView(dim, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        loader = new AuroraLoader(this);
        root.addView(loader, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));

        // Back and the title, Play / Pause with 10 seconds either side, the bar, Captions, Audio, Quality and Speed.
        String sub = spec.optString("subtitle");
        String heading = spec.optString("title") + (sub.isEmpty() ? "" : " " + sub);
        controls = new AuroraControls(this, new AuroraControls.Host() {
            @Override public void back() { close(false); }
            @Override public void quality(long bitrate) { qualityPick = bitrate; close(false); }
        }, heading, spec.optJSONArray("qualities"), spec.optLong("quality"));
        root.addView(controls, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // While the Aurora logo shows (Starting..., Buffering...) the controls keep out of its way.
        loader.setWatcher(showing -> {
            controls.setLoading(showing);
            dim.setVisibility(showing && everReady ? View.VISIBLE : View.GONE);
        });

        // Skip Intro / Next Episode, bottom right above the controls.
        LinearLayout actions = new LinearLayout(this);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        skipIntro = button("Skip Intro");
        skipIntro.setOnClickListener(v -> {
            if (player != null && introEnd > 0 && introStart >= 0) player.seekTo(introEnd);
            else if (player != null && fallbackSkipMs > 0) {
                fallbackDone = true;
                long to = player.getCurrentPosition() + fallbackSkipMs, dur = player.getDuration();
                player.seekTo(dur != C.TIME_UNSET && dur > 0 ? Math.min(to, Math.max(0, dur - 5000)) : to);
            }
            skipIntro.setVisibility(View.GONE);
        });
        nextButton = button("Next Episode ▶");
        nextButton.setOnClickListener(v -> close(true));
        actions.addView(skipIntro);
        LinearLayout.LayoutParams gap = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        gap.setMargins(dp(12), 0, 0, 0);
        actions.addView(nextButton, gap);
        FrameLayout.LayoutParams actionsLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM | Gravity.END);
        actionsLp.setMargins(0, 0, dp(PlayerUi.isTv(this) ? 24 : 28), dp(PlayerUi.isTv(this) ? 118 : 150));
        root.addView(actions, actionsLp);

        status = new TextView(this);
        status.setTextColor(Color.WHITE);
        status.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        status.setTypeface(Typeface.DEFAULT_BOLD);
        status.setGravity(Gravity.CENTER);
        status.setPadding(dp(20), dp(12), dp(20), dp(12));
        GradientDrawable pill = new GradientDrawable();
        pill.setColor(Color.parseColor("#CC000000"));
        pill.setCornerRadius(dp(10));
        status.setBackground(pill);
        status.setVisibility(View.GONE);
        status.setOnClickListener(v -> retryNow());
        root.addView(status, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));

        setContentView(root);
    }

    /** The Aurora loading screen: "Starting..." for a video that is loading, "Buffering..." when a running one stalls. */
    private void showLoader(boolean midPlay) {
        if (loader == null) return;
        loader.show(midPlay ? "Buffering\u2026" : "Starting\u2026", "Transcode".equals(playMethod)
                ? "Your server is converting this video for your device. That can take a moment."
                : midPlay ? "Slow internet or a busy server. In Settings \u2192 Playback, Streaming quality \u2192 Auto lets Aurora lower the quality for you."
                : "Getting the video from your server. If it doesn't start, Aurora has the server convert it for this device.");
    }

    /** Why a video played as it is never started, in a few words: how much arrived, and the picture and sound it found. */
    private String startNote(long waitedMs) {
        StringBuilder s = new StringBuilder();
        long b = bytesIn.get();
        s.append(b < 1000000 ? (b / 1000) + " KB" : String.format(java.util.Locale.US, "%.1f MB", b / 1e6)).append(" arrived in ").append(waitedMs / 1000).append(" s");
        StringBuilder t = new StringBuilder();
        try {
            for (Tracks.Group g : player.getCurrentTracks().getGroups()) {
                String kind = g.getType() == C.TRACK_TYPE_VIDEO ? "picture" : g.getType() == C.TRACK_TYPE_AUDIO ? "sound" : null;
                if (kind == null) continue;
                for (int i = 0; i < g.length; i++) {
                    if (!g.isTrackSelected(i)) continue;
                    Format f = g.getTrackFormat(i);
                    t.append(t.length() > 0 ? ", " : "").append(kind).append(' ')
                            .append(f.sampleMimeType == null ? "?" : f.sampleMimeType.replaceFirst("^(video|audio)/", ""));
                    if (f.width > 0) t.append(' ').append(f.width).append('x').append(f.height);
                    if (f.channelCount > 0) t.append(' ').append(f.channelCount).append(" ch");
                    if (!g.isTrackSupported(i)) t.append(" (not supported here)");
                }
            }
        } catch (Exception ignored) { }
        s.append(t.length() > 0 ? "; " + t : b > 0 ? "; the player never found the picture and sound in it" : "; the server sent nothing");
        return s.toString();
    }

    private void retryNow() {
        if (player == null) return;
        retries = 0;
        error = null;
        status.setText("Trying again…");
        handler.removeCallbacks(retry);
        retry.run();
    }

    // ---------- Remote ----------

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (player == null) return super.dispatchKeyEvent(event);
        int code = event.getKeyCode();
        boolean down = event.getAction() == KeyEvent.ACTION_DOWN;
        if (down) touched = true;
        // Captions, Audio, Quality or Speed open: the remote moves through the choices (Back closes it, in onBackPressed).
        if (this.controls.sheetOpen()) return super.dispatchKeyEvent(event);
        boolean controls = this.controls.isUp();
        if (down && controls) this.controls.poke();
        boolean onButton = skipIntro.hasFocus() || nextButton.hasFocus();
        switch (code) {
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
            case KeyEvent.KEYCODE_MEDIA_PLAY:
            case KeyEvent.KEYCODE_MEDIA_PAUSE:
            case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
            case KeyEvent.KEYCODE_MEDIA_REWIND:
                if (down && event.getRepeatCount() == 0) {
                    if (code == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD) player.seekForward();
                    else if (code == KeyEvent.KEYCODE_MEDIA_REWIND) player.seekBack();
                    else if (code == KeyEvent.KEYCODE_MEDIA_PLAY) player.play();
                    else if (code == KeyEvent.KEYCODE_MEDIA_PAUSE) player.pause();
                    else if (player.isPlaying()) player.pause(); else player.play();
                    this.controls.show();
                }
                return true;
            case KeyEvent.KEYCODE_DPAD_UP:
            case KeyEvent.KEYCODE_DPAD_DOWN:
                if (!controls && !onButton) {
                    // Controls hidden: Up or Down brings them up (on Play / Pause).
                    if (down && event.getRepeatCount() == 0) this.controls.show();
                    return true;
                }
                break;
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_NUMPAD_ENTER:
                if (status.getVisibility() == View.VISIBLE && error != null) {
                    if (down) retryNow();
                    return true;
                }
                if (!controls && !onButton) {
                    // Controls hidden: OK pauses / plays and shows them.
                    if (down && event.getRepeatCount() == 0) {
                        if (player.isPlaying()) player.pause(); else player.play();
                        this.controls.show();
                    }
                    return true;
                }
                break;
            case KeyEvent.KEYCODE_DPAD_LEFT:
            case KeyEvent.KEYCODE_DPAD_RIGHT:
                if (!controls && !onButton) {
                    // Controls hidden: Left / Right jump back / ahead (held: keeps going).
                    if (down) {
                        if (code == KeyEvent.KEYCODE_DPAD_LEFT) player.seekBack(); else player.seekForward();
                        this.controls.show();
                    }
                    return true;
                }
                break;
            default:
                break;
        }
        return super.dispatchKeyEvent(event);
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent event) {
        touched = true;
        return super.dispatchTouchEvent(event);
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (controls != null && controls.closeSheet()) return;
        if (controls != null && controls.isUp() && player != null && player.isPlaying()) {
            controls.hide();
            return;
        }
        close(false);
    }

    private void close(boolean next) {
        if (closing) return;
        closing = true;
        long pos = positionMs();
        long dur = player != null ? player.getDuration() : C.TIME_UNSET;
        reportStopped();
        releasePlayer();
        reports.shutdown(); // queued reports still go out
        try {
            JSONObject result = new JSONObject()
                    .put("positionMs", pos)
                    .put("durationMs", dur == C.TIME_UNSET ? 0 : dur)
                    .put("ended", ended)
                    .put("next", next)
                    .put("ready", everReady)
                    .put("touched", touched)
                    .put("stalls", stalls)
                    .put("stalledMs", stalledMs + (stallStart != 0 ? System.currentTimeMillis() - stallStart : 0))
                    .put("watchedMs", playingSince == 0 ? 0 : System.currentTimeMillis() - playingSince);
            if (error != null) result.put("error", error);
            if (autoFallback) result.put("autoFallback", true);
            if (note != null) result.put("note", note);
            if (qualityPick > 0) result.put("quality", qualityPick);
            setResult(RESULT_OK, new Intent().putExtra(RESULT_JSON, result.toString()));
        } catch (Exception ignored) {
            setResult(RESULT_OK);
        }
        finish();
    }

    // ---------- Lifecycle ----------

    @Override
    protected void onStart() {
        super.onStart();
        // Away for over a minute with the app lock on: close, and the app asks for the PIN.
        if (stopped && !closing && MainActivity.lockDue()) { close(false); return; }
        if (stopped && !closing && playerView != null) {
            // Back in the app: carry on from where it was.
            stopped = false;
            buildPlayer();
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        MainActivity.noteLeft();
        if (closing) return;
        // Home button, screen off: save the position with Emby and let go of the stream.
        if (player != null) resumeMs = Math.max(0, player.getCurrentPosition());
        reportStopped();
        releasePlayer();
        stopped = true;
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemBars();
    }

    @Override
    protected void onDestroy() {
        MainActivity.playersAlive--;
        handler.removeCallbacksAndMessages(null);
        if (!closing) reportStopped();
        releasePlayer();
        reports.shutdown();
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    private void hideSystemBars() {
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
    }
}
