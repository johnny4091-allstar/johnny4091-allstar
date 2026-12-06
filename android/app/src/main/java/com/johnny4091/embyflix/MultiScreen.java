package com.johnny4091.embyflix;

import android.app.ActivityManager;
import android.content.Context;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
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
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;
import androidx.media3.extractor.DefaultExtractorsFactory;
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory;
import androidx.media3.ui.PlayerView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Live TV, several channels at once (2 to 4). One screen, outlined in blue, has the sound; the others are muted. On a remote:
 * left and right move the sound between the screens, up and down change that screen's channel, OK takes it full screen, hold OK
 * to pick another category and channel, Menu changes how many screens there are, Back returns to the single picture. On a phone,
 * tap a screen to give it the sound and tap it again to take it full screen; the category button at the top opens the picker.
 *
 * Every extra screen is another stream to download and decode, so the number offered depends on the device (see maxScreens),
 * and the screens that are not full size ask the stream for no more than standard definition.
 *
 * The picker lists the categories (asked of the page) and the channels in the chosen one. Choosing a channel from another
 * category makes that category the list the up and down keys step through; the screens already playing keep playing.
 */
@OptIn(markerClass = UnstableApi.class)
final class MultiScreen extends FrameLayout {
    interface Host {
        /** The viewer chose a screen to watch full size (index into the channel list). */
        void onFull(int channelIndex);
        /** The viewer left the screens without choosing one. */
        void onClose();
        /** The channel list is now another category's. */
        void onChannelsChanged(String groupName);
    }

    private static final int ACCENT = Color.parseColor("#3DA5FF");

    private static final class Cell {
        LivePlayerActivity.Channel ch;
        int tries;
        ExoPlayer player;
        PlayerView view;
        FrameLayout box;
        TextView label, sound, note;
    }

    /** The channel list the up and down keys step through. It is the player's own list, changed in place when the category changes. */
    private final List<LivePlayerActivity.Channel> channels;
    private final DefaultHttpDataSource.Factory http;
    private final boolean software;
    private final Host host;
    private final boolean tv;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final List<Cell> cells = new ArrayList<>();
    private final LinearLayout grid;
    private final TextView bar, catButton, hint;
    private int layout, focus;
    private boolean released;

