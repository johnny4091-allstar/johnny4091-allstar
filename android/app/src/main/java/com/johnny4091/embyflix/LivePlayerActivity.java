package com.johnny4091.embyflix;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.ActivityManager;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.util.LruCache;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.BaseAdapter;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;
import androidx.media3.extractor.DefaultExtractorsFactory;
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory;
import androidx.media3.ui.PlayerView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/**
 * Full-screen live TV player for M3U / Xtream channels. ExoPlayer plays the provider's streams directly
 * (MPEG-TS or HLS), which is far steadier than the WebView's video element.
 *
 * Remote: Up / Channel+ next channel, Down / Channel- previous, OK or Left opens the channel list,
 * Right or Info shows what's on, number keys tune by channel number, Back closes.
 */
@OptIn(markerClass = UnstableApi.class)
public class LivePlayerActivity extends Activity {
    /** The channel list (JSON array of {name, url, logo, num, now}); big lists don't fit in an Intent. */
    static String pendingChannels;
    static final String EXTRA_INDEX = "index";
    static final String EXTRA_GROUP = "group";         // category name, shown above the channel list
    static final String EXTRA_USER_AGENT = "userAgent";
    static final String EXTRA_REPORT = "report";       // Emby details for telling the admin what's playing
    static final String RESULT_INDEX = "index";
    static final String RESULT_STALLS = "stalls", RESULT_MINUTES = "minutes", RESULT_BUFFER = "buffer";
    /** How fast channels started while open: how many starts, the average and slowest (ms), how many took over 8 s, and the stream speed (kbit/s). */
    static final String RESULT_STARTS = "starts", RESULT_START_AVG = "startAvg", RESULT_START_MAX = "startMax", RESULT_START_SLOW = "startSlow", RESULT_START_KBPS = "startKbps", RESULT_DIAG = "diag";
    /** Channels that stopped working while open (for Admin → Playback problems): how many, the last one, and why. */
    static final String RESULT_FAVS = "favs"; // JSON [{index, fav}] for channels the viewer starred or un-starred
    static final String RESULT_VISITED = "visited"; // JSON [index, ...]: channels the viewer settled on for a few seconds, oldest first
    static final String RESULT_GROUPS = "groups"; // the viewer picked Groups in the channel list: the guide opens on its groups
    static final String RESULT_FAILED = "failed", RESULT_FAILED_NAME = "failedName", RESULT_FAILED_CODE = "failedCode";
    static final String RESULT_DEVICE_FAILED = "deviceFailed"; // a channel this device could not decode: never counted against the channel


    private static final int ACCENT = Color.parseColor("#2AD4D0");
    private static final int PANEL = Color.parseColor("#E6070C1C");
    // Every reconnect is a new connection at the TV provider, so they are few and spaced out: three quick ones (2, 5 and 10 seconds),
    // then four slow ones, then the viewer is asked. Before, a dead channel was tried 26 times in five minutes.
    private static final int MAX_RETRIES = 3;
    /** Tries after the provider said "too many connections" (429/458) since the channel was tuned: one, 30 seconds later. */
    private int busyRetries = 0;
    private static final long[] RETRY_WAIT_MS = { 2000L, 5000L, 10000L };
    /** The breaker: a channel that keeps dropping gets at most this many automatic reconnects in ten minutes, however it fails. */
    private static final int REOPEN_LIMIT = 6;
    private static final long REOPEN_WINDOW_MS = 10 * 60000L;
    private final java.util.ArrayDeque<Long> reopens = new java.util.ArrayDeque<>();
    /** May the player open this channel again by itself? Counts the reconnect when it may. */
    private boolean mayReopen() {
        long now = System.currentTimeMillis();
        while (!reopens.isEmpty() && now - reopens.peekFirst() > REOPEN_WINDOW_MS) reopens.removeFirst();
        if (reopens.size() >= REOPEN_LIMIT) return false;
        reopens.addLast(now);
        return true;
    }
    /** Too many reconnects: stop and leave it to the viewer. */
    private void stopReopening() {
        handler.removeCallbacks(retryRunnable);
        failed = true;
        if (player != null) { try { player.setPlayWhenReady(false); player.stop(); } catch (Throwable ignored) { /* already stopped */ } }
        if (loader != null) loader.hide();
        status.setText(kids ? KIDS_STUCK : (playedSinceTune ? "This channel keeps dropping, so Aurora has stopped reconnecting." : "This channel isn't working right now.") + providerNote + statusNote + "\nPress OK to try again, or pick another channel.");
        status.setVisibility(View.VISIBLE);
    }

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService logoLoader = Executors.newFixedThreadPool(3);
    private final LruCache<String, Bitmap> logoCache = new LruCache<String, Bitmap>(6 * 1024 * 1024) {
        @Override
        protected int sizeOf(String key, Bitmap value) { return value.getByteCount(); }
    };

    private final List<Channel> channels = new ArrayList<>();
    private int index;
    private final java.util.LinkedHashSet<Integer> visited = new java.util.LinkedHashSet<>(); // for "Recently watched"
    private int retries;
    /** Gave up the quick retries; still trying now and then until the viewer picks something else. */
    private boolean failed;
    /** Kids TV (Kids mode): OK and Back go back to the big channel tiles, and a channel that stops says so in a child's words. */
    private boolean kids;
    private static final String KIDS_STUCK = "The picture stopped\nPress OK to fix it, or Back for other channels.";
    private int failedChannels, failedCode;
    private boolean backupShown; // the "backup stream" note has been shown for this channel
    private boolean failureCounted; // this channel's failure is already counted (OK to retry doesn't count it again)
    private String failedName = "";
    /** The last failure was this device's own decoder (picture or sound), not the provider's stream. */
    private boolean lastDeviceFault;
    private String deviceFailedName = "";
    private static boolean deviceFault(PlaybackException e) {
        if (e == null) return false;
        if (e.errorCode >= 4000 && e.errorCode < 6000) return true; // decoding and audio output errors
        return e instanceof androidx.media3.exoplayer.ExoPlaybackException
                && ((androidx.media3.exoplayer.ExoPlaybackException) e).type == androidx.media3.exoplayer.ExoPlaybackException.TYPE_RENDERER;
    }
    // A slow connection is left to buffer: the stream is only opened again when nothing at all has arrived for a while.
    private long seenNetBytes = -1, bytesChangedAt = 0;
    /** The channel has played since it was chosen (so a later failure is "keeps dropping", not "isn't working"). */
    private boolean playedSinceTune;
    private long bufferingSince;
    private boolean stopped;
    private String group = "";
    private String userAgent;
    private LiveReporter reporter;
    private String bufferLevel = "medium";
    private boolean softwareDecoders = true;
    private boolean wasReady;
    private int stalls;
    // Time from choosing a channel to the first picture, kept so the viewer is told when starts are slow and why.
    private long tunedAt, startSumMs, startMaxMs, lastBps;
    private boolean awaitingStart, slowStartToldOnce;
    private int starts, slowStarts;
    private final long openedAt = System.currentTimeMillis();

    private ExoPlayer player;
    private DefaultTrackSelector videoSelector;
    /** FFmpeg's video decoder is switched off unless the stick can't decode a channel's video itself (see Decoders). */
    private boolean softwareVideoOff, softwareVideoUsed;
    private PlayerView playerView;
    private AuroraLoader loader;
    private LinearLayout banner;
    private ImageView bannerLogo;
    private TextView bannerTitle, bannerNow, bannerGroup, status, numberEntry;
    private LinearLayout listPanel;
    private ListView listView;
    private ChannelAdapter adapter;
    private final StringBuilder typedNumber = new StringBuilder();
    /** The channel watched before this one (the Last / 0 key goes back to it); -1 until the viewer has changed channel. */
    private int lastIndex = -1;
    private boolean tuned;
    /** Aurora Guard, for "has anyone else reported this channel?" when a channel stops working. */
    private String guardUrl = "", guardToken = "", guardUser = "", guardDevice = "";
    /** A line added under the "isn't working" message once the guard has answered. */
    private String statusNote = "";

    static final class Channel {
        String name, url, logo, num, now, next = "";
        /** When the programme on now starts and ends (epoch ms), for the progress bar; 0 if unknown. */
        long nowStart, nowEnd;
        /** In the viewer's Favorites; favInitial is how it was when the player opened (only changes are handed back). */
        boolean fav, favInitial;
        /** The same channel in the other format (MPEG-TS / HLS), tried when the first keeps failing. */
        boolean triedOther;
        /** Backup addresses for this channel (another provider's copy of it), tried in order when the main one keeps failing. */
        final java.util.List<String> alts = new java.util.ArrayList<>();
        /** The main address, and how many backups have been used since the channel was tuned. */
        String baseUrl = "";
        int altUsed;
        /** Set when the playlist says the channel is protected (Widevine, ClearKey, PlayReady); null otherwise. */
        LiveDrm.Spec drm;
        /** Headers the channel's stream wants (referrer, user agent, cookie); empty if none. */
        java.util.Map<String, String> headers = new java.util.HashMap<>();
    }

    /** One channel from the page's JSON. */
    static Channel parseChannel(JSONObject o) {
        Channel c = new Channel();
        c.name = o.optString("name", "Channel");
        c.url = o.optString("url", "");
        c.baseUrl = c.url;
        JSONArray altArr = o.optJSONArray("alts");
        if (altArr != null) for (int ai = 0; ai < altArr.length() && ai < 3; ai++) { String au = altArr.optString(ai, ""); if (!au.isEmpty()) c.alts.add(au); }
        c.logo = o.optString("logo", "");
        c.num = o.optString("num", "");
        c.now = o.optString("now", "");
        c.next = o.optString("next", "");
        c.nowStart = o.optLong("nowStart", 0);
        c.nowEnd = o.optLong("nowEnd", 0);
        c.fav = c.favInitial = o.optBoolean("fav", false);
        c.drm = LiveDrm.parse(o.optJSONObject("drm"), o.optString("manifest", ""));
        c.headers = LiveDrm.headers(o.optJSONObject("headers"));
        return c;
    }

    /** The player that is open, so the page's answers (see MainActivity.multiData) can reach the split screen. */
    private static LivePlayerActivity live;

    static void multiData(final String kind, final String id, final String json) {
        final LivePlayerActivity a = live;
        if (a != null) a.runOnUiThread(() -> { if (a.multi != null) a.multi.onData(kind, id, json); });
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        live = this;
        MainActivity.playersAlive++;
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        hideSystemBars();

        Intent intent = getIntent();
        try {
            JSONArray arr = new JSONArray(pendingChannels == null ? "[]" : pendingChannels);
            for (int i = 0; i < arr.length(); i++) {
                channels.add(parseChannel(arr.getJSONObject(i)));
            }
        } catch (Exception e) {
            finish();
            return;
        }
        if (channels.isEmpty()) { finish(); return; }
        index = Math.max(0, Math.min(intent.getIntExtra(EXTRA_INDEX, 0), channels.size() - 1));
        group = intent.getStringExtra(EXTRA_GROUP) == null ? "" : intent.getStringExtra(EXTRA_GROUP);
        userAgent = intent.getStringExtra(EXTRA_USER_AGENT);
        if (TextUtils.isEmpty(userAgent)) userAgent = "Aurora/" + versionName() + " (Android)";

        reporter = LiveReporter.from(intent.getStringExtra(EXTRA_REPORT));
        try {
            JSONObject extra = new JSONObject(intent.getStringExtra(EXTRA_REPORT));
            String level = extra.optString("buffer", "medium");
            softwareDecoders = !extra.optString("ffmpeg", "on").equals("off");
            statsOn = extra.optString("streamInfo", "off").equals("on");
            if (level.equals("small") || level.equals("large")) bufferLevel = level;
            guardUrl = extra.optString("guardUrl", "");
            guardToken = extra.optString("apiKey", "");
            currentGuardToken = guardToken;
            guardUser = extra.optString("userId", "");
            guardDevice = extra.optString("device", "");
            kids = extra.optBoolean("kids");
            readNotices(extra.optJSONArray("notices"));
            int stallSeconds = extra.optInt("stallSeconds", 25);
            if (stallSeconds >= 8 && stallSeconds <= 120) stallMs = stallSeconds * 1000L;
            int askHours = extra.optInt("askHours", 7), askWait = extra.optInt("askWait", 60);
            if (askHours >= 1 && askHours <= 24) askAfterMs = askHours * 3600000L;
            if (askWait >= 10 && askWait <= 600) askWaitMs = askWait * 1000L;
        } catch (Exception ignored) {
            // Medium.
        }
        try { captionsOn = getSharedPreferences("aurora", MODE_PRIVATE).getBoolean("liveCc", false); } catch (Exception ignored) { }
        buildViews();
        buildPlayer();
        handler.postDelayed(askCheck, 60000);
        tune(index);
        applyStats();
        if (!guardUrl.isEmpty()) handler.postDelayed(noteTick, 60000);
    }


    // ---------- Stream info panel ----------
    // Settings > Playback > Stream information (or a long press of OK, or a long press on the picture on a phone) shows what the
    // player is receiving and decoding: the video and sound format, the decoder, how fast the stream arrives, how much is buffered
    // and how many frames are dropped. It never shows the stream address's user name or password, only the server's name.
    private TextView statsView;
    private boolean statsOn;
    private String vDecoder = "", aDecoder = "";
    private long droppedFrames;
    private final java.util.concurrent.atomic.AtomicLong netBytes = new java.util.concurrent.atomic.AtomicLong();
    private final java.util.ArrayDeque<long[]> rateSamples = new java.util.ArrayDeque<>();

    private final Runnable statsTick = new Runnable() {
        @Override public void run() {
            if (player == null || !statsOn) return;
            updateStats();
            handler.postDelayed(this, 1000);
        }
    };

