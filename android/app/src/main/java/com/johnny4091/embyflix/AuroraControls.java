package com.johnny4091.embyflix;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.annotation.OptIn;
import androidx.core.graphics.PathParser;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.common.Tracks;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.ExoPlayer;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * The Aurora player's controls, drawn like the Basic player's (the web app's): Back and the title at the top, a big Play / Pause
 * in the middle with 10 seconds back and forward, the coloured progress bar with the time, then Captions, Audio, Quality and Speed.
 * While the Aurora loader shows (Starting..., Buffering...) only the top shows, so nothing covers the logo.
 */
@OptIn(markerClass = UnstableApi.class)
final class AuroraControls extends FrameLayout {
    interface Host {
        /** Leave the video. */
        void back();
        /** Play it again from here at this quality (the page asks the server for it). */
        void quality(long bitrate);
    }

    private static final long HIDE_MS = 4000;
    private static final long STEP_MS = 10000;
    private static final int INK = Color.parseColor("#04101F");
    private static final float[] SPEEDS = {0.5f, 0.75f, 1f, 1.25f, 1.5f, 2f};

    private final Host host;
    private final boolean tv;
    /** The web app's TV page is 1280 wide on a 960 dp screen: the TV draws its sizes a little smaller to match. */
    private final float k;
    private ExoPlayer player;
    private final LinearLayout top, bottom;
    private final LinearLayout middle;
    private final Shade bottomShade;
    private final Round back, back10, play, fwd10, volume;
    private final Bar bar;
    private final TextView title, remaining, clock, quality;
    private FrameLayout sheet;
    private boolean up, loading, upForLoading;
    private JSONArray qualities;
    private long qualityNow;

    AuroraControls(Context c, Host host, String titleText, JSONArray qualities, long qualityNow) {
        super(c);
        this.host = host;
        this.qualities = qualities;
        this.qualityNow = qualityNow;
        tv = PlayerUi.isTv(c);
        k = tv ? 0.8f : 1f;
        setClipChildren(false);
        setClipToPadding(false);
        setVisibility(GONE);
        setClickable(true);
        setOnClickListener(v -> hide()); // a tap on the picture (not a button) puts the controls away

        bottomShade = new Shade(c, false);
        addView(bottomShade, new LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        Shade topShade = new Shade(c, true);
        addView(topShade, new LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, u(118), Gravity.TOP));

        // Top: a round Back button and the title.
        top = new LinearLayout(c);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setPadding(u(28), u(19), u(28), u(19));
        back = new Round(c, Round.BACK, Round.RING);
        back.setContentDescription("Back");
        back.setOnClickListener(v -> host.back());
        top.addView(back, new LinearLayout.LayoutParams(u(46), u(46)));
        title = text(tv ? 19 : 20, Color.WHITE, true);
        title.setText(titleText);
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        tlp.leftMargin = u(16);
        top.addView(title, tlp);
        addView(top, new LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP));

        // Middle: 10 seconds back, Play / Pause, 10 seconds forward.
        boolean wide = getResources().getDisplayMetrics().widthPixels / getResources().getDisplayMetrics().density >= 700;
        int big = u(wide ? 92 : 72), side = u(wide ? 62 : 52), gap = u(wide ? 42 : 32);
        middle = new LinearLayout(c);
        middle.setOrientation(LinearLayout.HORIZONTAL);
        middle.setGravity(Gravity.CENTER);
        middle.setClipChildren(false);
        middle.setClipToPadding(false);
        back10 = new Round(c, Round.BACK10, Round.RING);
        back10.setContentDescription("Back 10 seconds");
        back10.setOnClickListener(v -> seekBy(-STEP_MS));
        play = new Round(c, Round.PLAY, Round.PRIMARY);
        play.setContentDescription("Play or pause");
        play.setOnClickListener(v -> togglePlay());
        fwd10 = new Round(c, Round.FWD10, Round.RING);
        fwd10.setContentDescription("Forward 10 seconds");
        fwd10.setOnClickListener(v -> seekBy(STEP_MS));
        middle.addView(back10, new LinearLayout.LayoutParams(side, side));
        LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(big, big);
        plp.leftMargin = gap;
        plp.rightMargin = gap;
        middle.addView(play, plp);
        middle.addView(fwd10, new LinearLayout.LayoutParams(side, side));
        addView(middle, new LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));

        // Bottom: the progress bar with the time left, then the sound, the time and the labelled buttons.
        bottom = new LinearLayout(c);
        bottom.setOrientation(LinearLayout.VERTICAL);
        bottom.setClipChildren(false);
        bottom.setClipToPadding(false);
        LinearLayout seekRow = new LinearLayout(c);
        seekRow.setOrientation(LinearLayout.HORIZONTAL);
        seekRow.setGravity(Gravity.CENTER_VERTICAL);
        seekRow.setPadding(u(28), 0, u(28), 0);
        seekRow.setClipChildren(false);
        seekRow.setClipToPadding(false);
        bar = new Bar(c);
        bar.setContentDescription("Seek");
        seekRow.addView(bar, new LinearLayout.LayoutParams(0, u(30), 1f));
        remaining = text(tv ? 13 : 14, Color.parseColor("#DDDDDD"), false);
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rlp.leftMargin = u(16);
        seekRow.addView(remaining, rlp);
        bottom.addView(seekRow, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LinearLayout row = new LinearLayout(c);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(u(28), u(13), u(28), u(24));
        row.setClipChildren(false);
        row.setClipToPadding(false);
        volume = new Round(c, Round.VOLUME, Round.PLAIN);
        volume.setContentDescription("Sound on or off");
        volume.setOnClickListener(v -> {
            if (player == null) return;
            player.setVolume(player.getVolume() == 0f ? 1f : 0f);
            poke();
            refresh();
        });
        row.addView(volume, new LinearLayout.LayoutParams(u(44), u(44)));
        clock = text(tv ? 13 : 14, Color.parseColor("#DDDDDD"), false);
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        clp.leftMargin = u(10);
        clp.rightMargin = u(10);
        row.addView(clock, clp);
        TextView captions = pill("Captions", true);
        captions.setOnClickListener(v -> openCaptions());
        TextView audio = pill("Audio", false);
        audio.setOnClickListener(v -> openAudio());
        quality = pill("Quality", false);
        quality.setOnClickListener(v -> openQuality());
        if (qualities == null || qualities.length() < 2) quality.setVisibility(GONE);
        TextView speed = pill("Speed", false);
        speed.setOnClickListener(v -> openSpeed());
        for (TextView p : new TextView[]{captions, audio, quality, speed}) {
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, u(40));
            lp.leftMargin = u(9);
            row.addView(p, lp);
        }
        HorizontalScrollView rowScroll = new HorizontalScrollView(c);
        rowScroll.setHorizontalScrollBarEnabled(false);
        rowScroll.setClipChildren(false);
        rowScroll.setClipToPadding(false);
        rowScroll.addView(row);
        bottom.addView(rowScroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        addView(bottom, new LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM));

        // The remote: across the middle, down to the bar, down again to the buttons; up from the middle reaches Back.
        for (View v : new View[]{back, back10, play, fwd10, bar, volume, captions, audio, quality, speed}) v.setId(View.generateViewId());
        play.setNextFocusLeftId(back10.getId());
        play.setNextFocusRightId(fwd10.getId());
        for (View v : new View[]{back10, play, fwd10}) { v.setNextFocusDownId(bar.getId()); v.setNextFocusUpId(back.getId()); }
        back.setNextFocusDownId(play.getId());
        bar.setNextFocusUpId(play.getId());
        bar.setNextFocusDownId(captions.getId());
        for (View v : new View[]{volume, captions, audio, quality, speed}) v.setNextFocusUpId(bar.getId());
    }

    // ---------- Showing and hiding ----------

    void setPlayer(ExoPlayer p) {
        player = p;
        if (p != null) p.addListener(new Player.Listener() {
            @Override public void onIsPlayingChanged(boolean isPlaying) { refresh(); if (up) poke(); }
            @Override public void onPlaybackStateChanged(int state) { refresh(); }
        });
        refresh();
    }

    void setTitle(String t) { title.setText(t); }

    /** Controls (not just the top while loading) are showing: the remote moves between them. */
    boolean isUp() { return up && !loading; }

    boolean sheetOpen() { return sheet != null; }

    void toggle() { if (isUp()) hide(); else show(); }

    void show() {
        removeCallbacks(hideTask);
        if (!up) {
            up = true;
            animate().cancel();
            setAlpha(0f);
            setVisibility(VISIBLE);
            animate().alpha(1f).setDuration(160).start();
        }
        upForLoading = false;
        refresh();
        removeCallbacks(tick);
        post(tick);
        if (!loading && tv && findFocus() == null) play.requestFocus();
        poke();
    }

    void hide() {
        if (loading || sheet != null) return;
        hideNow();
    }

    private void hideNow() {
        removeCallbacks(hideTask);
        removeCallbacks(tick);
        if (!up) return;
        up = false;
        upForLoading = false;
        View f = findFocus();
        if (f != null) f.clearFocus();
        animate().cancel();
        animate().alpha(0f).setDuration(200).withEndAction(() -> { if (!up) setVisibility(GONE); }).start();
    }

    /** Someone did something: the controls stay up another few seconds (not at all while paused). */
    void poke() {
        removeCallbacks(hideTask);
        if (up && !loading && sheet == null && player != null && player.getPlayWhenReady() && !bar.dragging) postDelayed(hideTask, HIDE_MS);
    }

    private final Runnable hideTask = this::hide;

    /** The Aurora loader is showing (Starting..., Buffering...): only Back and the title, so nothing covers the logo. */
    void setLoading(boolean on) {
        if (loading == on) return;
        loading = on;
        middle.setVisibility(on ? GONE : VISIBLE);
        bottom.setVisibility(on ? GONE : VISIBLE);
        bottomShade.setVisibility(on ? GONE : VISIBLE);
        if (on) {
            removeCallbacks(hideTask);
            View f = findFocus();
            if (f != null && f != back) f.clearFocus();
            if (!up) {
                up = true;
                upForLoading = true;
                animate().cancel();
                setAlpha(1f);
                setVisibility(VISIBLE);
            }
        } else if (upForLoading) {
            hideNow();
        } else if (up) {
            if (tv && findFocus() == null) play.requestFocus();
            poke();
        }
    }

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (!up) return;
            refresh();
            postDelayed(this, 500);
        }
    };

    private void refresh() {
        if (player == null) return;
        boolean playing = player.getPlayWhenReady() && player.getPlaybackState() != Player.STATE_ENDED;
        play.setKind(playing ? Round.PAUSE : Round.PLAY);
        volume.setKind(player.getVolume() == 0f ? Round.MUTED : Round.VOLUME);
        long dur = player.getDuration(), pos = bar.dragging ? bar.dragMs(dur) : Math.max(0, player.getCurrentPosition());
        if (dur == C.TIME_UNSET || dur <= 0) {
            bar.set(0f);
            remaining.setText("");
            clock.setText(fmt(pos));
            return;
        }
        if (!bar.dragging) bar.set(Math.min(1f, pos / (float) dur));
        remaining.setText("-" + fmt(Math.max(0, dur - pos)));
        clock.setText(fmt(pos) + " / " + fmt(dur));
    }

    private void togglePlay() {
        if (player == null) return;
        if (player.getPlaybackState() == Player.STATE_ENDED) player.seekTo(0);
        player.setPlayWhenReady(!player.getPlayWhenReady());
        refresh();
        poke();
    }

    private void seekBy(long ms) {
        if (player == null) return;
        long dur = player.getDuration(), to = Math.max(0, player.getCurrentPosition() + ms);
        if (dur != C.TIME_UNSET && dur > 0) to = Math.min(to, Math.max(0, dur - 1000));
        player.seekTo(to);
        refresh();
        poke();
    }

    static String fmt(long ms) {
        long s = Math.max(0, ms / 1000), h = s / 3600, m = (s % 3600) / 60, sec = s % 60;
        return h > 0 ? String.format(Locale.US, "%d:%02d:%02d", h, m, sec) : String.format(Locale.US, "%d:%02d", m, sec);
    }

    // ---------- Captions, Audio, Quality, Speed ----------

    private static final class Option {
        final String label;
        final boolean selected;
        final Runnable pick;
        Option(String label, boolean selected, Runnable pick) { this.label = label; this.selected = selected; this.pick = pick; }
    }

    private void openCaptions() {
        if (player == null) return;
        List<Option> list = new ArrayList<>();
        boolean any = false;
        int n = 0;
        for (Tracks.Group g : player.getCurrentTracks().getGroups()) {
            if (g.getType() != C.TRACK_TYPE_TEXT) continue;
            for (int i = 0; i < g.length; i++) {
                if (!g.isTrackSupported(i)) continue;
                n++;
                boolean on = g.isTrackSelected(i);
                any |= on;
                final Tracks.Group group = g;
                final int index = i;
                list.add(new Option(trackLabel(g.getTrackFormat(i), "Subtitles " + n, false), on, () -> {
                    TrackSelectionParameters p = player.getTrackSelectionParameters().buildUpon()
                            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
                            .setOverrideForType(new TrackSelectionOverride(group.getMediaTrackGroup(), index))
                            .build();
                    player.setTrackSelectionParameters(p);
                }));
            }
        }
        list.add(0, new Option("Off", !any, () -> player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
                .clearOverridesOfType(C.TRACK_TYPE_TEXT).setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build())));
        openSheet("Captions", list, list.size() == 1 ? "This video has no subtitles." : null);
    }

    private void openAudio() {
        if (player == null) return;
        List<Option> list = new ArrayList<>();
        int n = 0;
        for (Tracks.Group g : player.getCurrentTracks().getGroups()) {
            if (g.getType() != C.TRACK_TYPE_AUDIO) continue;
            for (int i = 0; i < g.length; i++) {
                if (!g.isTrackSupported(i)) continue;
                n++;
                final Tracks.Group group = g;
                final int index = i;
                list.add(new Option(trackLabel(g.getTrackFormat(i), "Track " + n, true), g.isTrackSelected(i), () ->
                        player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
                                .setOverrideForType(new TrackSelectionOverride(group.getMediaTrackGroup(), index)).build())));
            }
        }
        openSheet("Audio", list, list.isEmpty() ? "No other sound tracks in this video." : null);
    }

    private void openQuality() {
        if (qualities == null) return;
        List<Option> list = new ArrayList<>();
        for (int i = 0; i < qualities.length(); i++) {
            JSONObject q = qualities.optJSONObject(i);
            if (q == null) continue;
            final long bitrate = q.optLong("bitrate");
            list.add(new Option(q.optString("label"), bitrate == qualityNow, () -> {
                if (bitrate != qualityNow) host.quality(bitrate);
            }));
        }
        openSheet("Quality", list, "Changing it starts the video again from here.");
    }

    private void openSpeed() {
        if (player == null) return;
        List<Option> list = new ArrayList<>();
        float now = player.getPlaybackParameters().speed;
        for (float s : SPEEDS) {
            String label = s == 1f ? "Normal" : (s == (int) s ? String.valueOf((int) s) : String.valueOf(s)) + "x";
            list.add(new Option(label, Math.abs(now - s) < 0.01f, () -> player.setPlaybackParameters(new PlaybackParameters(s))));
        }
        openSheet("Speed", list, null);
    }

    private static String trackLabel(Format f, String fallback, boolean audio) {
        String name = f.label;
        if (TextUtils.isEmpty(name) && !TextUtils.isEmpty(f.language) && !"und".equals(f.language)) {
            String lang = new Locale(f.language).getDisplayLanguage();
            name = TextUtils.isEmpty(lang) ? f.language : lang;
        }
        if (TextUtils.isEmpty(name)) name = fallback;
        if (audio && f.channelCount > 0) {
            String ch = f.channelCount == 1 ? "Mono" : f.channelCount == 2 ? "Stereo" : f.channelCount == 6 ? "5.1" : f.channelCount == 8 ? "7.1" : f.channelCount + " channels";
            if (!name.contains(ch)) name += "  ·  " + ch;
        }
        if (!audio && (f.selectionFlags & C.SELECTION_FLAG_FORCED) != 0) name += " (forced)";
        return name;
    }

    /** A sheet on the right with the choices, so the film stays in view. */
    private void openSheet(String heading, List<Option> options, String note) {
        closeSheet();
        removeCallbacks(hideTask);
        Context c = getContext();
        FrameLayout s = new FrameLayout(c);
        s.setClickable(true);
        s.setOnClickListener(v -> closeSheet()); // a tap beside the sheet closes it
        LinearLayout panel = new LinearLayout(c);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setClickable(true);
        panel.setPadding(u(18), u(18), u(18), u(18));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#F0101838"));
        bg.setStroke(Math.max(1, u(1)), Color.parseColor("#2E3A70"));
        bg.setCornerRadius(u(28));
        panel.setBackground(bg);
        TextView h = text(tv ? 17 : 18, Color.WHITE, true);
        h.setText(heading);
        h.setPadding(u(6), 0, 0, u(12));
        panel.addView(h);
        LinearLayout list = new LinearLayout(c);
        list.setOrientation(LinearLayout.VERTICAL);
        View first = null, chosen = null;
        for (Option o : options) {
            TextView row = text(15, Color.parseColor("#E3E8FF"), o.selected);
            row.setText(o.selected ? "\u2713  " + o.label : o.label);
            if (o.selected) row.setTextColor(Color.WHITE);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setMinHeight(u(54));
            row.setPadding(u(16), 0, u(16), 0);
            row.setFocusable(true);
            row.setClickable(true);
            row.setBackground(rowBackground(o.selected));
            row.setOnClickListener(v -> { o.pick.run(); closeSheet(); poke(); });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.bottomMargin = u(6);
            list.addView(row, lp);
            if (first == null) first = row;
            if (o.selected) chosen = row;
        }
        ScrollView scroll = new ScrollView(c);
        scroll.addView(list);
        panel.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        if (note != null) {
            TextView t = text(13, Color.parseColor("#AEB8DC"), false);
            t.setSingleLine(false);
            t.setText(note);
            t.setPadding(u(6), u(10), u(6), 0);
            panel.addView(t);
        }
        int w = Math.min(u(400), getResources().getDisplayMetrics().widthPixels - u(48));
        LayoutParams plp = new LayoutParams(w, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.END);
        plp.setMargins(u(24), u(24), u(24), u(24));
        s.addView(panel, plp);
        addView(s, new LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        sheet = s;
        View focus = chosen != null ? chosen : first;
        if (focus != null) focus.requestFocus();
    }

    /** Closes the Captions / Audio / Quality / Speed sheet, if one is open. */
    boolean closeSheet() {
        if (sheet == null) return false;
        removeView(sheet);
        sheet = null;
        if (tv && up && !loading) play.requestFocus();
        poke();
        return true;
    }

    private StateListDrawable rowBackground(boolean selected) {
        GradientDrawable off = new GradientDrawable();
        off.setCornerRadius(u(16));
        off.setColor(selected ? Color.parseColor("#384F7BFF") : Color.TRANSPARENT);
        if (selected) off.setStroke(Math.max(1, u(1)), Color.parseColor("#8C7A98FF"));
        GradientDrawable on = new GradientDrawable();
        on.setCornerRadius(u(16));
        on.setColor(selected ? Color.parseColor("#384F7BFF") : Color.parseColor("#1AFFFFFF"));
        on.setStroke(u(2), Color.WHITE);
        StateListDrawable d = new StateListDrawable();
        d.addState(new int[]{android.R.attr.state_focused}, on);
        d.addState(new int[]{android.R.attr.state_pressed}, on);
        d.addState(new int[]{}, off);
        return d;
    }

    // ---------- Pieces ----------

    private int u(float v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v * k, getResources().getDisplayMetrics()));
    }

    private TextView text(float sp, int color, boolean bold) {
        TextView t = new TextView(getContext());
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setSingleLine(true);
        t.setEllipsize(TextUtils.TruncateAt.END);
        return t;
    }

    /** A labelled round-ended button (Captions, Audio, Quality, Speed): white with dark words when the remote is on it. */
    private TextView pill(String label, boolean ccIcon) {
        TextView b = text(tv ? 13 : 14, Color.WHITE, true);
        b.setText(label);
        b.setGravity(Gravity.CENTER);
        b.setPadding(u(16), 0, u(16), 0);
        b.setFocusable(true);
        b.setClickable(true);
        b.setContentDescription(label);
        b.setTextColor(new ColorStateList(new int[][]{{android.R.attr.state_focused}, {}}, new int[]{INK, Color.WHITE}));
        GradientDrawable off = new GradientDrawable();
        off.setCornerRadius(u(20));
        off.setColor(Color.parseColor("#8C060A18"));
        off.setStroke(Math.max(1, u(1)), Color.parseColor("#33FFFFFF"));
        GradientDrawable on = new GradientDrawable();
        on.setCornerRadius(u(20));
        on.setColor(Color.WHITE);
        GradientDrawable pressed = new GradientDrawable();
        pressed.setCornerRadius(u(20));
        pressed.setColor(Color.parseColor("#40FFFFFF"));
        pressed.setStroke(Math.max(1, u(1)), Color.parseColor("#66FFFFFF"));
        StateListDrawable d = new StateListDrawable();
        d.addState(new int[]{android.R.attr.state_focused}, on);
        d.addState(new int[]{android.R.attr.state_pressed}, pressed);
        d.addState(new int[]{}, off);
        b.setBackground(d);
        if (ccIcon) {
            b.setCompoundDrawablesRelative(new IconDrawable(Round.path(Round.CC), u(18), b.getTextColors()), null, null, null);
            b.setCompoundDrawablePadding(u(8));
        }
        return b;
    }

    /** The darkening behind the controls: a band under the top, and from the middle of the screen down. */
    private static final class Shade extends View {
        private final boolean top;
        private final Paint paint = new Paint();

        Shade(Context c, boolean top) {
            super(c);
            this.top = top;
        }

        @Override protected void onSizeChanged(int w, int h, int ow, int oh) {
            paint.setShader(top
                    ? new LinearGradient(0, 0, 0, h, Color.parseColor("#C7040714"), Color.TRANSPARENT, Shader.TileMode.CLAMP)
                    : new LinearGradient(0, 0, 0, h, new int[]{Color.TRANSPARENT, Color.TRANSPARENT, Color.parseColor("#EB040714")},
                    new float[]{0f, 0.52f, 1f}, Shader.TileMode.CLAMP));
        }

        @Override protected void onDraw(Canvas canvas) {
            canvas.drawRect(0, 0, getWidth(), getHeight(), paint);
        }
    }

    /** A small icon (the CC on Captions) that follows the button's text colour. */
    private static final class IconDrawable extends android.graphics.drawable.Drawable {
        private final Path path;
        private final int size;
        private final ColorStateList colors;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

        IconDrawable(Path path, int size, ColorStateList colors) {
            this.path = path;
            this.size = size;
            this.colors = colors;
            setBounds(0, 0, size, size);
        }

        @Override public boolean isStateful() { return true; }
        @Override protected boolean onStateChange(int[] state) { invalidateSelf(); return true; }
        @Override public int getIntrinsicWidth() { return size; }
        @Override public int getIntrinsicHeight() { return size; }

        @Override public void draw(Canvas canvas) {
            paint.setColor(colors.getColorForState(getState(), Color.WHITE));
            canvas.save();
            canvas.translate(getBounds().left, getBounds().top);
            canvas.scale(getBounds().width() / 24f, getBounds().height() / 24f);
            canvas.drawPath(path, paint);
            canvas.restore();
        }

        @Override public void setAlpha(int alpha) { paint.setAlpha(alpha); }
        @Override public void setColorFilter(android.graphics.ColorFilter cf) { paint.setColorFilter(cf); }
        @Override public int getOpacity() { return android.graphics.PixelFormat.TRANSLUCENT; }
    }

    /** A round button: the big gradient Play / Pause, a ringed one (Back, 10 seconds), or a plain one (the sound). */
    static final class Round extends View {
        static final int PLAY = 0, PAUSE = 1, BACK10 = 2, FWD10 = 3, BACK = 4, VOLUME = 5, MUTED = 6, CC = 7;
        static final int PRIMARY = 0, RING = 1, PLAIN = 2;
        private static final String[] PATHS = {
                "M6 4v16a1 1 0 0 0 1.52.85l13-8a1 1 0 0 0 0-1.7l-13-8A1 1 0 0 0 6 4Z",
                "M6 4h4v16H6zM14 4h4v16h-4z",
                "M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8Z",
                "M12 5V1l5 5-5 5V7a6 6 0 1 0 6 6h2a8 8 0 1 1-8-8Z",
                "M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2Z",
                "M3 9v6h4l5 5V4L7 9H3Zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4ZM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6Z",
                "M3 9v6h4l5 5V4L7 9H3Zm13.6 3 2.7-2.7-1.4-1.4-2.7 2.7-2.7-2.7-1.4 1.4 2.7 2.7-2.7 2.7 1.4 1.4 2.7-2.7 2.7 2.7 1.4-1.4-2.7-2.7Z",
                "M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2Zm-8 7H9.5v-.5h-2v3h2V13H11v1a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1Zm7 0h-1.5v-.5h-2v3h2V13H18v1a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1Z",
        };
        private static final Path[] CACHE = new Path[PATHS.length];

        static Path path(int kind) {
            if (CACHE[kind] == null) {
                Path p;
                try { p = PathParser.createPathFromPathData(PATHS[kind]); } catch (RuntimeException e) { p = new Path(); }
                CACHE[kind] = p;
            }
            return CACHE[kind];
        }

        private int kind;
        private final int style;
        private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG), stroke = new Paint(Paint.ANTI_ALIAS_FLAG),
                icon = new Paint(Paint.ANTI_ALIAS_FLAG), glow = new Paint(Paint.ANTI_ALIAS_FLAG), ring = new Paint(Paint.ANTI_ALIAS_FLAG),
                tint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Matrix matrix = new Matrix();
        private final Path drawn = new Path();
        private boolean pressed;

        Round(Context c, int kind, int style) {
            super(c);
            this.kind = kind;
            this.style = style;
            setFocusable(true);
            setClickable(true);
            float d = c.getResources().getDisplayMetrics().density;
            stroke.setStyle(Paint.Style.STROKE);
            stroke.setStrokeWidth(Math.max(1f, d));
            stroke.setColor(Color.parseColor("#38FFFFFF"));
            ring.setStyle(Paint.Style.STROKE);
            ring.setStrokeWidth(3.5f * d);
            ring.setColor(Color.WHITE);
            icon.setTextAlign(Paint.Align.CENTER);
            icon.setFakeBoldText(true);
        }

        void setKind(int k) {
            if (kind == k) return;
            kind = k;
            invalidate();
        }

        @Override protected void onSizeChanged(int w, int h, int ow, int oh) {
            float r = Math.min(w, h) / 2f;
            if (style == PRIMARY) {
                fill.setShader(new LinearGradient(0, 0, w, h, new int[]{Color.parseColor("#2AD4D0"), Color.parseColor("#4F7BFF"), Color.parseColor("#7A5CFF")},
                        new float[]{0f, 0.6f, 1f}, Shader.TileMode.CLAMP));
                glow.setShader(new RadialGradient(w / 2f, h / 2f, r * 1.75f, new int[]{Color.parseColor("#B04F7BFF"), Color.parseColor("#404F7BFF"), Color.TRANSPARENT},
                        new float[]{0.45f, 0.7f, 1f}, Shader.TileMode.CLAMP));
            }
        }

        @Override public boolean onTouchEvent(MotionEvent e) {
            if (e.getActionMasked() == MotionEvent.ACTION_DOWN) { pressed = true; invalidate(); }
            else if (e.getActionMasked() == MotionEvent.ACTION_UP || e.getActionMasked() == MotionEvent.ACTION_CANCEL) { pressed = false; invalidate(); }
            return super.onTouchEvent(e);
        }

        @Override protected void onFocusChanged(boolean gain, int direction, android.graphics.Rect previous) {
            super.onFocusChanged(gain, direction, previous);
            invalidate();
        }

        @Override protected void onDraw(Canvas canvas) {
            float w = getWidth(), h = getHeight(), cx = w / 2f, cy = h / 2f, r = Math.min(w, h) / 2f;
            float d = getResources().getDisplayMetrics().density;
            boolean focused = isFocused();
            int iconColor = Color.WHITE;
            float iconSize;
            if (style == PRIMARY) {
                canvas.drawCircle(cx, cy, r * 1.75f, glow);
                canvas.drawCircle(cx, cy, r, fill);
                if (pressed) { tint.setColor(Color.parseColor("#33FFFFFF")); canvas.drawCircle(cx, cy, r, tint); }
                iconColor = INK;
                iconSize = r * 2f * 36f / 92f;
            } else if (style == RING) {
                fill.setShader(null);
                fill.setColor(pressed ? Color.parseColor("#4DFFFFFF") : Color.parseColor("#80060A18"));
                canvas.drawCircle(cx, cy, r, fill);
                canvas.drawCircle(cx, cy, r - stroke.getStrokeWidth() / 2f, stroke);
                iconSize = r * 2f * (kind == BACK ? 24f / 46f : 30f / 62f);
            } else {
                fill.setShader(null);
                if (focused || pressed) {
                    fill.setColor(focused ? Color.WHITE : Color.parseColor("#26FFFFFF"));
                    canvas.drawCircle(cx, cy, r, fill);
                    if (focused) iconColor = INK;
                }
                iconSize = r * 2f * 28f / 44f;
            }
            if (focused && style != PLAIN) canvas.drawCircle(cx, cy, r + 5f * d, ring);
            // The icon, from the same drawings as the web player's.
            icon.setColor(iconColor);
            icon.setStyle(Paint.Style.FILL);
            float s = iconSize / 24f;
            matrix.reset();
            matrix.setScale(s, s);
            matrix.postTranslate(cx - iconSize / 2f, cy - iconSize / 2f);
            path(kind).transform(matrix, drawn);
            canvas.drawPath(drawn, icon);
            if (kind == BACK10 || kind == FWD10) {
                icon.setTextSize(7f * s);
                canvas.drawText("10", cx, cy - iconSize / 2f + 16.5f * s, icon);
            }
        }
    }

    /** The progress bar: a coloured line on a faint track with a glowing white knob. Drag it, or Left / Right with the remote. */
    private final class Bar extends View {
        private final Paint track = new Paint(Paint.ANTI_ALIAS_FLAG), done = new Paint(Paint.ANTI_ALIAS_FLAG),
                knob = new Paint(Paint.ANTI_ALIAS_FLAG), halo = new Paint(Paint.ANTI_ALIAS_FLAG), ring = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF rect = new RectF();
        private float value, dragValue;
        boolean dragging;

        Bar(Context c) {
            super(c);
            setFocusable(true);
            setClickable(true);
            track.setColor(Color.parseColor("#38FFFFFF"));
            knob.setColor(Color.WHITE);
            ring.setStyle(Paint.Style.STROKE);
            ring.setStrokeWidth(u(3));
            ring.setColor(Color.WHITE);
        }

        void set(float v) {
            if (Math.abs(v - value) < 0.0005f) return;
            value = v;
            invalidate();
        }

        long dragMs(long dur) { return dur > 0 && dur != C.TIME_UNSET ? (long) (dragValue * dur) : 0; }

        private float left() { return u(10); }
        private float right() { return getWidth() - u(10); }

        @Override protected void onDraw(Canvas canvas) {
            float cy = getHeight() / 2f, l = left(), r = right(), th = u(8);
            float v = dragging ? dragValue : value, x = l + (r - l) * Math.max(0f, Math.min(1f, v));
            rect.set(l, cy - th / 2f, r, cy + th / 2f);
            canvas.drawRoundRect(rect, th / 2f, th / 2f, track);
            if (x > l) {
                done.setShader(new LinearGradient(l, 0, Math.max(l + 1, x), 0, Color.parseColor("#2AD4D0"), Color.parseColor("#7A5CFF"), Shader.TileMode.CLAMP));
                rect.set(l, cy - th / 2f, x, cy + th / 2f);
                canvas.drawRoundRect(rect, th / 2f, th / 2f, done);
            }
            halo.setShader(new RadialGradient(x, cy, u(20), new int[]{Color.parseColor("#F22AD4D0"), Color.TRANSPARENT}, new float[]{0.45f, 1f}, Shader.TileMode.CLAMP));
            canvas.drawCircle(x, cy, u(20), halo);
            canvas.drawCircle(x, cy, u(10), knob);
            if (isFocused()) canvas.drawCircle(x, cy, u(16), ring);
        }

        @Override protected void onFocusChanged(boolean gain, int direction, android.graphics.Rect previous) {
            super.onFocusChanged(gain, direction, previous);
            invalidate();
        }

        @SuppressLint("ClickableViewAccessibility")
        @Override public boolean onTouchEvent(MotionEvent e) {
            if (player == null) return true;
            float l = left(), r = right(), v = Math.max(0f, Math.min(1f, (e.getX() - l) / Math.max(1f, r - l)));
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    getParent().requestDisallowInterceptTouchEvent(true);
                    dragging = true;
                    dragValue = v;
                    removeCallbacks(hideTask);
                    refresh();
                    invalidate();
                    return true;
                case MotionEvent.ACTION_MOVE:
                    dragValue = v;
                    refresh();
                    invalidate();
                    return true;
                case MotionEvent.ACTION_UP:
                    dragging = false;
                    long dur = player.getDuration();
                    if (dur != C.TIME_UNSET && dur > 0) { player.seekTo((long) (v * dur)); value = v; }
                    refresh();
                    invalidate();
                    poke();
                    return true;
                case MotionEvent.ACTION_CANCEL:
                    dragging = false;
                    invalidate();
                    poke();
                    return true;
                default:
                    return true;
            }
        }

        @Override public boolean onKeyDown(int code, KeyEvent e) {
            if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT) {
                seekBy(code == KeyEvent.KEYCODE_DPAD_LEFT ? -STEP_MS : STEP_MS);
                return true;
            }
            if (code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER) { togglePlay(); return true; }
            return super.onKeyDown(code, e);
        }
    }
}