    // The category and channel picker.
    private String catId = "", catName;
    private List<String[]> cats = null;
    private boolean catsAsked, pickerOpen, okHandled;
    private String pendingCat = "", pendingName = "", shownCatId = "", shownName = "";
    private List<LivePlayerActivity.Channel> shown = new ArrayList<>();
    private final FrameLayout pick;
    private final LinearLayout chipRow;
    private final ListView pickList;
    private final TextView pickTitle, pickStatus;
    private final BaseAdapter pickAdapter;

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
                boolean software, Host host, String group) {
        super(c);
        this.channels = channels;
        this.http = http;
        this.software = software;
        this.host = host;
        this.tv = PlayerUi.isTv(c);
        this.catName = group == null ? "" : group;
        setBackgroundColor(Color.BLACK);
        setFocusable(false);

        LinearLayout column = new LinearLayout(c);
        column.setOrientation(LinearLayout.VERTICAL);
        LinearLayout top = new LinearLayout(c);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setBackgroundColor(Color.parseColor("#E6050A18"));
        top.setPadding(dp(10), dp(6), dp(10), dp(6));
        catButton = new TextView(c);
        catButton.setTextColor(Color.parseColor("#04101F"));
        catButton.setTextSize(14);
        catButton.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        catButton.setPadding(dp(14), dp(6), dp(14), dp(6));
        catButton.setSingleLine(true);
        catButton.setEllipsize(android.text.TextUtils.TruncateAt.END);
        catButton.setMaxWidth(dp(240));
        GradientDrawable pill = new GradientDrawable();
        pill.setCornerRadius(dp(18));
        pill.setColor(ACCENT);
        catButton.setBackground(pill);
        if (!tv) { catButton.setClickable(true); catButton.setOnClickListener(v -> openPicker()); }
        top.addView(catButton, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        bar = new TextView(c);
        bar.setTextColor(Color.WHITE);
        bar.setTextSize(15);
        bar.setPadding(dp(12), dp(2), dp(6), dp(2));
        bar.setSingleLine(true);
        bar.setEllipsize(android.text.TextUtils.TruncateAt.END);
        top.addView(bar, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        column.addView(top, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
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
        hint.setText(tv ? "◀ ▶ sound    ▲ ▼ channel    OK full screen    Hold OK category    Menu screens    Back return"
                : "Tap a screen for sound, tap again for full screen");
        addView(hint, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL));

        // The picker, on top of everything.
        pick = new FrameLayout(c);
        pick.setBackgroundColor(Color.parseColor("#F2050A18"));
        pick.setVisibility(View.GONE);
        pick.setClickable(true);
        LinearLayout panel = new LinearLayout(c);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(16), dp(12), dp(16), dp(12));
        LinearLayout head = new LinearLayout(c);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        pickTitle = new TextView(c);
        pickTitle.setTextColor(Color.WHITE);
        pickTitle.setTextSize(17);
        pickTitle.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        head.addView(pickTitle, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        TextView close = chip("Close", false);
        close.setOnClickListener(v -> closePicker());
        head.addView(close);
        panel.addView(head, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        HorizontalScrollView scroller = new HorizontalScrollView(c);
        scroller.setHorizontalScrollBarEnabled(false);
        chipRow = new LinearLayout(c);
        chipRow.setOrientation(LinearLayout.HORIZONTAL);
        chipRow.setPadding(0, dp(8), 0, dp(8));
        scroller.addView(chipRow);
        panel.addView(scroller, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        pickStatus = new TextView(c);
        pickStatus.setTextColor(Color.parseColor("#9FB0E0"));
        pickStatus.setTextSize(14);
        pickStatus.setPadding(dp(4), dp(4), dp(4), dp(4));
        pickStatus.setVisibility(View.GONE);
        panel.addView(pickStatus, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        pickList = new ListView(c);
        pickList.setDivider(null);
        pickList.setSelector(new ColorDrawable(Color.parseColor("#33FFFFFF")));
        pickList.setFocusable(true);
        pickAdapter = new BaseAdapter() {
            @Override public int getCount() { return shown.size(); }
            @Override public Object getItem(int i) { return shown.get(i); }
            @Override public long getItemId(int i) { return i; }
            @Override public View getView(int i, View convert, ViewGroup parent) {
                TextView t = convert instanceof TextView ? (TextView) convert : new TextView(getContext());
                LivePlayerActivity.Channel ch = shown.get(i);
                t.setText((ch.num.isEmpty() ? "" : ch.num + "  ") + ch.name);
                t.setTextColor(Color.WHITE);
                t.setTextSize(16);
                t.setSingleLine(true);
                t.setEllipsize(android.text.TextUtils.TruncateAt.END);
                t.setPadding(dp(12), dp(11), dp(12), dp(11));
                return t;
            }
        };
        pickList.setAdapter(pickAdapter);
        pickList.setOnItemClickListener((p, v, pos, id) -> chooseChannel(pos));
        panel.addView(pickList, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        FrameLayout.LayoutParams plp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        pick.addView(panel, plp);
        addView(pick, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        layout = Math.min(2, maxScreens(c));
        for (int i = 0; i < layout; i++) addCell(channels.get((start + i) % channels.size()));
        arrange();
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    // ---------- screens ----------

    private void addCell(LivePlayerActivity.Channel channel) {
        Context c = getContext();
        final Cell cell = new Cell();
        cell.ch = channel;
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
                                | DefaultTsPayloadReaderFactory.FLAG_DETECT_ACCESS_UNITS)).setDrmSessionManagerProvider(LiveDrm.provider(http)))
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
            if (i == focus) host.onFull(fullIndex(cells.get(i)));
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
        LivePlayerActivity.Channel ch = cell.ch;
        cell.label.setText(nameOf(ch));
        cell.note.setVisibility(View.GONE);
        cell.player.setMediaItem(LiveDrm.item(ch.url, ch.drm)); // protected channels carry their DRM part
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
        bar.setText(layout + " screens   ·   " + nameOf(cells.get(focus).ch));
        catButton.setText("Category: " + (catName == null || catName.isEmpty() ? "Channels" : catName) + " ▾");
    }

    private android.graphics.drawable.Drawable strokeOnly() {
        GradientDrawable g = new GradientDrawable();
        g.setStroke(dp(4), ACCENT);
        g.setColor(Color.TRANSPARENT);
        return g;
    }

    private static String nameOf(LivePlayerActivity.Channel ch) {
        return (ch.num.isEmpty() ? "" : ch.num + "  ") + ch.name;
    }

    private int indexOfChannel(LivePlayerActivity.Channel ch) {
        for (int i = 0; i < channels.size(); i++) if (channels.get(i) == ch || channels.get(i).url.equals(ch.url)) return i;
        return -1;
    }

    /** The place of this screen's channel in the player's list (a channel from another category is added to the end). */
    private int fullIndex(Cell cell) {
        int i = indexOfChannel(cell.ch);
        if (i < 0) { channels.add(cell.ch); i = channels.size() - 1; }
        return i;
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
        while (cells.size() < target) {
            int next = (indexOfChannel(cells.get(cells.size() - 1).ch) + 1) % channels.size();
            addCell(channels.get(next));
        }
        layout = target;
        if (focus >= cells.size()) focus = 0;
        arrange();
    }

    private void changeChannel(int delta) {
        Cell cell = cells.get(focus);
        int n = channels.size(), i = indexOfChannel(cell.ch);
        int next = i < 0 ? (delta > 0 ? 0 : n - 1) : (i + delta + n) % n;
        cell.ch = channels.get(next);
        cell.tries = 0;
        play(cell);
        applyAudio();
    }

    // ---------- the category and channel picker ----------

    private TextView chip(String text, boolean selected) {
        TextView t = new TextView(getContext());
        t.setText(text);
        t.setTextSize(14);
        t.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        t.setSingleLine(true);
        t.setPadding(dp(14), dp(8), dp(14), dp(8));
        t.setTextColor(selected ? Color.parseColor("#04101F") : Color.WHITE);
        GradientDrawable normal = new GradientDrawable();
        normal.setCornerRadius(dp(20));
        normal.setColor(selected ? ACCENT : Color.parseColor("#16204A"));
        GradientDrawable focusedLook = new GradientDrawable();
        focusedLook.setCornerRadius(dp(20));
        focusedLook.setColor(selected ? ACCENT : Color.parseColor("#2A3A7A"));
        focusedLook.setStroke(dp(2), Color.WHITE);
        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_focused}, focusedLook);
        states.addState(new int[]{android.R.attr.state_pressed}, focusedLook);
        states.addState(new int[]{}, normal);
        t.setBackground(states);
        t.setFocusable(true);
        t.setClickable(true);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMargins(0, 0, dp(8), 0);
        t.setLayoutParams(lp);
        return t;
    }

    private void paintChips() {
        chipRow.removeAllViews();
        if (cats == null) return;
        TextView selectedChip = null;
        for (final String[] cat : cats) {
            boolean on = cat[0].equals(shownCatId);
            TextView t = chip(cat[1], on);
            t.setOnClickListener(v -> chooseCategory(cat[0], cat[1]));
            chipRow.addView(t);
            if (on) selectedChip = t;
        }
        if (selectedChip != null && tv) selectedChip.requestFocus();
    }

    private void openPicker() {
        if (pickerOpen) return;
        pickerOpen = true;
        shown = new ArrayList<>(channels);
        shownCatId = catId;
        shownName = catName == null ? "" : catName;
        pickTitle.setText("Screen " + (focus + 1) + ": choose a channel");
        pickStatus.setVisibility(View.GONE);
        pickAdapter.notifyDataSetChanged();
        int at = indexOfChannel(cells.get(focus).ch);
        if (at >= 0) pickList.setSelection(at);
        pick.setVisibility(View.VISIBLE);
        hint.setVisibility(View.GONE);
        if (cats == null) {
            if (!catsAsked) { catsAsked = true; MainActivity.callPage("window.auroraMultiCats&&window.auroraMultiCats()"); }
            pickStatus.setText("Loading categories…");
            pickStatus.setVisibility(View.VISIBLE);
        } else paintChips();
        pickList.requestFocus();
    }

    private void closePicker() {
        if (!pickerOpen) return;
        pickerOpen = false;
        pendingCat = "";
        okHandled = true; // the key-up of the OK that chose a channel must not also take a screen full size
        pick.setVisibility(View.GONE);
        hint.setVisibility(View.VISIBLE);
    }

    private void chooseCategory(String id, String name) {
        if (id.equals(shownCatId)) return;
        pendingCat = id;
        pendingName = name;
        shownCatId = id;
        paintChips();
        pickStatus.setText("Loading channels…");
        pickStatus.setVisibility(View.VISIBLE);
        MainActivity.callPage("window.auroraMultiCat&&window.auroraMultiCat(" + JSONObject.quote(id) + ")");
    }

    private void chooseChannel(int pos) {
        if (pos < 0 || pos >= shown.size()) return;
        LivePlayerActivity.Channel ch = shown.get(pos);
        if (!shownCatId.equals(catId) || shown.size() != channels.size()) {
            // Another category: it becomes the list the up and down keys step through.
            List<LivePlayerActivity.Channel> keep = new ArrayList<>(shown);
            channels.clear();
            channels.addAll(keep);
            catId = shownCatId;
            catName = shownName;
            host.onChannelsChanged(catName);
        }
        Cell cell = cells.get(focus);
        cell.ch = ch;
        cell.tries = 0;
        play(cell);
        closePicker();
    }

    /** The page's answer: the list of categories, or one category's channels. */
    void onData(String kind, String id, String json) {
        if (released) return;
        try {
            if ("cats".equals(kind)) {
                JSONArray arr = new JSONArray(json);
                List<String[]> list = new ArrayList<>();
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.getJSONObject(i);
                    list.add(new String[]{o.optString("id", ""), o.optString("name", "Channels")});
                }
                cats = list;
                if (pickerOpen) { pickStatus.setVisibility(View.GONE); paintChips(); }
            } else if ("cat".equals(kind) && pickerOpen && id.equals(pendingCat)) {
                JSONArray arr = new JSONArray(json);
                List<LivePlayerActivity.Channel> list = new ArrayList<>();
                for (int i = 0; i < arr.length(); i++) list.add(LivePlayerActivity.parseChannel(arr.getJSONObject(i)));
                shown = list;
                shownName = pendingName;
                pickAdapter.notifyDataSetChanged();
                pickList.setSelection(0);
                pickStatus.setText("No channels in this category.");
                pickStatus.setVisibility(list.isEmpty() ? View.VISIBLE : View.GONE);
            } else if ("error".equals(kind) && pickerOpen) {
                pickStatus.setText("Could not load that. Check the connection and try again.");
                pickStatus.setVisibility(View.VISIBLE);
            }
        } catch (Exception e) {
            if (pickerOpen) { pickStatus.setText("Could not load that."); pickStatus.setVisibility(View.VISIBLE); }
        }
    }

    // ---------- remote ----------

    /** Returns true if the key was used. */
    boolean onKey(KeyEvent e) {
        if (pickerOpen) {
            int k = e.getKeyCode();
            if (k == KeyEvent.KEYCODE_BACK || k == KeyEvent.KEYCODE_ESCAPE) {
                if (e.getAction() == KeyEvent.ACTION_DOWN && e.getRepeatCount() == 0) closePicker();
                return true;
            }
            return false; // arrows and OK move around the picker the usual way
        }
        if (e.getAction() != KeyEvent.ACTION_DOWN) {
            switch (e.getKeyCode()) { // keep key-up from reaching anything underneath
                case KeyEvent.KEYCODE_DPAD_CENTER: case KeyEvent.KEYCODE_ENTER: case KeyEvent.KEYCODE_NUMPAD_ENTER:
                    // A short press of OK takes the screen full size; holding it opens the picker instead (handled below).
                    if (!okHandled && !cells.isEmpty()) host.onFull(fullIndex(cells.get(focus)));
                    okHandled = true;
                    return true;
                case KeyEvent.KEYCODE_DPAD_LEFT: case KeyEvent.KEYCODE_DPAD_RIGHT: case KeyEvent.KEYCODE_DPAD_UP:
                case KeyEvent.KEYCODE_DPAD_DOWN:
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
                if (e.getRepeatCount() == 0) okHandled = false;
                else if (!okHandled) { okHandled = true; openPicker(); } // OK held down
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
    int soundChannel() { return cells.isEmpty() ? 0 : fullIndex(cells.get(focus)); }
}
