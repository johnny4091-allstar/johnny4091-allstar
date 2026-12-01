package com.johnny4091.embyflix;

import android.app.ActivityManager;
import android.content.Context;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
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
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;
import androidx.media3.extractor.DefaultExtractorsFactory;
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory;
import androidx.media3.ui.PlayerView;

import java.util.ArrayList;
import java.util.List;

/**
 * Live TV, several channels at once (2 to 4). One screen, outlined in blue, has the sound; the others are muted. On a remote:
 * left and right move the sound between the screens, up and down change that screen's channel, OK takes it full screen, Menu
 * changes how many screens there are, Back returns to the single picture. On a phone, tap a screen to give it the sound and
 * tap it again to take it full screen.
 *
 * Every extra screen is another stream to download and decode, so the number offered depends on the device (see maxScreens),
 * and the screens that are not full size ask the stream for no more than standard definition.
 */
@OptIn(markerClass = UnstableApi.class)
final class MultiScreen extends FrameLayout {
    interface Host {
        /** The viewer chose a screen to watch full size (index into the channel list). */
        void onFull(int channelIndex);
        /** The viewer left the screens without choosing one. */
        void onClose();
    }

    private static final int ACCENT = Color.parseColor("#3DA5FF");

    private static final class Cell {
        int idx, tries;
        ExoPlayer player;
        PlayerView view;
        FrameLayout box;
        TextView label, sound, note;
    }

    private final List<LivePlayerActivity.Channel> channels;
    private final DefaultHttpDataSource.Factory http;
    private final boolean software;
    private final Host host;
    private final boolean tv;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final List<Cell> cells = new ArrayList<>();
    private final LinearLayout grid;
    private final TextView bar, hint;
    private int layout, focus;
    private boolean released;

    /** How many screens this device can play smoothly: older sticks and low-memory devices get two. */
    static int maxScreens(Context c) {
        ActivityManager am = (ActivityManager) c.getSystemService(Context.ACTIVITY_SERVICE);
        if (am != null && am.isLowRamDevice()) return 2;
        if (android.os.Build.VERSION.SDK_INT <= 25) return 2;
        int cores = Runtime.getRuntime().availableProcessors();
        if (cores < 6) return 2;
        if (cores < 8) return 3;
        return 4;
    }