    private void toggleStats() {
        statsOn = !statsOn;
        applyStats();
    }

    private void applyStats() {
        if (statsView == null) return;
        statsView.setVisibility(statsOn ? View.VISIBLE : View.GONE);
        handler.removeCallbacks(statsTick);
        if (statsOn) {
            rateSamples.clear();
            updateStats();
            handler.postDelayed(statsTick, 1000);
        }
    }

    private static String niceCodec(String mime, boolean video) {
        if (mime == null) return "?";
        switch (mime) {
            case "video/avc": return "H.264";
            case "video/hevc": return "H.265 (HEVC)";
            case "video/mpeg2": return "MPEG-2";
            case "video/av01": return "AV1";
            case "video/x-vnd.on2.vp9": return "VP9";
            case "video/mp4v-es": return "MPEG-4";
            case "audio/ac3": return "AC-3";
            case "audio/eac3": return "E-AC-3";
            case "audio/eac3-joc": return "E-AC-3 (Atmos)";
            case "audio/mp4a-latm": return "AAC";
            case "audio/mpeg": return "MP3";
            case "audio/mpeg-L2": return "MP2";
            case "audio/vnd.dts": case "audio/vnd.dts.hd": return "DTS";
            case "audio/true-hd": return "TrueHD";
            default: return mime.substring(mime.indexOf('/') + 1);
        }
    }

    private static String kind(String decoderName) {
        if (decoderName == null || decoderName.isEmpty()) return "";
        String n = decoderName.toLowerCase(java.util.Locale.US);
        boolean soft = n.contains("ffmpeg") || n.contains("avcodec") || n.contains("ffdec") || n.startsWith("omx.google") || n.startsWith("c2.android") || n.startsWith("c2.google");
        return (soft ? "software" : "hardware") + ": " + decoderName;
    }

    private void updateStats() {
        if (statsView == null || player == null || channels.isEmpty()) return;
        try {
            long now = android.os.SystemClock.elapsedRealtime(), bytes = netBytes.get();
            rateSamples.addLast(new long[]{now, bytes});
            while (rateSamples.size() > 6) rateSamples.pollFirst();
            double rate = 0;
            if (rateSamples.size() >= 2) {
                long[] first = rateSamples.peekFirst(), last = rateSamples.peekLast();
                if (last[0] > first[0]) rate = (last[1] - first[1]) * 8000.0 / (last[0] - first[0]);
            }
            Channel c = channels.get(index);
            String host = "";
            try { android.net.Uri u = android.net.Uri.parse(c.url); host = u.getHost() == null ? "" : u.getHost() + (u.getPort() > 0 ? ":" + u.getPort() : ""); } catch (Exception ignored) { /* no host */ }
            androidx.media3.common.Format v = player.getVideoFormat(), a = player.getAudioFormat();
            int st = player.getPlaybackState();
            String state = st == Player.STATE_READY ? (player.getPlayWhenReady() ? "playing" : "paused") : st == Player.STATE_BUFFERING ? "BUFFERING" : st == Player.STATE_ENDED ? "ended" : "idle";
            double ahead = player.getTotalBufferedDuration() / 1000.0;
            StringBuilder s = new StringBuilder();
            java.util.Locale L = java.util.Locale.US;
            s.append("STREAM INFO   (long-press OK to hide)\n");
            s.append("Channel:  ").append(c.name).append(host.isEmpty() ? "" : "  @ " + host).append('\n');
            s.append(String.format(L, "State:    %s    buffered ahead %.1f s\n", state, ahead));
            if (v != null) {
                s.append("Video:    ").append(niceCodec(v.sampleMimeType, true));
                if (v.width > 0) s.append("  ").append(v.width).append('x').append(v.height);
                if (v.frameRate > 0) s.append(String.format(L, "  %.0f fps", v.frameRate));
                long vb = v.bitrate > 0 ? v.bitrate : v.averageBitrate;
                if (vb > 0) s.append(String.format(L, "  %.1f Mbit/s", vb / 1e6));
                s.append('\n');
                if (!vDecoder.isEmpty()) s.append("Decoder:  ").append(kind(vDecoder)).append('\n');
            } else {
                s.append("Video:    (none yet)\n");
            }
            if (a != null) {
                s.append("Audio:    ").append(niceCodec(a.sampleMimeType, false));
                if (a.channelCount > 0) s.append("  ").append(a.channelCount).append(" ch");
                if (a.sampleRate > 0) s.append("  ").append(a.sampleRate / 1000).append(" kHz");
                if (!aDecoder.isEmpty()) s.append("   ").append(kind(aDecoder));
                s.append('\n');
            }
            s.append(String.format(L, "Network:  receiving %.1f Mbit/s", rate / 1e6));
            long need = v != null ? (v.bitrate > 0 ? v.bitrate : v.averageBitrate) : 0;
            if (need > 0 && rate > 0) s.append(rate < need * 0.9 ? "   TOO SLOW for this stream" : "   fast enough");
            s.append('\n');
            long mins = (now - tunedAt) / 60000;
            s.append(String.format(L, "Dropped frames: %d    Stalls: %d    On this channel: %d min\n", droppedFrames, stalls, mins));
            s.append("Settings: buffer ").append(bufferLevel).append(", software decoders ").append(softwareDecoders ? "on" : "off")
                    .append(softwareDecoders ? (softwareVideoUsed ? " (software video in use: this channel's video can't be decoded by the device)" : " (video stays on the device's decoder)") : "").append('\n');
            String screen = "";
            try {
                android.view.Display.Mode m = getWindowManager().getDefaultDisplay().getMode();
                screen = m.getPhysicalWidth() + "x" + m.getPhysicalHeight() + " @ " + Math.round(m.getRefreshRate()) + " Hz";
            } catch (Throwable ignored) { /* unknown */ }
            s.append("Device:   ").append(android.os.Build.MODEL).append(", Android ").append(android.os.Build.VERSION.RELEASE).append(screen.isEmpty() ? "" : ", " + screen);
            String text = s.toString();
            statsView.setText(text);
            android.util.Log.i("AuroraLive", "StreamInfo " + text.replace('\n', '|'));
        } catch (Throwable t) {
            statsView.setText("STREAM INFO\nCould not read the player: " + t);
        }
    }

    // ---------- Player ----------

    /**
     * How much video to hold in memory. ExoPlayer's default allows about 130 MB, which together with the app's
     * own screens is more than many TV boxes give an app, so Android closed Aurora. A quarter of what this
     * device allows the app (16-64 MB) is still tens of seconds of HD.
     */
    private int bufferBytes() {
        ActivityManager am = (ActivityManager) getSystemService(ACTIVITY_SERVICE);
        int heapMb = am == null ? 128 : Math.max(am.getMemoryClass(), am.getLargeMemoryClass());
        int mb = Math.max(16, Math.min(64, heapMb / 4));
        if (am != null && am.isLowRamDevice()) mb = 16;
        return mb * 1024 * 1024;
    }

    /** The address a backup stream is asked for with: a backup is usually another service (a network's own server, another provider) that
     *  can refuse the main provider's special name, so it is asked for like an ordinary player. */
    private static final String BACKUP_USER_AGENT = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";
    private DefaultHttpDataSource.Factory httpFactory;

