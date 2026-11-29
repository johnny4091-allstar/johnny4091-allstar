package com.johnny4091.embyflix;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;

/**
 * Radio that carries on with the screen off or the app in the background: a station plays in an ExoPlayer held by this service, with a
 * notification that pauses or stops it. The web page asks for it through MainActivity (radioPlay, radioPause, radioStop) and hears back
 * through window.auroraRadioEvent. A stream that sends song titles (most internet radio does) shows the title in the notification and in the app.
 */
@OptIn(markerClass = UnstableApi.class)
public class RadioService extends Service {
    static final String ACTION_PLAY = "com.johnny4091.embyflix.RADIO_PLAY", ACTION_PAUSE = "com.johnny4091.embyflix.RADIO_PAUSE",
            ACTION_RESUME = "com.johnny4091.embyflix.RADIO_RESUME", ACTION_STOP = "com.johnny4091.embyflix.RADIO_STOP";
    static final String EXTRA_URL = "url", EXTRA_NAME = "name";
    private static final String CHANNEL_ID = "aurora-radio";
    private static final int NOTE_ID = 4711;

    /** MainActivity listens here and passes the news on to the page. state: loading, playing, paused, error, stopped, meta. */
    interface Listener { void onRadio(String state, String title); }
    static volatile Listener listener;
    /** What the page can ask for when it comes back to the front: the last state and song title. */
    static volatile String lastState = "stopped", lastTitle = "";

    private ExoPlayer player;
    private String name = "Radio", title = "";

    private static void tell(String state, String title) {
        lastState = state; lastTitle = title == null ? "" : title;
        Listener l = listener;
        if (l != null) l.onRadio(state, lastTitle);
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_PLAY.equals(action)) {
            String url = intent.getStringExtra(EXTRA_URL);
            name = intent.getStringExtra(EXTRA_NAME);
            if (name == null || name.isEmpty()) name = "Radio";
            title = "";
            if (url == null || !url.startsWith("https://")) {
                // Started with startForegroundService, so Android wants startForeground within a few seconds even when there is nothing to play.
                showNotification(true);
                try { stopForeground(true); } catch (Exception ignored) { /* not in the foreground */ }
                tell("error", "");
                stopSelf();
                return START_NOT_STICKY;
            }
            showNotification(false);
            play(url);
        } else if (ACTION_PAUSE.equals(action)) {
            if (player != null) player.pause(); else idleOut();
        } else if (ACTION_RESUME.equals(action)) {
            if (player != null) player.play(); else idleOut();
        } else if (ACTION_STOP.equals(action)) {
            if (player == null) idleOut(); else stopRadio();
        }
        return START_NOT_STICKY;
    }

    /** A notification button pressed after Android had stopped the service: nothing to pause or resume. Answer the foreground start, then go. */
    private void idleOut() {
        showNotification(true);
        try { stopForeground(true); } catch (Exception ignored) { /* not in the foreground */ }
        tell("stopped", "");
        stopSelf();
    }

    private void play(String url) {
        releasePlayer();
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setUserAgent("Aurora Radio")
                .setAllowCrossProtocolRedirects(true)
                .setConnectTimeoutMs(15000)
                .setReadTimeoutMs(20000);
        DefaultLoadControl load = new DefaultLoadControl.Builder()
                .setBufferDurationsMs(10000, 30000, 2000, 4000)
                .setPrioritizeTimeOverSizeThresholds(true)
                .build();
        player = new ExoPlayer.Builder(this)
                .setLoadControl(load)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(new DefaultDataSource.Factory(this, http)))
                .setAudioAttributes(new androidx.media3.common.AudioAttributes.Builder()
                        .setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true) // pause for a call, play nicely with other apps
                .setHandleAudioBecomingNoisy(true) // headphones unplugged: pause
                .setWakeMode(C.WAKE_MODE_NETWORK)
                .build();
        player.addListener(new Player.Listener() {
            @Override
            public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_BUFFERING) tell("loading", title);
                else if (state == Player.STATE_READY) tell(player != null && player.getPlayWhenReady() ? "playing" : "paused", title);
                else if (state == Player.STATE_ENDED) tell("error", title);
            }

            @Override
            public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
                if (player == null) return;
                if (!playWhenReady) { tell("paused", title); showNotification(true); }
                else { showNotification(false); }
            }

            @Override
            public void onMediaMetadataChanged(MediaMetadata metadata) {
                CharSequence t = metadata.title;
                String s = t == null ? "" : t.toString().trim();
                if (s.equals(title)) return;
                title = s;
                showNotification(player != null && !player.getPlayWhenReady());
                tell("meta", title);
            }

            @Override
            public void onPlayerError(PlaybackException error) {
                tell("error", title);
                showNotification(true);
            }
        });
        player.setMediaItem(MediaItem.fromUri(url));
        player.prepare();
        player.setPlayWhenReady(true);
        tell("loading", "");
    }

    private void releasePlayer() {
        if (player == null) return;
        ExoPlayer p = player;
        player = null;
        p.release();
    }

    private void stopRadio() {
        releasePlayer();
        try { stopForeground(true); } catch (Exception ignored) { /* not in the foreground */ }
        tell("stopped", "");
        stopSelf();
    }

    private PendingIntent action(String action, int code) {
        Intent i = new Intent(this, RadioService.class).setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        return Build.VERSION.SDK_INT >= 26 ? PendingIntent.getForegroundService(this, code, i, flags) : PendingIntent.getService(this, code, i, flags);
    }

    private void showNotification(boolean paused) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) nm.createNotificationChannel(new NotificationChannel(CHANNEL_ID, "Radio", NotificationManager.IMPORTANCE_LOW));
        Intent open = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent tap = PendingIntent.getActivity(this, 0, open, flags);
        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? new Notification.Builder(this, CHANNEL_ID) : new Notification.Builder(this);
        b.setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle(name)
                .setContentText(title.isEmpty() ? (paused ? "Paused" : "Aurora Radio") : title)
                .setContentIntent(tap)
                .setOngoing(!paused)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_TRANSPORT);
        if (Build.VERSION.SDK_INT >= 23) {
            b.addAction(new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(this, paused ? android.R.drawable.ic_media_play : android.R.drawable.ic_media_pause),
                    paused ? "Play" : "Pause", action(paused ? ACTION_RESUME : ACTION_PAUSE, 1)).build());
            b.addAction(new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                    "Stop", action(ACTION_STOP, 2)).build());
        }
        Notification n = b.build();
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(NOTE_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            else startForeground(NOTE_ID, n);
        } catch (Exception e) {
            // A foreground service was not allowed to start (some Android versions, from the background): the radio still plays while the app is open.
        }
    }

    @Override
    public void onDestroy() {
        releasePlayer();
        tell("stopped", "");
        super.onDestroy();
    }
}
