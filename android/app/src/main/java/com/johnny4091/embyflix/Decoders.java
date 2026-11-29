package com.johnny4091.embyflix;

import android.content.Context;
import android.util.Log;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;

import io.github.anilbeesetti.nextlib.media3ext.ffdecoder.NextRenderersFactory;

/**
 * Builds the player's decoder list for both players. The device's own decoders always come first. With software
 * decoders on, FFmpeg (version 6.0, bundled by NextLib) is tried next for audio and video the device can't play.
 * If the FFmpeg code can't be loaded on some device the player carries on with the device's decoders alone.
 */
final class Decoders {
    private static final String TAG = "AuroraDecoders";

    private Decoders() {}

    /**
     * FFmpeg can also decode VIDEO in software. On a small TV stick that is far too slow for HD (the picture freezes while the sound
     * carries on), and the player would pick it whenever the stick's own decoder says a channel is at its limit. So the FFmpeg video
     * decoder is switched off here, and only switched on again (allowSoftwareVideo) when the stick's own decoders can't play the
     * channel's video at all. FFmpeg for sound is not affected. Returns true if a software video decoder was found and switched off.
     */
    @OptIn(markerClass = UnstableApi.class)
    static boolean keepVideoOnHardware(ExoPlayer player, DefaultTrackSelector selector) {
        return setSoftwareVideo(player, selector, false);
    }

    @OptIn(markerClass = UnstableApi.class)
    static void allowSoftwareVideo(ExoPlayer player, DefaultTrackSelector selector) {
        setSoftwareVideo(player, selector, true);
    }

    @OptIn(markerClass = UnstableApi.class)
    private static boolean setSoftwareVideo(ExoPlayer player, DefaultTrackSelector selector, boolean allowed) {
        try {
            DefaultTrackSelector.Parameters.Builder b = selector.buildUponParameters();
            boolean found = false;
            for (int i = 0; i < player.getRendererCount(); i++) {
                if (player.getRendererType(i) != C.TRACK_TYPE_VIDEO) continue;
                String name = player.getRenderer(i).getName();
                if (name != null && name.toLowerCase(java.util.Locale.US).contains("ffmpeg")) { b.setRendererDisabled(i, !allowed); found = true; }
            }
            if (found) selector.setParameters(b);
            return found;
        } catch (Throwable t) { // never let this stop playback
            Log.w(TAG, "Could not change the software video decoder: " + t);
            return false;
        }
    }

    @OptIn(markerClass = UnstableApi.class)
    static DefaultRenderersFactory factory(Context context, boolean software) {
        DefaultRenderersFactory factory = null;
        if (software) {
            try {
                factory = new NextRenderersFactory(context);
            } catch (Throwable t) { // a missing native library must never stop playback
                Log.w(TAG, "FFmpeg decoders unavailable: " + t);
            }
        }
        if (factory == null) factory = new DefaultRenderersFactory(context);
        factory.setEnableDecoderFallback(true); // a box whose preferred video decoder can't cope tries its others
        factory.setExtensionRendererMode(software && factory instanceof NextRenderersFactory
                ? DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON : DefaultRenderersFactory.EXTENSION_RENDERER_MODE_OFF);
        return factory;
    }
}