    private void buildPlayer() {
        boolean anyBackups = false;
        for (Channel ch : channels) if (!ch.alts.isEmpty()) { anyBackups = true; break; }
        // With backups on offer a dead address should not hold things up for long.
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setUserAgent(userAgent)
                .setAllowCrossProtocolRedirects(true)
                .setConnectTimeoutMs(anyBackups ? 8000 : 15000)
                .setReadTimeoutMs(anyBackups ? 12000 : 20000);
        httpFactory = http;
        // Counts what really arrives from the provider (the stream info panel shows it as Mbit/s).
        http.setTransferListener(new androidx.media3.datasource.TransferListener() {
            @Override public void onTransferInitializing(androidx.media3.datasource.DataSource source, androidx.media3.datasource.DataSpec dataSpec, boolean isNetwork) { }
            @Override public void onTransferStart(androidx.media3.datasource.DataSource source, androidx.media3.datasource.DataSpec dataSpec, boolean isNetwork) { }
            @Override public void onBytesTransferred(androidx.media3.datasource.DataSource source, androidx.media3.datasource.DataSpec dataSpec, boolean isNetwork, int bytesTransferred) { if (isNetwork) netBytes.addAndGet(bytesTransferred); }
            @Override public void onTransferEnd(androidx.media3.datasource.DataSource source, androidx.media3.datasource.DataSpec dataSpec, boolean isNetwork) { }
        });
        // Live video arrives in real time, so the cushion built up before playback starts (and again after a
        // stall) is all there is to ride out a slow moment. 2 seconds was too little; the viewer picks the size
        // in Settings → Playback → Live TV buffer (Medium by default), trading channel-change speed for smoothness.
        int startMs, afterStallMs;
        switch (bufferLevel) {
            case "small": startMs = 2500; afterStallMs = 5000; break;
            case "large": startMs = 10000; afterStallMs = 20000; break;
            default: startMs = 5000; afterStallMs = 10000; break;
        }
        DefaultLoadControl loadControl = new DefaultLoadControl.Builder()
                .setBufferDurationsMs(Math.max(20000, afterStallMs + 10000), 60000, startMs, afterStallMs)
                .setTargetBufferBytes(bufferBytes())
                .setPrioritizeTimeOverSizeThresholds(false)
                .build();
        // If a TV box's preferred video decoder can't handle a channel, try its others rather than failing.
        DefaultRenderersFactory renderers = Decoders.factory(this, softwareDecoders);
        videoSelector = new DefaultTrackSelector(this);
        player = new ExoPlayer.Builder(this, renderers)
                .setTrackSelector(videoSelector)
                .setLoadControl(loadControl)
                .setAudioAttributes(new androidx.media3.common.AudioAttributes.Builder()
                        .setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true) // pause for a call, play nicely with other apps
                .setHandleAudioBecomingNoisy(true) // headphones unplugged or Bluetooth lost: pause, don't blast the speaker
                // Keep Wi-Fi awake while watching; some boxes otherwise let it doze and the stream drops.
                .setWakeMode(C.WAKE_MODE_NETWORK)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(new DefaultDataSource.Factory(this, http),
                        // IPTV MPEG-TS often has keyframes the default reader doesn't treat as start points, which
                        // slows the start of a channel and can stutter.
                        new DefaultExtractorsFactory().setTsExtractorFlags(DefaultTsPayloadReaderFactory.FLAG_ALLOW_NON_IDR_KEYFRAMES
                                | DefaultTsPayloadReaderFactory.FLAG_DETECT_ACCESS_UNITS)).setDrmSessionManagerProvider(LiveDrm.provider(http)))
                .build();
        softwareVideoOff = softwareDecoders && Decoders.keepVideoOnHardware(player, videoSelector);
        applyCaptions();
        player.addAnalyticsListener(new androidx.media3.exoplayer.analytics.AnalyticsListener() {
            @Override
            public void onBandwidthEstimate(androidx.media3.exoplayer.analytics.AnalyticsListener.EventTime eventTime, int totalLoadTimeMs, long totalBytesLoaded, long bitrateEstimate) {
                lastBps = bitrateEstimate;
            }

            @Override
            public void onVideoDecoderInitialized(androidx.media3.exoplayer.analytics.AnalyticsListener.EventTime eventTime, String decoderName, long initializedTimestampMs, long initializationDurationMs) {
                vDecoder = decoderName;
            }

            @Override
            public void onAudioDecoderInitialized(androidx.media3.exoplayer.analytics.AnalyticsListener.EventTime eventTime, String decoderName, long initializedTimestampMs, long initializationDurationMs) {
                aDecoder = decoderName;
            }

            @Override
            public void onDroppedVideoFrames(androidx.media3.exoplayer.analytics.AnalyticsListener.EventTime eventTime, int droppedFrames, long elapsedMs) {
                LivePlayerActivity.this.droppedFrames += droppedFrames;
            }
        });
        player.addListener(new Player.Listener() {
            @Override
            public void onTracksChanged(androidx.media3.common.Tracks tracks) {
                // The stick's own decoders can't play this channel's video at all: only now is the (slow) software video decoder allowed.
                if (softwareVideoOff && tracks.containsType(C.TRACK_TYPE_VIDEO) && !tracks.isTypeSupported(C.TRACK_TYPE_VIDEO, true)) {
                    softwareVideoOff = false;
                    softwareVideoUsed = true;
                    Decoders.allowSoftwareVideo(player, videoSelector);
                }
            }

            @Override
            public void onPlaybackStateChanged(int state) {
                // Count stalls while watching (not the start of a channel), for the app log.
                boolean midPlay = wasReady;
                if (state == Player.STATE_BUFFERING && wasReady) {
                    stalls++;
                    // Stopping to buffer every few seconds with a fast connection is usually the video decoder starving, not the network.
                    long nowMs = System.currentTimeMillis();
                    stallTimes.addLast(nowMs);
                    while (!stallTimes.isEmpty() && nowMs - stallTimes.peekFirst() > 20000) stallTimes.removeFirst();
                    if (stallTimes.size() >= 6) { stallTimes.clear(); escalateVideo("buffering again and again"); }
                }
                wasReady = state == Player.STATE_READY;
                if (state == Player.STATE_BUFFERING && status.getVisibility() != View.VISIBLE) showLoader(midPlay);
                else if (state != Player.STATE_BUFFERING) loader.hide();
                if (state == Player.STATE_READY) {
                    if (awaitingStart) { awaitingStart = false; recordStart(android.os.SystemClock.elapsedRealtime() - tunedAt); }
                    retries = 0;
                    failed = false;
                    failureCounted = false;
                    bufferingSince = 0;
                    status.setVisibility(View.GONE);
                    // Playing from a backup: say so on the channel banner, once.
                    if (!channels.isEmpty() && channels.get(index).altUsed > 0 && !backupShown) { backupShown = true; showBanner(); }
                    playedSinceTune = true;
                } else if (state == Player.STATE_BUFFERING) {
                    if (bufferingSince == 0) bufferingSince = System.currentTimeMillis();
                } else if (state == Player.STATE_ENDED) {
                    // A live channel shouldn't end; the provider closed the stream. Connect again.
                    retryAfterError(null);
                }
            }

            @Override
            public void onIsPlayingChanged(boolean isPlaying) { if (isPlaying && playingSince == 0) playingSince = System.currentTimeMillis(); }

            @Override
            public void onRenderedFirstFrame() { frameShown = true; }

            @Override
            public void onPlayerError(PlaybackException error) {
                // Fell behind what the provider still keeps of a live channel: jump to "now" on the stream that is open, no new connection.
                if (error.errorCode == PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW && player != null && mayReopen()) {
                    noteVideo("fell behind the live stream, jumped to now");
                    player.seekToDefaultPosition();
                    player.prepare();
                    player.setPlayWhenReady(true);
                    return;
                }
                // The device's video decoder refused or failed on this channel: let the software video decoder have a go, then reconnect.
                if (softwareVideoOff && error instanceof androidx.media3.exoplayer.ExoPlaybackException) {
                    androidx.media3.exoplayer.ExoPlaybackException ee = (androidx.media3.exoplayer.ExoPlaybackException) error;
                    androidx.media3.common.Format f = ee.rendererFormat;
                    if (ee.type == androidx.media3.exoplayer.ExoPlaybackException.TYPE_RENDERER && f != null && androidx.media3.common.MimeTypes.isVideo(f.sampleMimeType)) useSoftwareVideoNow("video decoder error " + error.getErrorCodeName());
                }
                retryAfterError(error);
            }
        });
        playerView.setPlayer(player);
    }

    private void releasePlayer() {
        if (multi != null) { multi.release(); if (rootFrame != null) rootFrame.removeView(multi); multi = null; if (playerView != null) playerView.setVisibility(View.VISIBLE); }
        handler.removeCallbacks(statsTick);
        handler.removeCallbacks(retryRunnable);
        handler.removeCallbacks(watchdog);
        if (player == null) return;
        if (playerView != null) playerView.setPlayer(null);
        player.release();
        player = null;
    }

    /** The Aurora loading screen: "Tuning to ..." for a channel that is starting, "Buffering..." when a running one stalls. */
    private void showLoader(boolean midPlay) {
        if (loader == null || channels.isEmpty()) return;
        String hint = "small".equals(bufferLevel)
                ? "Your TV provider is slow to answer. Aurora can't speed that up."
                : "Slow internet or a busy TV provider. Settings \u2192 Playback \u2192 Live TV buffer \u2192 Small starts channels faster.";
        loader.show(midPlay ? "Buffering\u2026" : "Tuning to " + channels.get(index).name + "\u2026", hint);
    }

    /** A channel's first picture arrived {ms} after it was chosen. */
    private void recordStart(long ms) {
        starts++;
        startSumMs += ms;
        if (ms > startMaxMs) startMaxMs = ms;
        android.util.Log.i("AuroraLive", "Channel started in " + ms + " ms (stream " + (lastBps / 1000) + " kbit/s, buffer " + bufferLevel + ")");
        if (ms <= 8000) return;
        slowStarts++;
        if (slowStartToldOnce || isFinishing()) return;
        slowStartToldOnce = true;
        String why = "small".equals(bufferLevel)
                ? "Your TV provider is slow to answer; Aurora can't speed that up."
                : "For faster starts: Settings \u2192 Playback \u2192 Live TV buffer \u2192 Small.";
        android.widget.Toast.makeText(this, "That channel took " + Math.round(ms / 1000f) + " seconds to start. " + why, android.widget.Toast.LENGTH_LONG).show();
    }

    private void tune(int i) {
        if (channels.isEmpty() || player == null) return;
        int target = (i + channels.size()) % channels.size();
        if (tuned && target != index) lastIndex = index;
        tuned = true;
        index = target;
        statusNote = "";
        retries = 0;
        busyRetries = 0;
        failed = false;
        failureCounted = false;
        backupShown = false;
        bufferingSince = 0;
        handler.removeCallbacks(retryRunnable);
        status.setVisibility(View.GONE);
        Channel c = channels.get(index);
        // Every time a channel is tuned its main address is tried first (a backup is only for while the main one is down).
        if (c.altUsed > 0) { c.url = c.baseUrl; c.altUsed = 0; c.triedOther = false; }
        applyHeaders(c);
        wasReady = false; // a new channel loading isn't a stall
        droppedFrames = 0;
        frameShown = false;
        playingSince = 0;
        noPictureNoted = false;
        frozenRestarted = false;
        reopens.clear(); // the viewer chose a channel: a fresh count of automatic reconnects
        playedSinceTune = false; lastDeviceFault = false;
        lastRendered = -1;
        loadStartedAt = System.currentTimeMillis();
        tunedAt = android.os.SystemClock.elapsedRealtime();
        awaitingStart = true;
        setSource(itemFor(c));
        player.prepare();
        player.setPlayWhenReady(true);
        loader.hide(); // so the words and the "taking longer" timer start afresh for this channel
        showLoader(false);
        handler.removeCallbacks(watchdog);
        handler.postDelayed(watchdog, WATCHDOG_MS);
        // Report the channel once the viewer settles on it (not every channel while flicking through).
        handler.removeCallbacks(reportChannel);
        handler.postDelayed(reportChannel, 4000);
        // A channel counts as watched once the viewer stays on it a few seconds (not while flicking past).
        handler.removeCallbacks(markWatched);
        handler.postDelayed(markWatched, 4000);
        showBanner();
        showNote();
        if (adapter != null) adapter.notifyDataSetChanged();
    }

    /** An address with no DRM part (a backup, or the other format of the same channel). */
    private static MediaItem mediaItem(String url) {
        return LiveDrm.item(url, null);
    }

    /** The channel's current address as a media item: protected channels get their DRM part while the main address is in use. */
    private static MediaItem itemFor(Channel c) {
        return LiveDrm.item(c.url, c.url.equals(c.baseUrl) ? c.drm : null);
    }

    /** The stream's own headers (a referrer, a special user agent) go with the main address; backups are asked for like an ordinary player. */
    private void applyHeaders(Channel c) {
        if (httpFactory == null) return;
        java.util.Map<String, String> rest = new java.util.HashMap<>(c.headers);
        String ua = rest.remove("User-Agent");
        httpFactory.setUserAgent(ua != null && !ua.isEmpty() ? ua : userAgent);
        httpFactory.setDefaultRequestProperties(rest);
    }

    /** An Xtream channel's address in the other format: /live/…/123.ts ⇄ /live/…/123.m3u8. Null if there isn't one. */
    static String otherFormat(String url) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("(?i)^(.*/live/.+)\\.(ts|m3u8)(\\?.*)?$").matcher(url);
        if (!m.matches()) return null;
        return m.group(1) + ("ts".equalsIgnoreCase(m.group(2)) ? ".m3u8" : ".ts") + (m.group(3) == null ? "" : m.group(3));
    }

    private final Runnable retryRunnable = () -> {
        if (player == null) return;
        // A real reconnect: load the channel afresh. (prepare() alone does nothing while the player is still "buffering" on a
        // stream that went silent.) And start timing again, so if it stays silent the watchdog tries again, then switches format.
        bufferingSince = System.currentTimeMillis();
        setSource(itemFor(channels.get(index)));
        player.prepare();
        player.setPlayWhenReady(true);
    };

    private static final long HEARTBEAT_MS = 60000;
    private final Runnable heartbeat = new Runnable() {
        @Override public void run() {
            if (reporter != null) reporter.heartbeat();
            handler.postDelayed(this, HEARTBEAT_MS);
        }
    };
    private final Runnable markWatched = () -> {
        if (channels.isEmpty()) return;
        visited.remove(index); // newest last
        visited.add(index);
    };
    private final Runnable reportChannel = () -> {
        if (reporter == null || channels.isEmpty()) return;
        Channel c = channels.get(index);
        reporter.playing(c.name, c.num, c.logo, group, c.now);
        handler.removeCallbacks(heartbeat);
        handler.postDelayed(heartbeat, HEARTBEAT_MS);
    };

    /** A stream can stall without any error (the provider stops sending but keeps the connection open). */
    private static final long WATCHDOG_MS = 5000; // was every 2 s; the checks it makes are measured in 8 to 25 seconds, so small sticks are left alone more
    /** A channel that has a backup waits this long without a picture before switching to it (instead of the full stall time). */
    private static final long BACKUP_STALL_MS = 8000;
    private static final long NO_PICTURE_MS = 12000;
    /** Sound has been playing this long and there is still no picture: the device's own video decoder can't show this channel. */
    private static final long SOFT_VIDEO_AFTER_MS = 10000; // was 5 s: a slow start was being taken for a broken picture, and the restart is a new connection
    private long playingSince = 0;
    private boolean stallSwitch = false, frameShown = false;
    /** The device's decoder gave no picture (or said it can't): let the slower software video decoder try. Only once per player. */
    /** The picture stopped for this long while the sound carries on: the device's decoder is stuck, so the software one gets a go. */
    private static final long FROZEN_VIDEO_MS = 8000; // was 4 s: short freezes clear by themselves, and the restart is a new connection
    private long lastRendered = -1, renderedChangedAt = 0;
    private boolean frozenRestarted = false; // once per channel tune
    /** A picture that showed once and then stands still (seen on Fire OS 7 sticks): the frames the screen got stopped growing. */
    private void checkVideoMoving() {
        if (player == null || !player.isPlaying() || !frameShown) { lastRendered = -1; return; }
        androidx.media3.exoplayer.DecoderCounters dc = player.getVideoDecoderCounters();
        if (dc == null) return;
        dc.ensureUpdated();
        long now = System.currentTimeMillis(), n = dc.renderedOutputBufferCount;
        if (lastRendered < 0 || n != lastRendered) { lastRendered = n; renderedChangedAt = now; return; }
        if (now - renderedChangedAt > FROZEN_VIDEO_MS) {
            escalateVideo("picture stopped moving for 8 s");
            renderedChangedAt = now; // wait another stretch before looking again
        }
    }
    /** Some sticks (Fire TV Stick 4K, MediaTek decoder) show one picture and stand still when the TS parser is told to guess keyframes. Once a channel shows that, plain parsing is used. */
    // Fire TV sticks on Fire OS 6 and older (MediaTek decoder) start with the plain parser: it is where the stuck picture was seen.
    private boolean plainTs = android.os.Build.VERSION.SDK_INT <= 25 && android.os.Build.MODEL != null && android.os.Build.MODEL.startsWith("AFT");
    private androidx.media3.exoplayer.source.DefaultMediaSourceFactory plainFactory;
    private void setSource(MediaItem item) {
        if (!plainTs) { player.setMediaItem(item); return; }
        if (plainFactory == null) plainFactory = new androidx.media3.exoplayer.source.DefaultMediaSourceFactory(new DefaultDataSource.Factory(this, httpFactory), new DefaultExtractorsFactory()).setDrmSessionManagerProvider(LiveDrm.provider(httpFactory));
        player.setMediaSource(plainFactory.createMediaSource(item));
    }
    /** First the plain parser (the picture stays on the device's decoder); if that is not enough, the software decoder. */
    private void escalateVideo(String why) {
        if (player == null || channels.isEmpty()) return;
        // A picture that showed and then froze while the sound carried on is usually the stick's decoder hiccuping (an ad break, a change of
        // picture size). Starting the stream again gives it a fresh decoder on the hardware; the software decoder is much too slow for
        // this on a stick, so it is only for a picture that freezes again.
        if (why.startsWith("picture stopped") && !frozenRestarted) {
            frozenRestarted = true;
            if (!mayReopen()) return; // not worth another connection: the software decoder is tried on the stream that is open
            noteVideo("restart the stream on the device decoder (" + why + ")");
            frameShown = false; playingSince = 0; lastRendered = -1; loadStartedAt = System.currentTimeMillis();
            setSource(itemFor(channels.get(index)));
            player.prepare();
            player.setPlayWhenReady(true);
            return;
        }
        if (!plainTs && mayReopen()) {
            plainTs = true;
            noteVideo("retry with the plain TS parser (" + why + ")");
            android.util.Log.i("AuroraLive", "Plain TS parser: " + why);
            frameShown = false; playingSince = 0; lastRendered = -1; loadStartedAt = System.currentTimeMillis();
            setSource(itemFor(channels.get(index)));
            player.prepare();
            player.setPlayWhenReady(true);
        } else {
            useSoftwareVideoNow(why);
        }
    }
    /**
     * Sound with no picture is only the decoder's fault when the video was found and the data is arriving. Without a video format yet,
     * the video simply has not arrived (a slow Wi-Fi link delivers the sound first), and restarting the stream with another parser
     * throws away what has downloaded and makes it worse. So wait, unless the data is plainly flowing and 20 seconds have gone by.
     */
    private boolean decoderMayBeAtFault() {
        if (player != null && player.getVideoFormat() != null) return true;
        return playingSince > 0 && System.currentTimeMillis() - playingSince > 20000 && lastBps >= 4_000_000L;
    }
    private final java.util.ArrayDeque<Long> stallTimes = new java.util.ArrayDeque<>();
    private void useSoftwareVideoNow(String why) {
        if (!softwareVideoOff || player == null) return;
        softwareVideoOff = false;
        softwareVideoUsed = true;
        android.util.Log.i("AuroraLive", "Software video decoder allowed: " + why);
        noteVideo("software video allowed (" + why + ")");
        Decoders.allowSoftwareVideo(player, videoSelector);
    }
    /** What went wrong with a picture, in one line, kept for the app log (it reaches the admins with the automatic reports). Only the first few notes are kept. */
    private String videoNote = "";
    private boolean noPictureNoted = false;
    private void noteVideo(String what) {
        try {
            if (videoNote.length() > 700) return;
            androidx.media3.common.Format v = player == null ? null : player.getVideoFormat();
            Channel c = channels.isEmpty() ? null : channels.get(index);
            String fmt = v == null ? "no video format yet" : niceCodec(v.sampleMimeType, true) + (v.codecs != null ? " [" + v.codecs + "]" : "") + (v.width > 0 ? " " + v.width + "x" + v.height : "") + (v.frameRate > 0 ? String.format(java.util.Locale.US, " %.0ffps", v.frameRate) : "");
            videoNote += (videoNote.isEmpty() ? "" : " | ") + what + ": " + (c == null ? "" : c.name + ", ") + fmt + ", decoder " + (vDecoder.isEmpty() ? "none" : vDecoder) + ", " + android.os.Build.MODEL + " Android " + android.os.Build.VERSION.RELEASE + ", dropped " + droppedFrames;
        } catch (Throwable ignored) { /* a note is optional */ }
    }
    private long loadStartedAt = 0;
    private long stallMs = 25000; // the page can set it (Admin → Playback)
    private long stallLimit() {
        if (channels.isEmpty()) return stallMs;
        Channel c = channels.get(index);
        return c.altUsed < c.alts.size() ? Math.min(stallMs, BACKUP_STALL_MS) : stallMs;
    }
    private final Runnable watchdog = new Runnable() {
        @Override public void run() {
            if (player == null) return;
            Channel wc = channels.isEmpty() ? null : channels.get(index);
            boolean backupLeft = wc != null && wc.altUsed < wc.alts.size();
            checkVideoMoving();
            long nowW = System.currentTimeMillis(), arrived = netBytes.get();
            if (arrived != seenNetBytes) { seenNetBytes = arrived; bytesChangedAt = nowW; }
            // Still arriving, only slowly: keep buffering. Nothing for a while (or far too long either way): open the stream again.
            long bufferingFor = bufferingSince > 0 ? nowW - bufferingSince : 0;
            boolean silent = nowW - bytesChangedAt >= Math.min(10000L, stallLimit()) || bufferingFor > 3 * stallLimit();
            if (!noPictureNoted && !frameShown && playingSince > 0 && System.currentTimeMillis() - playingSince > 10000) { noPictureNoted = true; noteVideo("sound for 10 s and still no picture"); }
            // Sound but no picture: the stick's own decoder can't show this channel (or is stuck), so try the software one.
            if ((!plainTs || softwareVideoOff) && !frameShown && playingSince > 0 && System.currentTimeMillis() - playingSince > SOFT_VIDEO_AFTER_MS && decoderMayBeAtFault()) escalateVideo("sound for 10 s and no picture");
            if (player.getPlayWhenReady() && player.getPlaybackState() == Player.STATE_BUFFERING
                    && bufferingSince > 0 && bufferingFor > stallLimit() && silent) {
                stallSwitch = backupLeft; // no picture for 8 s and a backup waiting: switch now, no second try of the dead main address
                retryAfterError(null);
                stallSwitch = false;
            } else if (backupLeft && !frameShown && player.getPlayWhenReady() && loadStartedAt > 0
                    && System.currentTimeMillis() - loadStartedAt > NO_PICTURE_MS) {
                // "Playing" (or stuck on something that isn't video) but still no picture: the same as a dead stream.
                stallSwitch = true;
                retryAfterError(null);
                stallSwitch = false;
            }
            handler.postDelayed(this, WATCHDOG_MS);
        }
    };

    /** After the quick retries, keep trying now and then (about two minutes) in case the channel comes back. */
    private static final int SLOW_RETRIES = 4;
    private static final long SLOW_RETRY_MS = 30000;

    /** The HTTP status the provider answered with, if that's what went wrong (0 if it was something else). */
    private static int httpCode(Throwable t) {
        for (int depth = 0; t != null && depth < 8; t = t.getCause(), depth++) {
            if (t instanceof HttpDataSource.InvalidResponseCodeException) return ((HttpDataSource.InvalidResponseCodeException) t).responseCode;
        }
        return 0;
    }

    /** The stream could not even be fetched (refused, unreachable, timed out): a backup should take over at once. */
    private static boolean sourceFailed(Throwable t) {
        for (int depth = 0; t != null && depth < 8; t = t.getCause(), depth++) {
            if (t instanceof HttpDataSource.HttpDataSourceException) return true;
        }
        return false;
    }

    /** What a provider's refusal usually means, in words the viewer can act on. */
    private static String providerHint(int code) {
        if (code == 429 || code == 458) return "The TV provider says this subscription is in use on too many devices. Stop any other TV using it.";
        if (code == 401 || code == 403) return "The TV provider refused this channel. The subscription may have expired, or be in use on too many devices.";
        if (code == 404 || code == 410) return "The TV provider doesn't have this channel any more.";
        if (code >= 500) return "The TV provider's server is having trouble.";
        return null;
    }
    private String providerNote = "";
    /** The channel on screen is playing from a backup address. */
    private boolean c0Backup() { return !channels.isEmpty() && channels.get(index).altUsed > 0; }

    // Live streams drop now and then; reconnect, and if a channel keeps failing try it in the other format.
    private void retryAfterError(PlaybackException error) {
        if (player == null) return;
        retries++;
        if (loader != null) loader.hide(); // the message below takes the middle of the screen
        bufferingSince = 0;
        int code = error == null ? 0 : httpCode(error);
        lastDeviceFault = code == 0 && deviceFault(error);
        String hint = providerHint(code);
        providerNote = hint == null ? "" : "\n" + hint;
        String drmHint = error == null ? null : LiveDrm.hint(error.errorCode); // a protected channel the device can't unlock
        if (drmHint != null) providerNote = "\n" + drmHint;
        if (c0Backup()) {
            String detail = error == null ? "" : error.getErrorCodeName();
            providerNote = "\nThe backup stream " + (code != 0 ? "answered " + code : "could not be played") + (detail.isEmpty() ? "" : " (" + detail + ")") + ".";
        }
        handler.removeCallbacks(retryRunnable);
        Channel c = channels.get(index);
        // The provider answered, and the same address tried again gets the same answer, each try one more refused request it counts.
        // Refused (401/403): stop. Not found (404/410): the other format once, then stop. Too many connections (429/458): once more
        // after 30 seconds, then stop and tell the viewer. A backup address set by the owner is still tried (it is another source).
        boolean refused = code == 401 || code == 403, missing = code == 404 || code == 410, busy = code == 429 || code == 458;
        if ((refused || missing || busy) && c.altUsed >= c.alts.size()) {
            String otherFmt = missing && !c.triedOther ? otherFormat(c.url) : null;
            if (otherFmt != null && mayReopen()) {
                c.triedOther = true;
                c.url = otherFmt;
                status.setText("Reconnecting…");
                status.setVisibility(View.VISIBLE);
                setSource(mediaItem(otherFmt));
                handler.postDelayed(retryRunnable, 1000);
                return;
            }
            if (busy && busyRetries < 1 && mayReopen()) {
                busyRetries++;
                status.setText("Reconnecting in 30 seconds…" + providerNote);
                status.setVisibility(View.VISIBLE);
                handler.postDelayed(retryRunnable, 30000L);
                return;
            }
            if (!failureCounted) { failureCounted = true; failedChannels++; failedName = c.name; failedCode = code; askChannelStatus(c, code); }
            failed = true;
            try { player.setPlayWhenReady(false); player.stop(); } catch (Throwable ignored) { /* already stopped */ }
            status.setText(kids ? KIDS_STUCK : "This channel isn't working right now." + providerNote + statusNote + "\nPress OK to try again, or pick another channel.");
            status.setVisibility(View.VISIBLE);
            return;
        }
        if (!mayReopen()) { stopReopening(); return; }
        String other = c.triedOther ? null : otherFormat(c.url);
        if (retries == 3 && other != null) {
            // Some providers only serve a channel properly as HLS (or as MPEG-TS): switch and keep that.
            c.triedOther = true;
            c.url = other;
            status.setText("Reconnecting…");
            status.setVisibility(View.VISIBLE);
            setSource(mediaItem(other));
            handler.postDelayed(retryRunnable, 1000);
            return;
        }
        if ((stallSwitch || code != 0 || (error != null && sourceFailed(error)) || retries >= 2) && c.altUsed < c.alts.size()) {
            frameShown = false;
            loadStartedAt = System.currentTimeMillis();
            // A provider refusal (any HTTP answer) switches at once; anything else after one quick retry. The next backup gets a fresh run.
            String alt = c.alts.get(c.altUsed++);
            c.url = alt;
            if (httpFactory != null) {
                httpFactory.setUserAgent(BACKUP_USER_AGENT);
                // A channel played through the Aurora server needs its sign-in header on the backups too (they go through the server as well).
                java.util.Map<String, String> keep = new java.util.HashMap<>();
                String token = c.headers.get("X-Emby-Token");
                if (token != null && !token.isEmpty()) keep.put("X-Emby-Token", token);
                httpFactory.setDefaultRequestProperties(keep);
            }
            c.triedOther = false;
            retries = 0;
            failureCounted = false;
            failed = false;
            status.setText("Switching to a backup…");
            status.setVisibility(View.VISIBLE);
            setSource(mediaItem(alt));
            handler.postDelayed(retryRunnable, 200);
            return;
        }
        if (lastDeviceFault && retries > 2) {
            // This device's decoder gave up on the channel. More connections will not change that, and it is not the channel's fault:
            // it is not counted as a failed channel and nothing is reported.
            if (!failureCounted) { failureCounted = true; deviceFailedName = c.name; noteVideo("this device could not play it (" + (error == null ? "" : error.getErrorCodeName()) + ")"); }
            failed = true;
            try { player.setPlayWhenReady(false); player.stop(); } catch (Throwable ignored) { /* already stopped */ }
            status.setText(kids ? KIDS_STUCK : "This device could not play this channel's picture or sound. It may play fine on another device.\nPress OK to try again, or pick another channel.");
            status.setVisibility(View.VISIBLE);
            return;
        }
        if (retries <= MAX_RETRIES) {
            status.setText((retries == 1 ? "Reconnecting…" : "Reconnecting… (" + retries + ")") + (retries >= 2 ? providerNote : ""));
            status.setVisibility(View.VISIBLE);
            // A provider that says "too many connections" is also counting our retries: don't hammer it.
            handler.postDelayed(retryRunnable, code == 429 || code == 458 ? 20000L : RETRY_WAIT_MS[Math.min(retries, RETRY_WAIT_MS.length) - 1]);
        } else if (retries <= MAX_RETRIES + SLOW_RETRIES) {
            if (!failureCounted) { failureCounted = true; failedChannels++; failedName = c.name; failedCode = code; askChannelStatus(c, code); }
            failed = true;
            status.setText(kids ? KIDS_STUCK : "This channel isn't working right now. Still trying…" + providerNote + statusNote + "\nPress OK to try again now, or pick another channel.");
            status.setVisibility(View.VISIBLE);
            handler.postDelayed(retryRunnable, SLOW_RETRY_MS);
        } else {
            failed = true;
            status.setText(kids ? KIDS_STUCK : "This channel isn't working right now." + providerNote + statusNote + "\nPress OK to try again, or pick another channel.");
            status.setVisibility(View.VISIBLE);
        }
    }

    /**
     * "Is it just me?": when a channel stops loading, tell Aurora Guard (once per channel, unless the provider is only
     * refusing extra connections) and ask how many other people reported the same channel in the last hour.
     * The answer is added under the message. Everything here is best effort: no guard, no answer, no change.
     */
    private void askChannelStatus(final Channel c, final int code) {
        if (guardUrl.isEmpty() || guardUser.isEmpty() || guardToken.isEmpty()) return;
        final int asked = index;
        final String name = c.name, num = c.num;
        new Thread(() -> {
            String note;
            try {
                String base = guardUrl.replaceAll("/+$", "");
                // An account-level refusal (too many connections, or refused) is not the channel's fault: nothing is reported for it.
                if (code != 429 && code != 458 && code != 401 && code != 403) {
                    JSONObject body = new JSONObject().put("userId", guardUser).put("channel", name).put("channelId", num)
                            .put("reason", "Channel is down").put("auto", true).put("group", group).put("device", guardDevice)
                            .put("note", "Reported automatically when the channel stopped loading");
                    guardRequest("POST", base + "/report", body.toString());
                }
                String answer = guardRequest("GET", base + "/channel-status?userId=" + java.net.URLEncoder.encode(guardUser, "UTF-8")
                        + "&channel=" + java.net.URLEncoder.encode(name, "UTF-8"), null);
                int others = new JSONObject(answer).optInt("others", 0);
                if (others >= 2) note = "\n" + others + " other people reported this channel in the last hour. It is probably down at the source.";
                else if (others == 1) note = "\n1 other person reported this channel recently.";
                else note = "\nNobody else has reported this channel yet, so it may be your connection.";
            } catch (Exception e) {
                return;
            }
            final String line = note;
            runOnUiThread(() -> {
                if (asked != index || !failed || player == null) return;
                statusNote = line;
                String shown = status.getText().toString();
                if (!shown.contains(line)) status.setText(shown + line);
            });
        }, "channel-status").start();
    }

    private static String guardRequest(String method, String address, String json) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(address).openConnection();
        try {
            conn.setRequestMethod(method);
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(5000);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("X-Emby-Token", currentGuardToken);
            if (json != null) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                try (java.io.OutputStream out = conn.getOutputStream()) { out.write(json.getBytes("UTF-8")); }
            }
            if (conn.getResponseCode() >= 400) throw new java.io.IOException("guard answered " + conn.getResponseCode());
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[2048];
                int n;
                while ((n = in.read(chunk)) > 0 && buf.size() < 65536) buf.write(chunk, 0, n);
                return buf.toString("UTF-8");
            }
        } finally {
            conn.disconnect();
        }
    }
    private static volatile String currentGuardToken = "";

    /** OK while a channel is failing: try again straight away. */
    private void retryNow() {
        retries = MAX_RETRIES; // stay in the slow-retry phase if this attempt fails too
        reopens.clear(); // the viewer asked: a fresh count
        failed = false;
        status.setText("Trying again…");
        handler.removeCallbacks(retryRunnable);
        retryRunnable.run();
    }

    // ---------- Views ----------

    private int dp(float v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private TextView text(float sizeSp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setSingleLine(true);
        t.setEllipsize(TextUtils.TruncateAt.END);
        return t;
    }

    @SuppressLint("ClickableViewAccessibility")
    private void buildViews() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        playerView = new PlayerView(this);
        playerView.setUseController(false);
        playerView.setShowBuffering(PlayerView.SHOW_BUFFERING_NEVER); // the Aurora loader below replaces the built-in circle
        playerView.setKeepScreenOn(true);
        playerView.setOnClickListener(v -> toggleList());
        playerView.setOnLongClickListener(v -> { toggleStats(); return true; });
        root.addView(playerView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        loader = new AuroraLoader(this);
        root.addView(loader, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));

        // Channel banner along the bottom.
        banner = new LinearLayout(this);
        banner.setOrientation(LinearLayout.HORIZONTAL);
        banner.setGravity(Gravity.CENTER_VERTICAL);
        banner.setPadding(dp(32), dp(20), dp(32), dp(24));
        GradientDrawable shade = new GradientDrawable(GradientDrawable.Orientation.BOTTOM_TOP,
                new int[]{Color.parseColor("#E6000000"), Color.TRANSPARENT});
        banner.setBackground(shade);
        bannerLogo = new ImageView(this);
        bannerLogo.setScaleType(ImageView.ScaleType.FIT_CENTER);
        banner.addView(bannerLogo, new LinearLayout.LayoutParams(dp(72), dp(54)));
        LinearLayout bannerText = new LinearLayout(this);
        bannerText.setOrientation(LinearLayout.VERTICAL);
        bannerText.setPadding(dp(16), 0, 0, 0);
        bannerTitle = text(22, Color.WHITE, true);
        bannerNow = text(15, Color.parseColor("#D5DCEF"), false);
        bannerGroup = text(12, ACCENT, true);
        bannerText.addView(bannerGroup);
        bannerText.addView(bannerTitle);
        bannerText.addView(bannerNow);
        if (PlayerUi.isTv(this)) {
            // Where the new buttons are: nobody finds them by chance.
            TextView hint = text(12, Color.parseColor("#9FB0D6"), false);
            hint.setText("\u25C0 Channel list  \u00B7  Last channel  \u00B7  Several screens");
            hint.setPadding(0, dp(4), 0, 0);
            bannerText.addView(hint);
        }
        banner.addView(bannerText, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        FrameLayout.LayoutParams bannerLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
        root.addView(banner, bannerLp);

        // Reconnecting / error message in the middle.
        status = text(kids ? 24 : 18, Color.WHITE, true);
        status.setSingleLine(false);
        status.setGravity(Gravity.CENTER);
        status.setPadding(dp(kids ? 36 : 20), dp(kids ? 26 : 12), dp(kids ? 36 : 20), dp(kids ? 26 : 12));
        if (kids) status.setLineSpacing(0, 1.25f);
        GradientDrawable pill = new GradientDrawable();
        pill.setColor(Color.parseColor(kids ? "#F00E1530" : "#B3000000"));
        pill.setCornerRadius(dp(kids ? 26 : 10));
        status.setBackground(pill);
        status.setVisibility(View.GONE);
        status.setOnClickListener(v -> { if (failed) retryNow(); }); // tap on a phone
        root.addView(status, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));

        // Stream information, top left (hidden unless switched on).
        statsView = text(12, Color.parseColor("#E8EDFF"), false);
        statsView.setTypeface(android.graphics.Typeface.MONOSPACE);
        statsView.setPadding(dp(14), dp(10), dp(14), dp(10));
        GradientDrawable statsBg = new GradientDrawable();
        statsBg.setColor(Color.parseColor("#CC000000"));
        statsBg.setCornerRadius(dp(10));
        statsView.setBackground(statsBg);
        statsView.setVisibility(View.GONE);
        statsView.setOnClickListener(v -> toggleStats());
        FrameLayout.LayoutParams statsLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.START);
        statsLp.setMargins(dp(24), dp(PlayerUi.isTv(this) ? 24 : 72), 0, 0);
        root.addView(statsView, statsLp);

        // Typed channel number, top right.
        numberEntry = text(40, Color.WHITE, true);
        numberEntry.setPadding(dp(18), dp(8), dp(18), dp(8));
        GradientDrawable numBg = new GradientDrawable();
        numBg.setColor(Color.parseColor("#B3000000"));
        numBg.setCornerRadius(dp(8));
        numberEntry.setBackground(numBg);
        numberEntry.setVisibility(View.GONE);
        FrameLayout.LayoutParams numLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.END);
        numLp.setMargins(0, dp(28), dp(36), 0);
        root.addView(numberEntry, numLp);

        // Channel list down the left side.
        listPanel = new LinearLayout(this);
        listPanel.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable panelBg = new GradientDrawable();
        panelBg.setColor(PANEL);
        panelBg.setCornerRadius(dp(26));
        panelBg.setStroke(dp(1), Color.parseColor("#26FFFFFF"));
        listPanel.setBackground(panelBg);
        listPanel.setPadding(0, dp(PlayerUi.isTv(this) ? 20 : 64), 0, dp(14)); // phones: room for the Back button above the list
        TextView header = text(13, ACCENT, true);
        header.setText(group.isEmpty() ? "CHANNELS" : group.toUpperCase());
        header.setPadding(dp(14), dp(5), dp(14), dp(5));
        GradientDrawable chip = new GradientDrawable();
        chip.setColor(Color.parseColor("#1F2AD4D0"));
        chip.setCornerRadius(dp(20));
        header.setBackground(chip);
        header.setSingleLine(true);
        header.setEllipsize(android.text.TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams headerLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        headerLp.setMargins(dp(18), 0, dp(18), dp(12));
        listPanel.addView(header, headerLp);
        listView = new ListView(this);
        listView.setDivider(new ColorDrawable(Color.TRANSPARENT));
        listView.setDividerHeight(dp(4));
        listView.setPadding(dp(10), 0, dp(10), 0);
        listView.setClipToPadding(false);
        listView.setSelector(rowSelector());
        listView.setDrawSelectorOnTop(false);
        listView.setItemsCanFocus(false);
        adapter = new ChannelAdapter();
        listView.setAdapter(adapter);
        listView.setOnItemClickListener((parent, view, position, id) -> {
            hideList();
            if (position != index) tune(position);
        });
        listPanel.addView(listView, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        listPanel.setVisibility(View.GONE);
        // 392 dp wide, but never wider than a narrow phone's screen (less the margin).
        int panelWidth = Math.min(dp(392), getResources().getDisplayMetrics().widthPixels - dp(28));
        FrameLayout.LayoutParams panelLp = new FrameLayout.LayoutParams(panelWidth, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.START);
        panelLp.setMargins(dp(14), dp(14), 0, dp(14));
        root.addView(listPanel, panelLp);

        // Phones: a Back button that shows with the channel banner (tap the picture to bring it up).
        rootFrame = root;
        backButton = PlayerUi.backButton(this, this::finishWithResult);
        if (backButton != null) {
            backButton.setVisibility(View.GONE);
            root.addView(backButton);
        }
        // Phones: a star to save the channel to Favorites (a TV remote does it with the right arrow while the banner shows).
        favButton = PlayerUi.starButton(this, this::toggleFavorite);
        if (favButton != null) {
            favButton.setVisibility(View.GONE);
            root.addView(favButton);
        }

        lastButton = PlayerUi.pillButton(this, "\u21BA  Last", 72, () -> goLastChannel());
        if (lastButton != null) { lastButton.setVisibility(View.GONE); root.addView(lastButton); }
        screensButton = PlayerUi.pillButton(this, "\u25A6  Screens", 128, this::enterMulti);
        if (screensButton != null) { screensButton.setVisibility(View.GONE); root.addView(screensButton); }
        ccButton = PlayerUi.pillButton(this, captionsOn ? "CC  On" : "CC  Off", 184, this::toggleCaptions);
        if (ccButton != null) { ccButton.setVisibility(View.GONE); root.addView(ccButton); }
        // A TV: the channel list (Left, or the Menu key) starts with a button for it.
        TextView screensRow = text(15, Color.WHITE, true);
        screensRow.setText("\u25A6  Watch several channels at once");
        screensRow.setPadding(dp(18), dp(10), dp(18), dp(10));
        screensRow.setFocusable(true);
        screensRow.setClickable(true);
        screensRow.setBackground(rowSelector());
        screensRow.setOnClickListener(v -> { hideList(); enterMulti(); });
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.setMargins(dp(10), 0, dp(10), dp(8));
        listPanel.addView(screensRow, 1, rowLp);
        listScreensRow = screensRow;
        // Last channel gets its own button too, first in the list (a TV remote often has no Last or 0 key).
        TextView lastRow = text(15, Color.WHITE, true);
        lastRow.setText("\u21BA  Last channel");
        lastRow.setPadding(dp(18), dp(10), dp(18), dp(10));
        lastRow.setFocusable(true);
        lastRow.setClickable(true);
        lastRow.setBackground(rowSelector());
        lastRow.setOnClickListener(v -> { hideList(); goLastChannel(); });
        LinearLayout.LayoutParams lastLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lastLp.setMargins(dp(10), 0, dp(10), dp(6));
        listPanel.addView(lastRow, 1, lastLp);
        listLastRow = lastRow;
        // Groups, as in TiviMate (Left from the list): back to the guide with its groups open, the channel going on in the picture at the top.
        TextView groupsRow = text(15, Color.WHITE, true);
        groupsRow.setText("\u2630  Groups");
        groupsRow.setPadding(dp(18), dp(10), dp(18), dp(10));
        groupsRow.setFocusable(true);
        groupsRow.setClickable(true);
        groupsRow.setBackground(rowSelector());
        groupsRow.setOnClickListener(v -> openGroups());
        LinearLayout.LayoutParams groupsLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        groupsLp.setMargins(dp(10), 0, dp(10), dp(6));
        listPanel.addView(groupsRow, 1, groupsLp);
        listGroupsRow = groupsRow;
        // Closed captions: on or off (remembered), for channels that carry them.
        TextView ccRow = text(15, Color.WHITE, true);
        ccRow.setText(captionsOn ? "CC  Captions: On" : "CC  Captions: Off");
        ccRow.setPadding(dp(18), dp(10), dp(18), dp(10));
        ccRow.setFocusable(true);
        ccRow.setClickable(true);
        ccRow.setBackground(rowSelector());
        ccRow.setOnClickListener(v -> toggleCaptions());
        LinearLayout.LayoutParams ccLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ccLp.setMargins(dp(10), 0, dp(10), dp(8));
        listPanel.addView(ccRow, listPanel.indexOfChild(screensRow) + 1, ccLp);
        listCcRow = ccRow;
        // A hint under the title: where the two buttons are and how to reach them.
        if (PlayerUi.isTv(this)) {
            TextView tip = text(12, Color.parseColor("#9FB0D6"), false);
            tip.setText("Press \u25C0 for the groups and these buttons");
            tip.setPadding(dp(20), 0, dp(14), dp(8));
            listPanel.addView(tip, 1);
        }

        setContentView(root);
    }

    // ---------- Several channels at once ----------

    private void enterMulti() {
        if (multi != null || player == null || channels.size() < 2) return;
        hideList();
        handler.removeCallbacks(watchdog);
        handler.removeCallbacks(retryRunnable);
        handler.removeCallbacks(reportChannel);
        handler.removeCallbacks(markWatched);
        handler.removeCallbacks(hideBanner);
        banner.setAlpha(0f);
        if (backButton != null) backButton.setVisibility(View.GONE);
        if (favButton != null) favButton.setVisibility(View.GONE);
        if (lastButton != null) lastButton.setVisibility(View.GONE);
        if (screensButton != null) screensButton.setVisibility(View.GONE);
        if (ccButton != null) ccButton.setVisibility(View.GONE);
        loader.hide();
        status.setVisibility(View.GONE);
        // The single picture lets go of its stream and decoder while the screens are up.
        player.stop();
        playerView.setVisibility(View.INVISIBLE);
        multiCategoryChanged = false;
        multi = new MultiScreen(this, channels, index, httpFactory, softwareDecoders, new MultiScreen.Host() {
            @Override public void onFull(int channelIndex) { exitMulti(channelIndex); }
            @Override public void onClose() { exitMulti(multiCategoryChanged && multi != null ? multi.soundChannel() : index); }
            @Override public void onChannelsChanged(String groupName) {
                multiCategoryChanged = true; // the list is another category's now, so the old position means nothing
                lastIndex = -1;
                group = groupName == null ? "" : groupName;
                if (adapter != null) adapter.notifyDataSetChanged();
            }
        }, group);
        rootFrame.addView(multi, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        multi.requestFocus();
    }

    private void exitMulti(int channelIndex) {
        if (multi == null) return;
        multi.release();
        rootFrame.removeView(multi);
        multi = null;
        playerView.setVisibility(View.VISIBLE);
        if (player != null) tune(channelIndex);
    }

    private StateListDrawable rowSelector() {
        GradientDrawable on = new GradientDrawable();
        on.setColor(Color.parseColor("#33FFFFFF"));
        on.setStroke(dp(2), Color.WHITE);
        on.setCornerRadius(dp(30)); // a pill, like the menu bar
        StateListDrawable s = new StateListDrawable();
        s.addState(new int[]{android.R.attr.state_focused}, on);
        s.addState(new int[]{android.R.attr.state_selected}, on);
        s.addState(new int[]{android.R.attr.state_pressed}, on);
        s.addState(new int[]{}, new ColorDrawable(Color.TRANSPARENT));
        return s;
    }

    private TextView backButton, favButton; // null on a TV
    /** Phones: "Last" and "Screens" buttons under the star (the remote has keys for them); null on a TV. */
    private TextView lastButton, screensButton;
    private FrameLayout rootFrame;
    private TextView listScreensRow, listLastRow, listCcRow, listGroupsRow;
    private boolean wantGroups; // Groups was picked in the channel list (RESULT_GROUPS)
    private TextView ccButton; // phones; null on a TV
    private boolean captionsOn;
    /** Several channels at once; null while the single picture is showing. */
    private MultiScreen multi;
    private boolean multiCategoryChanged;
    private final Runnable hideBanner = () -> {
        banner.animate().alpha(0f).setDuration(300).start();
        placeNote(false);
        if (favButton != null && !listOpen()) {
            favButton.animate().alpha(0f).setDuration(300).withEndAction(() -> {
                if (favButton.getAlpha() == 0f) favButton.setVisibility(View.GONE);
            }).start();
        }
        if (backButton != null && !listOpen()) {
            backButton.animate().alpha(0f).setDuration(300).withEndAction(() -> {
                if (backButton.getAlpha() == 0f) backButton.setVisibility(View.GONE);
            }).start();
        }
        for (final TextView b : new TextView[]{lastButton, screensButton, ccButton}) {
            if (b != null && !listOpen()) b.animate().alpha(0f).setDuration(300).withEndAction(() -> { if (b.getAlpha() == 0f) b.setVisibility(View.GONE); }).start();
        }
    };

    private void showBanner() {
        placeNote(true);
        Channel c = channels.get(index);
        bannerTitle.setText((c.fav ? "\u2605  " : "") + (c.num.isEmpty() ? "" : c.num + "   ") + c.name);
        if (favButton != null) {
            favButton.setText(c.fav ? "\u2605" : "\u2606");
            favButton.setTextColor(c.fav ? Color.parseColor("#FFD166") : Color.WHITE);
            favButton.animate().cancel();
            favButton.setAlpha(1f);
            favButton.setVisibility(View.VISIBLE);
        }
        bannerNow.setText(c.now.isEmpty() ? "" : "Now: " + c.now + (c.next.isEmpty() ? "" : "     Next: " + c.next));
        bannerNow.setVisibility(c.now.isEmpty() ? View.GONE : View.VISIBLE);
        String groupLine = (c.altUsed > 0 ? "BACKUP STREAM" + (group.isEmpty() ? "" : "   \u00b7   ") : "") + group.toUpperCase();
        bannerGroup.setText(groupLine);
        bannerGroup.setVisibility(groupLine.isEmpty() ? View.GONE : View.VISIBLE);
        bannerLogo.setImageDrawable(null);
        loadLogo(c.logo, bannerLogo);
        banner.animate().cancel();
        banner.setAlpha(1f);
        if (backButton != null) {
            backButton.animate().cancel();
            backButton.setAlpha(1f);
            backButton.setVisibility(View.VISIBLE);
        }
        for (TextView b : new TextView[]{lastButton, screensButton, ccButton}) {
            if (b == null) continue;
            b.animate().cancel();
            b.setAlpha(1f);
            b.setVisibility(View.VISIBLE);
        }
        handler.removeCallbacks(hideBanner);
        handler.postDelayed(hideBanner, 4500);
    }
    private long rightArmedUntil;

    /** Closed captions (CEA-608/708 carried in the channel's own picture data): on or off, remembered between visits. */
    private void applyCaptions() {
        if (videoSelector == null) return;
        videoSelector.setParameters(videoSelector.buildUponParameters()
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, !captionsOn)
                .setSelectUndeterminedTextLanguage(true));
        if (playerView != null && playerView.getSubtitleView() != null) playerView.getSubtitleView().setVisibility(captionsOn ? View.VISIBLE : View.GONE);
    }

    private void toggleCaptions() {
        captionsOn = !captionsOn;
        try { getSharedPreferences("aurora", MODE_PRIVATE).edit().putBoolean("liveCc", captionsOn).apply(); } catch (Exception ignored) { }
        applyCaptions();
        String label = captionsOn ? "Captions: On" : "Captions: Off";
        if (ccButton != null) ccButton.setText(captionsOn ? "CC  On" : "CC  Off");
        if (listCcRow != null) listCcRow.setText("CC  " + label);
        android.widget.Toast.makeText(this, captionsOn ? "Captions on (shows when the channel sends them)" : "Captions off", android.widget.Toast.LENGTH_SHORT).show();
    }

    private boolean listOpen() { return listPanel.getVisibility() == View.VISIBLE; }

    /** Saves or removes the channel on screen from the viewer's Favorites (the page applies it when the player closes). */
    private void toggleFavorite() {
        Channel c = channels.get(index);
        c.fav = !c.fav;
        android.widget.Toast.makeText(this, c.fav ? "Added to Favorites" : "Removed from Favorites", android.widget.Toast.LENGTH_SHORT).show();
        showBanner();
    }

    private void showList() {
        if (listLastRow != null) {
            boolean has = lastIndex >= 0 && lastIndex < channels.size() && lastIndex != index;
            listLastRow.setText("\u21BA  Last channel" + (has ? ": " + channels.get(lastIndex).name : ""));
            listLastRow.setAlpha(has ? 1f : 0.55f);
        }
        listPanel.setVisibility(View.VISIBLE);
        adapter.notifyDataSetChanged();
        listView.requestFocus();
        listView.setSelection(index);
        handler.post(() -> listView.setSelection(index));
    }

    /** Jumps the channel list to a position and says so for a moment (the list wraps around at both ends). */
    private void wrapList(int position, String note) {
        listView.setSelection(position);
        numberEntry.setText(note);
        numberEntry.setVisibility(View.VISIBLE);
        handler.removeCallbacks(hideNumber);
        handler.postDelayed(hideNumber, 1400);
    }

    private void hideList() {
        listPanel.setVisibility(View.GONE);
        playerView.requestFocus();
        // The Back button goes with the banner again once the list is closed.
        handler.removeCallbacks(hideBanner);
        handler.postDelayed(hideBanner, 2500);
    }

    private void toggleList() {
        if (kids && !listOpen()) { finishWithResult(); return; } // Kids TV: a tap goes back to the big channel tiles
        if (listOpen()) hideList(); else { showBanner(); showList(); }
    }

    // ---------- Logos ----------

    private void loadLogo(String url, ImageView into) {
        into.setTag(url);
        if (TextUtils.isEmpty(url) || !(url.startsWith("http://") || url.startsWith("https://"))) return;
        Bitmap cached = logoCache.get(url);
        if (cached != null) { into.setImageBitmap(cached); return; }
        if (isFinishing()) return;
        // One fetch per address at a time, and an address that failed isn't tried again while this screen is open
        // (a scrolling list used to queue thousands of repeats, and dead hosts kept all the threads busy).
        if (logoFailed.contains(url) || !logoPending.add(url)) return;
        try {
            logoLoader.execute(() -> {
                Bitmap bmp = null;
                HttpURLConnection conn = null;
                try {
                    conn = (HttpURLConnection) new URL(url).openConnection();
                    conn.setConnectTimeout(8000);
                    conn.setReadTimeout(8000);
                    conn.setInstanceFollowRedirects(true);
                    // Java won't follow a move between http and https by itself; do that one step here.
                    int code = conn.getResponseCode();
                    if (code >= 300 && code < 400 && conn.getHeaderField("Location") != null) {
                        String to = new URL(new URL(url), conn.getHeaderField("Location")).toString();
                        conn.disconnect();
                        conn = (HttpURLConnection) new URL(to).openConnection();
                        conn.setConnectTimeout(8000);
                        conn.setReadTimeout(8000);
                    }
                    byte[] data;
                    try (InputStream in = conn.getInputStream(); ByteArrayOutputStream buf = new ByteArrayOutputStream()) {
                        byte[] chunk = new byte[16 * 1024];
                        for (int n; (n = in.read(chunk)) > 0; ) {
                            buf.write(chunk, 0, n);
                            if (buf.size() > 2 * 1024 * 1024) throw new java.io.IOException("logo too big");
                        }
                        data = buf.toByteArray();
                    }
                    // Decode big logos at a reduced size straight away instead of full size first.
                    BitmapFactory.Options opts = new BitmapFactory.Options();
                    opts.inJustDecodeBounds = true;
                    BitmapFactory.decodeByteArray(data, 0, data.length, opts);
                    int sample = 1;
                    while (opts.outWidth / (sample * 2) >= 240 && opts.outHeight / (sample * 2) >= 60) sample *= 2;
                    opts = new BitmapFactory.Options();
                    opts.inSampleSize = sample;
                    bmp = BitmapFactory.decodeByteArray(data, 0, data.length, opts);
                    if (bmp != null && bmp.getWidth() > 240) {
                        int h = Math.max(1, Math.round(bmp.getHeight() * 240f / bmp.getWidth()));
                        bmp = Bitmap.createScaledBitmap(bmp, 240, h, true);
                    }
                } catch (Exception | OutOfMemoryError ignored) {
                    // No logo; the name is enough.
                } finally {
                    if (conn != null) conn.disconnect();
                    logoPending.remove(url);
                }
                if (bmp == null) { logoFailed.add(url); return; }
                final Bitmap result = bmp;
                logoCache.put(url, result);
                handler.post(() -> { if (url.equals(into.getTag())) into.setImageBitmap(result); });
            });
        } catch (RejectedExecutionException ignored) {
            logoPending.remove(url); // closing
        }
    }
    private final java.util.Set<String> logoPending = java.util.Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<String, Boolean>());
    private final java.util.Set<String> logoFailed = java.util.Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<String, Boolean>());

    private final class ChannelAdapter extends BaseAdapter {
        @Override public int getCount() { return channels.size(); }
        @Override public Object getItem(int position) { return channels.get(position); }
        @Override public long getItemId(int position) { return position; }

        @Override
        public View getView(int position, View convertView, ViewGroup parent) {
            LinearLayout row = (LinearLayout) convertView;
            if (row == null) {
                row = new LinearLayout(LivePlayerActivity.this);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setPadding(dp(16), dp(9), dp(16), dp(9));
                TextView num = text(14, Color.parseColor("#9AA3BD"), true);
                num.setMinWidth(dp(44));
                ImageView logo = new ImageView(LivePlayerActivity.this);
                logo.setScaleType(ImageView.ScaleType.FIT_CENTER);
                GradientDrawable tile = new GradientDrawable(); // logos sit on a soft rounded tile
                tile.setColor(Color.parseColor("#1A2450"));
                tile.setCornerRadius(dp(10));
                logo.setBackground(tile);
                logo.setPadding(dp(4), dp(3), dp(4), dp(3));
                LinearLayout texts = new LinearLayout(LivePlayerActivity.this);
                texts.setOrientation(LinearLayout.VERTICAL);
                texts.setPadding(dp(12), 0, 0, 0);
                TextView name = text(16, Color.WHITE, true);
                TextView now = text(12, Color.parseColor("#9AA3BD"), false);
                texts.addView(name);
                texts.addView(now);
                // A thin bar showing how far through the programme on now: a filled part and an empty part, sized by weight.
                LinearLayout prog = new LinearLayout(LivePlayerActivity.this);
                prog.setOrientation(LinearLayout.HORIZONTAL);
                GradientDrawable track = new GradientDrawable();
                track.setColor(Color.parseColor("#2A3566"));
                track.setCornerRadius(dp(2));
                prog.setBackground(track);
                View fill = new View(LivePlayerActivity.this);
                GradientDrawable fillBg = new GradientDrawable();
                fillBg.setColor(ACCENT);
                fillBg.setCornerRadius(dp(2));
                fill.setBackground(fillBg);
                prog.addView(fill, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 0));
                prog.addView(new View(LivePlayerActivity.this), new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1000));
                LinearLayout.LayoutParams progLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3));
                progLp.topMargin = dp(4);
                texts.addView(prog, progLp);
                TextView nextLine = text(11, Color.parseColor("#7F89AD"), false);
                texts.addView(nextLine);
                row.addView(num);
                row.addView(logo, new LinearLayout.LayoutParams(dp(56), dp(40)));
                row.addView(texts, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
            }
            Channel c = channels.get(position);
            TextView num = (TextView) row.getChildAt(0);
            ImageView logo = (ImageView) row.getChildAt(1);
            LinearLayout texts = (LinearLayout) row.getChildAt(2);
            TextView name = (TextView) texts.getChildAt(0);
            TextView now = (TextView) texts.getChildAt(1);
            num.setText(c.num);
            name.setText(c.name);
            name.setTextColor(position == index ? ACCENT : Color.WHITE);
            now.setText(c.now);
            now.setVisibility(c.now.isEmpty() ? View.GONE : View.VISIBLE);
            LinearLayout prog = (LinearLayout) texts.getChildAt(2);
            TextView nextLine = (TextView) texts.getChildAt(3);
            long at = System.currentTimeMillis();
            boolean running = c.nowEnd > c.nowStart && at >= c.nowStart && at < c.nowEnd;
            prog.setVisibility(running ? View.VISIBLE : View.GONE);
            if (running) {
                float done = Math.max(0, Math.min(1000, (int) (1000L * (at - c.nowStart) / (c.nowEnd - c.nowStart))));
                LinearLayout.LayoutParams a = (LinearLayout.LayoutParams) prog.getChildAt(0).getLayoutParams();
                LinearLayout.LayoutParams b = (LinearLayout.LayoutParams) prog.getChildAt(1).getLayoutParams();
                a.weight = done;
                b.weight = 1000 - done;
                prog.getChildAt(0).setLayoutParams(a);
                prog.getChildAt(1).setLayoutParams(b);
            }
            nextLine.setText(c.next.isEmpty() ? "" : "Next: " + c.next);
            nextLine.setVisibility(c.next.isEmpty() ? View.GONE : View.VISIBLE);
            logo.setImageDrawable(null);
            loadLogo(c.logo, logo);
            return row;
        }
    }

    // ---------- Remote ----------

    private final Runnable hideNumber = () -> { if (numberEntry != null && typedNumber.length() == 0) numberEntry.setVisibility(View.GONE); };

    /** Last / 0 / Previous: back to the channel watched before this one, with a short "Back to 4 ESPN" note. */
    private void goLastChannel() {
        if (lastIndex < 0 || lastIndex >= channels.size() || lastIndex == index) {
            numberEntry.setText("No earlier channel yet");
            numberEntry.setVisibility(View.VISIBLE);
            handler.removeCallbacks(hideNumber);
            handler.postDelayed(hideNumber, 1600);
            return;
        }
        Channel c = channels.get(lastIndex);
        numberEntry.setText("\u21BA  " + (c.num.isEmpty() ? "" : c.num + "  ") + c.name);
        numberEntry.setVisibility(View.VISIBLE);
        handler.removeCallbacks(hideNumber);
        handler.postDelayed(hideNumber, 1600);
        tune(lastIndex);
    }

    private final Runnable tuneTypedNumber = () -> {
        String n = typedNumber.toString();
        typedNumber.setLength(0);
        numberEntry.setVisibility(View.GONE);
        for (int i = 0; i < channels.size(); i++) {
            if (n.equals(channels.get(i).num)) { tune(i); return; }
        }
        // A lone 0 (no channel is numbered 0) is the usual "recall" key: back to the channel before this one.
        if (n.equals("0")) { goLastChannel(); return; }
        // No channel with that number: treat it as a position in the list.
        try {
            int pos = Integer.parseInt(n) - 1;
            if (pos >= 0 && pos < channels.size()) tune(pos);
        } catch (NumberFormatException ignored) {
            // Not a number.
        }
    };

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getAction() == KeyEvent.ACTION_DOWN) noteInput();
        // "Are you still there?" or "Live TV has stopped": its two buttons have the remote; Back goes back to the guide.
        if (askBox != null && askBox.getVisibility() == View.VISIBLE) {
            int k = event.getKeyCode();
            if (event.getAction() == KeyEvent.ACTION_DOWN && (k == KeyEvent.KEYCODE_BACK || k == KeyEvent.KEYCODE_ESCAPE)) { finishWithResult(); return true; }
            return super.dispatchKeyEvent(event);
        }
        // The screens (several channels at once) have the remote while they are up.
        if (multi != null) return multi.onKey(event) || super.dispatchKeyEvent(event);
        // Closing early (no channels): nothing on screen to steer.
        if (listPanel == null || event.getAction() != KeyEvent.ACTION_DOWN) return super.dispatchKeyEvent(event);
        int code = event.getKeyCode();
        // Holding OK shows or hides the stream information (the list that the first press opened closes again).
        if (event.isLongPress() && (code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER || code == KeyEvent.KEYCODE_NUMPAD_ENTER)) { if (listOpen()) hideList(); toggleStats(); return true; }
        if (listOpen()) {
            if (code == KeyEvent.KEYCODE_DPAD_LEFT && listView.hasFocus() && (listGroupsRow != null || listLastRow != null)) { (listGroupsRow != null ? listGroupsRow : listLastRow).requestFocus(); return true; }
            if (code == KeyEvent.KEYCODE_DPAD_LEFT && listGroupsRow != null && listGroupsRow.hasFocus()) { openGroups(); return true; }
            if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_DPAD_RIGHT || code == KeyEvent.KEYCODE_ESCAPE) {
                hideList();
                return true;
            }
            if (code == KeyEvent.KEYCODE_CHANNEL_UP) { tune(index + 1); return true; }
            if (code == KeyEvent.KEYCODE_CHANNEL_DOWN) { tune(index - 1); return true; }
            // The list wraps around: Down at the last channel goes to the first, Up at the first goes to the last (a fresh press, so holding the
            // key does not spin past the end). Last channel and Several screens are reached with Left.
            if ((code == KeyEvent.KEYCODE_DPAD_DOWN || code == KeyEvent.KEYCODE_DPAD_UP) && listView.hasFocus() && event.getRepeatCount() == 0) {
                int n = adapter.getCount(), pos = listView.getSelectedItemPosition();
                if (n > 1 && code == KeyEvent.KEYCODE_DPAD_DOWN && pos >= n - 1) { wrapList(0, "Back at the top"); return true; }
                if (n > 1 && code == KeyEvent.KEYCODE_DPAD_UP && pos <= 0) { wrapList(n - 1, "Last channel in the list"); return true; }
            }
            // From the Several screens button, Down goes back to the list.
            if (listCcRow != null && code == KeyEvent.KEYCODE_DPAD_DOWN && listCcRow.hasFocus()) { listView.requestFocus(); return true; }
            return super.dispatchKeyEvent(event); // the list handles up/down/OK
        }
        if (code >= KeyEvent.KEYCODE_0 && code <= KeyEvent.KEYCODE_9) {
            if (typedNumber.length() < 5) typedNumber.append((char) ('0' + code - KeyEvent.KEYCODE_0));
            String typed = typedNumber.toString(), match = null;
            for (Channel ch : channels) { if (typed.equals(ch.num)) { match = ch.name; break; } }
            numberEntry.setText(match == null ? typed : typed + "  " + match);
            numberEntry.setVisibility(View.VISIBLE);
            handler.removeCallbacks(hideNumber);
            handler.removeCallbacks(tuneTypedNumber);
            handler.postDelayed(tuneTypedNumber, 1500);
            return true;
        }
        // OK while a number is on screen: go there now instead of waiting.
        if (typedNumber.length() > 0 && (code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER || code == KeyEvent.KEYCODE_NUMPAD_ENTER)) {
            handler.removeCallbacks(tuneTypedNumber);
            tuneTypedNumber.run();
            return true;
        }
        switch (code) {
            case KeyEvent.KEYCODE_LAST_CHANNEL:
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS:
                if (event.getRepeatCount() == 0) goLastChannel();
                return true;
            case KeyEvent.KEYCODE_DPAD_UP:
            case KeyEvent.KEYCODE_CHANNEL_UP:
                if (event.getRepeatCount() == 0) tune(index + 1);
                return true;
            case KeyEvent.KEYCODE_DPAD_DOWN:
            case KeyEvent.KEYCODE_CHANNEL_DOWN:
                if (event.getRepeatCount() == 0) tune(index - 1);
                return true;
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_NUMPAD_ENTER:
                if (failed) { retryNow(); return true; }
                if (kids) { finishWithResult(); return true; } // Kids TV: OK brings the big channel tiles back
                showBanner();
                showList();
                return true;
            case KeyEvent.KEYCODE_DPAD_LEFT:
            case KeyEvent.KEYCODE_GUIDE:
            case KeyEvent.KEYCODE_MENU:
                if (kids) { finishWithResult(); return true; }
                showBanner();
                showList();
                return true;
            case KeyEvent.KEYCODE_DPAD_RIGHT:
            case KeyEvent.KEYCODE_INFO:
                // Right once shows what's on; right again while it shows saves the channel to Favorites.
                if (code == KeyEvent.KEYCODE_DPAD_RIGHT && event.getRepeatCount() == 0 && PlayerUi.isTv(this) && !kids
                        && System.currentTimeMillis() < rightArmedUntil) {
                    rightArmedUntil = 0;
                    toggleFavorite();
                    return true;
                }
                showBanner();
                // Only a Right press that showed the banner arms the second press (not Up/Down, OK, or the banner on its own).
                if (code == KeyEvent.KEYCODE_DPAD_RIGHT && PlayerUi.isTv(this)) rightArmedUntil = System.currentTimeMillis() + 4000;
                return true;
            case KeyEvent.KEYCODE_CAPTIONS:
                toggleCaptions();
                return true;
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
            case KeyEvent.KEYCODE_MEDIA_PAUSE:
            case KeyEvent.KEYCODE_MEDIA_PLAY:
                if (player == null) return true;
                if (player.isPlaying()) player.pause();
                else { player.seekToDefaultPosition(); player.play(); }
                showBanner();
                return true;
            default:
                return super.dispatchKeyEvent(event);
        }
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (askBox != null && askBox.getVisibility() == View.VISIBLE) { finishWithResult(); return; }
        if (multi != null) { exitMulti(index); return; }
        if (listPanel != null && listOpen()) { hideList(); return; }
        finishWithResult();
    }

    /** Groups (the channel list's first button): close the player and let the guide open its groups, as TiviMate's Left does. */
    private void openGroups() {
        wantGroups = true;
        finishWithResult();
    }

    private void finishWithResult() {
        // Free the video memory now, before the app's main screen comes back, rather than whenever
        // Android gets round to destroying this screen.
        releasePlayer();
        logoCache.evictAll();
        Intent result = new Intent();
        result.putExtra(RESULT_INDEX, index);
        result.putExtra(RESULT_STALLS, stalls);
        result.putExtra(RESULT_MINUTES, (int) ((System.currentTimeMillis() - openedAt) / 60000));
        result.putExtra(RESULT_BUFFER, bufferLevel);
        try {
            org.json.JSONArray seen = new org.json.JSONArray();
            for (int i : visited) seen.put(i);
            result.putExtra(RESULT_VISITED, seen.toString());
        } catch (Exception ignored) {
            // Just the last channel is remembered then.
        }
        try {
            JSONArray favs = new JSONArray();
            for (int i = 0; i < channels.size(); i++) {
                Channel c = channels.get(i);
                if (c.fav != c.favInitial) favs.put(new JSONObject().put("index", i).put("fav", c.fav));
            }
            if (favs.length() > 0) result.putExtra(RESULT_FAVS, favs.toString());
        } catch (Exception ignored) {
            // Favorites are saved on the next visit instead.
        }
        result.putExtra(RESULT_GROUPS, wantGroups);
        result.putExtra(RESULT_STARTS, starts);
        result.putExtra(RESULT_START_AVG, starts == 0 ? 0 : (int) (startSumMs / starts));
        result.putExtra(RESULT_START_MAX, (int) startMaxMs);
        result.putExtra(RESULT_START_SLOW, slowStarts);
        result.putExtra(RESULT_START_KBPS, (int) (lastBps / 1000));
        result.putExtra(RESULT_DIAG, videoNote);
        result.putExtra(RESULT_FAILED, failedChannels);
        result.putExtra(RESULT_FAILED_NAME, failedName);
        result.putExtra(RESULT_FAILED_CODE, failedCode);
        result.putExtra(RESULT_DEVICE_FAILED, deviceFailedName);
        setResult(RESULT_OK, result);
        finish();
    }

    // ---------- "Are you still there?" ----------
    // Live TV with no button pressed for the admin's hours (Admin -> Playback, 7 unless changed) asks, on every app. Nobody answering
    // within the admin's wait (a minute unless changed), or Stop watching, closes the stream: the provider connection is free again.
    private long askAfterMs = 7 * 3600000L, askWaitMs = 60000L, lastInputAt = System.currentTimeMillis();
    private FrameLayout askBox;
    private boolean askOpen, idleStopped;
    private int askLeft;
    private TextView askCount, askMsg;
    private final Runnable askCheck = new Runnable() {
        @Override public void run() {
            if (!askOpen && !idleStopped && !isFinishing() && player != null && System.currentTimeMillis() - lastInputAt >= askAfterMs) showAsk();
            handler.postDelayed(this, 60000);
        }
    };
    private final Runnable askTick = new Runnable() {
        @Override public void run() {
            if (!askOpen) return;
            askLeft--;
            if (askLeft <= 0) { stopIdle(); return; }
            paintAsk();
            handler.postDelayed(this, 1000);
        }
    };

    private void noteInput() { lastInputAt = System.currentTimeMillis(); }

    @Override
    public boolean dispatchTouchEvent(MotionEvent ev) {
        if (ev.getActionMasked() == MotionEvent.ACTION_DOWN) noteInput();
        return super.dispatchTouchEvent(ev);
    }

    private String channelName() { return channels.isEmpty() ? "Live TV" : channels.get(index).name; }

    private String askHoursText() { long h = askAfterMs / 3600000L; return h + (h == 1 ? " hour" : " hours"); }

    private void showAsk() {
        if (multi != null) exitMulti(index); // several screens: back to one first
        if (listOpen()) hideList();
        askOpen = true;
        askLeft = (int) (askWaitMs / 1000);
        buildIdleBox(true);
        handler.removeCallbacks(askTick);
        handler.postDelayed(askTick, 1000);
    }

    private void paintAsk() {
        if (askCount != null) askCount.setText((askLeft / 60) + ":" + String.format(java.util.Locale.US, "%02d", askLeft % 60));
        if (askMsg != null) askMsg.setText("You've been watching " + channelName() + " for " + askHoursText() + ". To save your connection, Live TV stops in "
                + askLeft + (askLeft == 1 ? " second" : " seconds") + " unless you're still watching.");
    }

    private void keepWatching() {
        askOpen = false;
        handler.removeCallbacks(askTick);
        noteInput();
        if (askBox != null) askBox.setVisibility(View.GONE);
        playerView.requestFocus();
    }

    /** Nobody answered, or Stop watching: close the stream (the provider connection is free again) and say so. */
    private void stopIdle() {
        askOpen = false;
        idleStopped = true;
        handler.removeCallbacks(askTick);
        handler.removeCallbacks(reportChannel);
        handler.removeCallbacks(heartbeat);
        if (reporter != null) reporter.stopped();
        releasePlayer();
        if (loader != null) loader.hide();
        if (status != null) status.setVisibility(View.GONE);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (playerView != null) playerView.setKeepScreenOn(false);
        buildIdleBox(false);
    }

    private void watchAgain() {
        idleStopped = false;
        noteInput();
        if (askBox != null) askBox.setVisibility(View.GONE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (playerView != null) playerView.setKeepScreenOn(true);
        if (player == null) buildPlayer();
        tune(index);
        playerView.requestFocus();
    }

    /** The box over the picture: asking (with the countdown), or saying Live TV has stopped. */
    private void buildIdleBox(boolean asking) {
        if (rootFrame == null) return;
        if (askBox == null) {
            askBox = new FrameLayout(this);
            askBox.setClickable(true); // a tap outside the buttons stays on the box
            rootFrame.addView(askBox, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        askBox.removeAllViews();
        askBox.setBackgroundColor(Color.parseColor(asking ? "#B803060F" : "#FF070C1C"));
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER_HORIZONTAL);
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(20));
        bg.setColor(asking ? Color.parseColor("#0E1530") : Color.TRANSPARENT);
        if (asking) bg.setStroke(dp(1), Color.parseColor("#2B3868"));
        panel.setBackground(bg);
        panel.setPadding(dp(30), dp(24), dp(30), dp(26));
        int width = Math.min(dp(560), getResources().getDisplayMetrics().widthPixels - dp(40));
        askCount = null;
        if (asking) {
            askCount = text(30, ACCENT, true);
            askCount.setGravity(Gravity.CENTER);
            panel.addView(askCount, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }
        TextView title = text(asking ? 26 : 28, Color.WHITE, true);
        title.setText(asking ? "Are you still there?" : "Live TV has stopped");
        title.setGravity(Gravity.CENTER);
        title.setPadding(0, dp(8), 0, dp(8));
        panel.addView(title, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        askMsg = text(16, Color.parseColor("#C3CBE8"), false);
        askMsg.setSingleLine(false);
        askMsg.setEllipsize(null);
        askMsg.setMaxLines(5);
        askMsg.setGravity(Gravity.CENTER);
        askMsg.setLineSpacing(0, 1.15f);
        if (!asking) askMsg.setText("Nobody answered, so " + channelName() + " was stopped to save your connection.");
        LinearLayout.LayoutParams msgLp = new LinearLayout.LayoutParams(width - dp(60), ViewGroup.LayoutParams.WRAP_CONTENT);
        msgLp.bottomMargin = dp(22);
        panel.addView(askMsg, msgLp);
        boolean tv = PlayerUi.isTv(this);
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(tv ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        row.setGravity(Gravity.CENTER);
        TextView yes = idleButton(asking ? "Yes, keep watching" : "Watch " + channelName() + " again", true, asking ? this::keepWatching : this::watchAgain);
        TextView no = idleButton(asking ? "Stop watching" : "TV guide", false, asking ? this::stopIdle : this::finishWithResult);
        LinearLayout.LayoutParams yesLp = new LinearLayout.LayoutParams(tv ? ViewGroup.LayoutParams.WRAP_CONTENT : ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        LinearLayout.LayoutParams noLp = new LinearLayout.LayoutParams(tv ? ViewGroup.LayoutParams.WRAP_CONTENT : ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        if (tv) noLp.leftMargin = dp(14); else noLp.topMargin = dp(10);
        row.addView(yes, yesLp);
        row.addView(no, noLp);
        panel.addView(row, new LinearLayout.LayoutParams(tv ? ViewGroup.LayoutParams.WRAP_CONTENT : width - dp(60), ViewGroup.LayoutParams.WRAP_CONTENT));
        askBox.addView(panel, new FrameLayout.LayoutParams(width, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        askBox.setVisibility(View.VISIBLE);
        askBox.bringToFront();
        if (asking) paintAsk();
        yes.requestFocus();
    }

    private TextView idleButton(String label, boolean primary, Runnable onClick) {
        TextView b = text(17, Color.WHITE, true);
        b.setText(label);
        b.setGravity(Gravity.CENTER);
        b.setPadding(dp(24), dp(13), dp(24), dp(13));
        b.setFocusable(true);
        b.setClickable(true);
        int fill = Color.parseColor(primary ? "#4F7BFF" : "#1B2549");
        GradientDrawable normal = new GradientDrawable();
        normal.setCornerRadius(dp(12));
        normal.setColor(fill);
        GradientDrawable lit = new GradientDrawable();
        lit.setCornerRadius(dp(12));
        lit.setColor(fill);
        lit.setStroke(dp(3), Color.WHITE);
        StateListDrawable sel = new StateListDrawable();
        sel.addState(new int[]{android.R.attr.state_focused}, lit);
        sel.addState(new int[]{android.R.attr.state_pressed}, lit);
        sel.addState(new int[]{}, normal);
        b.setBackground(sel);
        b.setOnClickListener(v -> onClick.run());
        return b;
    }

    // ---------- Lifecycle ----------

    @Override
    protected void onStart() {
        super.onStart();
        // Away for over a minute with the app lock on: close, and the app asks for the PIN.
        if (stopped && !isFinishing() && listPanel != null && MainActivity.lockDue()) { stopped = false; finishWithResult(); return; }
        if (stopped && !isFinishing() && listPanel != null) {
            // Coming back to live TV: start the channel again at "now" (someone is there: the hours start again).
            stopped = false;
            noteInput();
            handler.removeCallbacks(askCheck);
            handler.postDelayed(askCheck, 60000);
            if (idleStopped) return; // "Live TV has stopped" stays until the viewer picks
            buildPlayer();
            tune(index);
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        MainActivity.noteLeft();
        handler.removeCallbacks(reportChannel);
        handler.removeCallbacks(heartbeat);
        if (reporter != null) reporter.stopped();
        // Out of sight (Home button, another app): let go of the stream and its memory entirely.
        releasePlayer();
        stopped = true;
        handler.removeCallbacks(askCheck);
        // Asked and then sent away: that counts as no answer.
        if (askOpen) {
            askOpen = false;
            idleStopped = true;
            handler.removeCallbacks(askTick);
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            if (playerView != null) playerView.setKeepScreenOn(false);
            buildIdleBox(false);
        }
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        logoCache.evictAll();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemBars();
    }

    // ---------- The message on a broken channel (Aurora Guard 1.102.0) ----------
    // The server tested this channel itself and found a problem (and reported it to the TV provider): a message stays at the bottom
    // while the channel is on, until it plays again. The list comes with the player and is asked for again every minute; when this
    // channel's message goes because it plays again, "working again" shows for a few seconds.
    private final java.util.Map<String, String[]> notices = new java.util.HashMap<>();
    private final java.util.Set<String> noticesCleared = new java.util.HashSet<>();
    private LinearLayout noteBox;
    private TextView noteTitle, noteText, noteFoot, noteFixed;
    private String noteShown = "";

    private static String noteKey(String name) {
        return name == null ? "" : name.toLowerCase(java.util.Locale.ROOT).replaceAll("[^a-z0-9]+", "");
    }

    private void readNotices(JSONArray list) {
        notices.clear();
        if (list == null) return;
        for (int i = 0; i < list.length(); i++) {
            JSONObject n = list.optJSONObject(i);
            if (n == null || n.optString("key").isEmpty()) continue;
            long at = n.optLong("reportedAt", 0);
            String foot = at > 0 ? "Reported " + java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(new java.util.Date(at)) : "";
            notices.put(n.optString("key"), new String[] { n.optString("title"), n.optString("text"), foot });
        }
    }

    private void showNote() {
        if (rootFrame == null || channels.isEmpty()) return;
        Channel c = channels.get(index);
        String key = noteKey(c.name);
        String[] n = notices.get(key);
        if (n == null) {
            if (!noteShown.isEmpty() && noteShown.equals(key) && noticesCleared.contains(key)) showFixed(c.name);
            noteShown = "";
            if (noteBox != null) noteBox.setVisibility(View.GONE);
            return;
        }
        if (noteBox == null) buildNoteBox();
        noteTitle.setText(n[0]);
        noteText.setText(n[1]);
        String hint = PlayerUi.isTv(this) ? "Press Up or Down for another channel" : "";
        String foot = n[2].isEmpty() ? hint : hint.isEmpty() ? n[2] : n[2] + "  \u00b7  " + hint;
        noteFoot.setText(foot);
        noteFoot.setVisibility(foot.isEmpty() ? View.GONE : View.VISIBLE);
        noteShown = key;
        noteBox.setVisibility(View.VISIBLE);
        placeNote(banner != null && banner.getAlpha() > 0.5f);
    }

    /** Above the channel banner while it shows, at the bottom otherwise. */
    private void placeNote(boolean aboveBanner) {
        if (noteBox == null || banner == null) return;
        float up = aboveBanner ? -(banner.getHeight() + dp(8)) : 0f;
        noteBox.animate().translationY(up).setDuration(250).start();
    }

    private void buildNoteBox() {
        noteBox = new LinearLayout(this);
        noteBox.setOrientation(LinearLayout.HORIZONTAL);
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(18));
        bg.setColor(Color.parseColor("#ED0A1024"));
        bg.setStroke(dp(2), Color.parseColor("#8CFFC857"));
        noteBox.setBackground(bg);
        noteBox.setPadding(dp(18), dp(14), dp(20), dp(16));
        TextView icon = text(20, Color.parseColor("#201400"), true);
        icon.setText("!");
        icon.setGravity(Gravity.CENTER);
        GradientDrawable dot = new GradientDrawable();
        dot.setShape(GradientDrawable.OVAL);
        dot.setColor(Color.parseColor("#FFC857"));
        icon.setBackground(dot);
        LinearLayout.LayoutParams iconLp = new LinearLayout.LayoutParams(dp(34), dp(34));
        iconLp.rightMargin = dp(14);
        noteBox.addView(icon, iconLp);
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        noteTitle = text(20, Color.WHITE, true);
        noteText = text(15, Color.parseColor("#DFE4F5"), false);
        noteText.setSingleLine(false);
        noteText.setEllipsize(null);
        noteText.setMaxLines(4);
        noteText.setLineSpacing(0, 1.12f);
        noteFoot = text(13, Color.parseColor("#A4AED3"), false);
        col.addView(noteTitle, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        LinearLayout.LayoutParams textLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        textLp.topMargin = dp(3);
        col.addView(noteText, textLp);
        LinearLayout.LayoutParams footLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        footLp.topMargin = dp(6);
        col.addView(noteFoot, footLp);
        noteBox.addView(col, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        int width = Math.min(dp(900), getResources().getDisplayMetrics().widthPixels - dp(32));
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(width, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        lp.bottomMargin = dp(24);
        // Over the picture and the loader, under the banner, the channel list, the messages and "Are you still there?".
        rootFrame.addView(noteBox, Math.max(0, rootFrame.indexOfChild(loader) + 1), lp);
    }

    private void showFixed(String name) {
        if (rootFrame == null) return;
        if (noteFixed == null) {
            noteFixed = text(17, Color.WHITE, true);
            GradientDrawable bg = new GradientDrawable();
            bg.setCornerRadius(dp(30));
            bg.setColor(Color.parseColor("#F00A281E"));
            bg.setStroke(dp(2), Color.parseColor("#9946D369"));
            noteFixed.setBackground(bg);
            noteFixed.setPadding(dp(22), dp(10), dp(22), dp(10));
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
            lp.topMargin = dp(28);
            rootFrame.addView(noteFixed, lp);
        }
        noteFixed.setText(name + " is working again");
        noteFixed.setVisibility(View.VISIBLE);
        noteFixed.bringToFront();
        handler.removeCallbacks(hideFixed);
        handler.postDelayed(hideFixed, 6000);
    }

    private final Runnable hideFixed = () -> { if (noteFixed != null) noteFixed.setVisibility(View.GONE); };

    private final Runnable noteTick = new Runnable() {
        @Override
        public void run() {
            handler.postDelayed(this, 60000);
            if (guardUrl.isEmpty() || guardUser.isEmpty()) return;
            final String base = guardUrl.replaceAll("/+$", "");
            new Thread(() -> {
                try {
                    JSONObject j = new JSONObject(guardRequest("GET", base + "/live-notices?userId=" + java.net.URLEncoder.encode(guardUser, "UTF-8"), null));
                    final JSONArray list = j.optJSONArray("notices"), cleared = j.optJSONArray("cleared");
                    runOnUiThread(() -> {
                        if (isFinishing()) return;
                        readNotices(list);
                        noticesCleared.clear();
                        if (cleared != null) for (int i = 0; i < cleared.length(); i++) {
                            JSONObject x = cleared.optJSONObject(i);
                            if (x != null) noticesCleared.add(x.optString("key"));
                        }
                        showNote();
                    });
                } catch (Exception ignored) {
                    // An older Guard, or no answer: the message stays as it was.
                }
            }, "live-notices").start();
        }
    };

    @Override
    protected void onDestroy() {
        if (live == this) live = null;
        MainActivity.playersAlive--;
        handler.removeCallbacksAndMessages(null);
        logoLoader.shutdownNow();
        if (reporter != null) reporter.close();
        releasePlayer();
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

    private String versionName() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "1";
        }
    }
}