    MultiScreen(Context c, List<LivePlayerActivity.Channel> channels, int start, DefaultHttpDataSource.Factory http,
                boolean software, Host host) {
        super(c);
        this.channels = channels;
        this.http = http;
        this.software = software;
        this.host = host;
        this.tv = PlayerUi.isTv(c);
        setBackgroundColor(Color.BLACK);
        setFocusable(false);

        LinearLayout column = new LinearLayout(c);
        column.setOrientation(LinearLayout.VERTICAL);
        bar = new TextView(c);
        bar.setTextColor(Color.WHITE);
        bar.setTextSize(15);
        bar.setPadding(dp(16), dp(8), dp(16), dp(8));
        bar.setBackgroundColor(Color.parseColor("#E6050A18"));
        column.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        grid = new LinearLayout(c);
        grid.setOrientation(LinearLayout.VERTICAL);
        grid.setPadding(dp(3), dp(3), dp(3), dp(3));
        if (!tv) { bar.setOnClickListener(v -> nextLayout()); bar.setClickable(true); }
        column.addView(grid, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        addView(column, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        hint = new TextView(c);
        hint.setTextColor(Color.parseColor("#CCFFFFFF"));
        hint.setTextSize(12);
        hint.setPadding(dp(12), dp(4), dp(12), dp(4));
        hint.setBackgroundColor(Color.parseColor("#99000000"));
        hint.setText(tv ? "◀ ▶ sound    ▲ ▼ channel    OK full screen    Menu screens    Back return"
                : "Tap a screen for sound, tap again for full screen");
        addView(hint, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL));

        layout = Math.min(2, maxScreens(c));
        for (int i = 0; i < layout; i++) addCell((start + i) % channels.size());
        arrange();
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    // ---------- screens ----------

    private void addCell(int idx) {
        Context c = getContext();
        final Cell cell = new Cell();
        cell.idx = idx;
        DefaultTrackSelector selector = new DefaultTrackSelector(c);
        // The screens are small: standard definition is plenty and keeps a weak device from choking.
        selector.setParameters(selector.buildUponParameters().setMaxVideoSizeSd());
        DefaultLoadControl load = new DefaultLoadControl.Builder()
                .setBufferDurationsMs(15000, 30000, 2500, 5000).build();
        cell.player = new ExoPlayer.Builder(c, Decoders.factory(c, software))
                .setTrackSelector(selector)
                .setLoadControl(load)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(new DefaultDataSource.Factory(c, http),
                        new DefaultExtractorsFactory().setTsExtractorFlags(DefaultTsPayloadReaderFactory.FLAG_ALLOW_NON_IDR_KEYFRAMES
                                | DefaultTsPayloadReaderFactory.FLAG_DETECT_ACCESS_UNITS)))
                .build();
        Decoders.keepVideoOnHardware(cell.player, selector); // a software video decoder is far too slow for several screens
        cell.view = new PlayerView(c);
        cell.view.setUseController(false);
        cell.view.setShowBuffering(PlayerView.SHOW_BUFFERING_NEVER);
        cell.view.setPlayer(cell.player);
        cell.view.setFocusable(false);
        cell.box = new FrameLayout(c);
        cell.box.setBackgroundColor(Color.parseColor("#05080F"));
        cell.box.addView(cell.view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        cell.label = badge(c, "#99000000", Color.WHITE);
        cell.box.addView(cell.label, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM | Gravity.START));
        cell.sound = badge(c, "#3DA5FF", Color.parseColor("#04101F"));
        cell.box.addView(cell.sound, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.END));
        cell.note = badge(c, "#99000000", Color.parseColor("#FF9A9A"));
        cell.note.setVisibility(View.GONE);
        cell.box.addView(cell.note, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        cell.box.setOnClickListener(v -> {
            int i = cells.indexOf(cell);
            if (i == focus) host.onFull(cells.get(i).idx);
            else setFocus(i);
        });
        cell.player.addListener(new Player.Listener() {
            @Override public void onPlayerError(PlaybackException error) {
                cell.note.setText("Would not play");
                cell.note.setVisibility(View.VISIBLE);
                // Try again a few times: a provider often refuses a second connection for a moment.
                if (cell.tries++ < 3 && !released) handler.postDelayed(() -> { if (!released && cells.contains(cell)) play(cell); }, 4000);
            }
            @Override public void onRenderedFirstFrame() { cell.tries = 0; cell.note.setVisibility(View.GONE); }
        });
        cells.add(cell);
        play(cell);
    }

    private TextView badge(Context c, String bg, int fg) {
        TextView t = new TextView(c);
        t.setTextColor(fg);
        t.setTextSize(13);
        t.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        t.setPadding(dp(10), dp(3), dp(10), dp(3));
        GradientDrawable g = new GradientDrawable();
        g.setColor(Color.parseColor(bg));
        g.setCornerRadius(dp(10));
        t.setBackground(g);
        t.setSingleLine(true);
        t.setEllipsize(android.text.TextUtils.TruncateAt.END);
        return t;
    }

    private void play(Cell cell) {
        LivePlayerActivity.Channel ch = channels.get(cell.idx);
        cell.label.setText((ch.num.isEmpty() ? "" : ch.num + "  ") + ch.name);
        cell.note.setVisibility(View.GONE);
        MediaItem.Builder item = new MediaItem.Builder().setUri(ch.url);
        if (ch.url.toLowerCase().contains(".m3u8")) item.setMimeType(MimeTypes.APPLICATION_M3U8);
        cell.player.setMediaItem(item.build());
        cell.player.prepare();
        cell.player.setPlayWhenReady(true);
        applyAudio();
    }

    private void applyAudio() {
        for (int i = 0; i < cells.size(); i++) {
            Cell cell = cells.get(i);
            boolean on = i == focus;
            cell.player.setVolume(on ? 1f : 0f);
            cell.sound.setText(on ? "🔊 Sound" : "");
            cell.sound.setVisibility(on ? View.VISIBLE : View.GONE);
            cell.box.setForeground(on ? strokeOnly() : null);
        }
        bar.setText(layout + " screens   ·   " + channelName(cells.get(focus).idx));
    }

    private android.graphics.drawable.Drawable strokeOnly() {
        GradientDrawable g = new GradientDrawable();
        g.setStroke(dp(4), ACCENT);
        g.setColor(Color.TRANSPARENT);
        return g;
    }

    private String channelName(int idx) {
        LivePlayerActivity.Channel ch = channels.get(idx);
        return (ch.num.isEmpty() ? "" : ch.num + "  ") + ch.name;
    }

    private void setFocus(int i) {
        if (i < 0 || i >= cells.size()) return;
        focus = i;
        applyAudio();
    }

    /** Puts the screens in rows and columns for the current layout, reusing the players that are already running. */
    private void arrange() {
        grid.removeAllViews();
        for (Cell cell : cells) if (cell.box.getParent() instanceof ViewGroup) ((ViewGroup) cell.box.getParent()).removeView(cell.box);
        if (layout == 2) {
            LinearLayout row = row();
            row.addView(cell(0), weighted(1, 1));
            row.addView(cell(1), weighted(1, 1));
            grid.addView(row, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        } else if (layout == 3) {
            LinearLayout row = row();
            row.addView(cell(0), weighted(2, 1));
            LinearLayout side = new LinearLayout(getContext());
            side.setOrientation(LinearLayout.VERTICAL);
            side.addView(cell(1), new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
            side.addView(cell(2), new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
            row.addView(side, weighted(1, 1));
            grid.addView(row, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        } else {
            for (int r = 0; r < 2; r++) {
                LinearLayout row = row();
                row.addView(cell(r * 2), weighted(1, 1));
                row.addView(cell(r * 2 + 1), weighted(1, 1));
                grid.addView(row, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
            }
        }
        applyAudio();
    }

    private LinearLayout row() {
        LinearLayout row = new LinearLayout(getContext());
        row.setOrientation(LinearLayout.HORIZONTAL);
        return row;
    }

    private View cell(int i) {
        return cells.get(i).box;
    }

    private LinearLayout.LayoutParams weighted(float w, float h) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, w);
        lp.setMargins(dp(1), dp(1), dp(1), dp(1));
        return lp;
    }

    /** Menu / the bar: 2, then 3, then 4 screens (as many as the device allows), then back to 2. */
    private void nextLayout() {
        int max = maxScreens(getContext());
        int target = layout >= max ? 2 : layout + 1;
        while (cells.size() > target) {
            Cell gone = cells.remove(cells.size() - 1);
            gone.player.release();
        }
        while (cells.size() < target) addCell((cells.get(cells.size() - 1).idx + 1) % channels.size());
        layout = target;
        if (focus >= cells.size()) focus = 0;
        arrange();
    }

    private void changeChannel(int delta) {
        Cell cell = cells.get(focus);
        cell.idx = (cell.idx + delta + channels.size()) % channels.size();
        cell.tries = 0;
        play(cell);
        applyAudio();
    }

    // ---------- remote ----------

    /** Returns true if the key was used. */
    boolean onKey(KeyEvent e) {
        if (e.getAction() != KeyEvent.ACTION_DOWN) {
            switch (e.getKeyCode()) { // keep key-up from reaching anything underneath
                case KeyEvent.KEYCODE_DPAD_LEFT: case KeyEvent.KEYCODE_DPAD_RIGHT: case KeyEvent.KEYCODE_DPAD_UP:
                case KeyEvent.KEYCODE_DPAD_DOWN: case KeyEvent.KEYCODE_DPAD_CENTER: case KeyEvent.KEYCODE_ENTER:
                case KeyEvent.KEYCODE_BACK: case KeyEvent.KEYCODE_MENU: case KeyEvent.KEYCODE_ESCAPE:
                case KeyEvent.KEYCODE_CHANNEL_UP: case KeyEvent.KEYCODE_CHANNEL_DOWN:
                    return true;
                default: return false;
            }
        }
        switch (e.getKeyCode()) {
            case KeyEvent.KEYCODE_DPAD_LEFT:
                setFocus((focus + cells.size() - 1) % cells.size());
                return true;
            case KeyEvent.KEYCODE_DPAD_RIGHT:
                setFocus((focus + 1) % cells.size());
                return true;
            case KeyEvent.KEYCODE_DPAD_UP:
            case KeyEvent.KEYCODE_CHANNEL_UP:
                if (e.getRepeatCount() == 0) changeChannel(1);
                return true;
            case KeyEvent.KEYCODE_DPAD_DOWN:
            case KeyEvent.KEYCODE_CHANNEL_DOWN:
                if (e.getRepeatCount() == 0) changeChannel(-1);
                return true;
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_NUMPAD_ENTER:
                if (e.getRepeatCount() == 0) host.onFull(cells.get(focus).idx);
                return true;
            case KeyEvent.KEYCODE_MENU:
            case KeyEvent.KEYCODE_GUIDE:
                if (e.getRepeatCount() == 0) nextLayout();
                return true;
            case KeyEvent.KEYCODE_BACK:
            case KeyEvent.KEYCODE_ESCAPE:
                host.onClose();
                return true;
            default:
                return false;
        }
    }

    /** Stops every stream and frees the decoders. */
    void release() {
        released = true;
        handler.removeCallbacksAndMessages(null);
        for (Cell cell : cells) {
            cell.view.setPlayer(null);
            cell.player.release();
        }
        cells.clear();
    }

    /** The channel the sound is on. */
    int soundChannel() { return cells.isEmpty() ? 0 : cells.get(focus).idx; }
}
