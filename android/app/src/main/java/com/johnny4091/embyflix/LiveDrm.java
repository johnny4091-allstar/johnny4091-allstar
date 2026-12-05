package com.johnny4091.embyflix;

import android.net.Uri;
import android.util.Base64;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.exoplayer.drm.DefaultDrmSessionManager;
import androidx.media3.exoplayer.drm.DrmSessionManager;
import androidx.media3.exoplayer.drm.DrmSessionManagerProvider;
import androidx.media3.exoplayer.drm.FrameworkMediaDrm;
import androidx.media3.exoplayer.drm.HttpMediaDrmCallback;
import androidx.media3.exoplayer.drm.LocalMediaDrmCallback;
import androidx.media3.exoplayer.drm.MediaDrmCallback;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.UUID;

/**
 * Protected (DRM) live channels. The playlist can say a channel is protected with Widevine, ClearKey or PlayReady (the "license_type" and
 * "license_key" lines Kodi-style playlists use); the app hands that over with the channel, and this builds the player's media item and
 * the DRM session manager from it. Channels without DRM are not touched: their media item has no DRM part and the provider answers "none".
 */
@OptIn(markerClass = UnstableApi.class)
final class LiveDrm {
    private LiveDrm() { }

    /** What a protected channel needs to be unlocked. */
    static final class Spec {
        /** "widevine", "clearkey", "playready", or anything else (not supported on Android: shown as such). */
        String scheme = "widevine";
        /** A license server address, or "data:application/json;base64,..." holding ClearKey keys. */
        String license = "";
        /** Extra headers the license server wants. */
        final Map<String, String> licenseHeaders = new HashMap<>();
        /** "mpd" (DASH), "hls", or "" to work it out from the address. */
        String manifest = "";
    }

    /** Reads the channel's "drm" object (or null when the channel is not protected). */
    static Spec parse(JSONObject drm, String manifest) {
        if (drm == null) return null;
        Spec s = new Spec();
        String scheme = drm.optString("scheme", "widevine").toLowerCase();
        s.scheme = scheme.isEmpty() ? "widevine" : scheme;
        String license = drm.optString("license", "").trim();
        if ("clearkey".equals(s.scheme)) license = clearKeyLicense(license);
        s.license = license;
        JSONObject h = drm.optJSONObject("headers");
        if (h != null) for (Iterator<String> it = h.keys(); it.hasNext(); ) { String k = it.next(); String v = h.optString(k, ""); if (!v.isEmpty()) s.licenseHeaders.put(k, v); }
        String m = manifest == null ? "" : manifest.toLowerCase();
        s.manifest = m.equals("mpd") || m.equals("dash") ? "mpd" : m.equals("hls") ? "hls" : "";
        return s;
    }

    /** The headers a channel's stream wants (a referrer, a special user agent, a cookie), or an empty map. */
    static Map<String, String> headers(JSONObject h) {
        Map<String, String> out = new HashMap<>();
        if (h == null) return out;
        for (Iterator<String> it = h.keys(); it.hasNext(); ) { String k = it.next(); String v = h.optString(k, ""); if (!k.isEmpty() && !v.isEmpty()) out.put(k, v); }
        return out;
    }

    /**
     * ClearKey keys come as "kid:key" (32 hex characters each, several separated by commas), as ready-made JSON, or as the address of a
     * license server. Keys become the JSON Web Key Set the Android ClearKey system wants, handed over as a data: address.
     */
    static String clearKeyLicense(String text) {
        String t = text == null ? "" : text.trim();
        if (t.isEmpty() || t.startsWith("data:") || t.startsWith("http://") || t.startsWith("https://")) return t;
        try {
            if (t.startsWith("{")) return "data:application/json;base64," + Base64.encodeToString(t.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
            StringBuilder keys = new StringBuilder();
            for (String pair : t.split(",")) {
                String[] p = pair.trim().split(":");
                if (p.length != 2 || !p[0].trim().matches("[0-9a-fA-F]{32}") || !p[1].trim().matches("[0-9a-fA-F]{32}")) continue;
                if (keys.length() > 0) keys.append(',');
                keys.append("{\"kty\":\"oct\",\"k\":\"").append(b64url(hex(p[1].trim()))).append("\",\"kid\":\"").append(b64url(hex(p[0].trim()))).append("\"}");
            }
            if (keys.length() == 0) return t;
            String json = "{\"keys\":[" + keys + "],\"type\":\"temporary\"}";
            return "data:application/json;base64," + Base64.encodeToString(json.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
        } catch (RuntimeException e) {
            return t;
        }
    }

    private static byte[] hex(String h) {
        byte[] b = new byte[h.length() / 2];
        for (int i = 0; i < b.length; i++) b[i] = (byte) Integer.parseInt(h.substring(i * 2, i * 2 + 2), 16);
        return b;
    }

    private static String b64url(byte[] b) {
        return Base64.encodeToString(b, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    /** The media item for an address, with its DRM part when the channel is protected (drm may be null). */
    static MediaItem item(String url, Spec drm) {
        MediaItem.Builder b = new MediaItem.Builder().setUri(url);
        String low = url.toLowerCase();
        if (drm != null && "mpd".equals(drm.manifest) || low.contains(".mpd")) b.setMimeType(MimeTypes.APPLICATION_MPD);
        else if (low.contains(".m3u8") || (drm != null && "hls".equals(drm.manifest))) b.setMimeType(MimeTypes.APPLICATION_M3U8);
        if (drm != null) {
            UUID uuid;
            switch (drm.scheme) {
                case "clearkey": uuid = C.CLEARKEY_UUID; break;
                case "playready": uuid = C.PLAYREADY_UUID; break;
                case "widevine": uuid = C.WIDEVINE_UUID; break;
                default: uuid = C.UUID_NIL; break; // not something Android can unlock: the player says so
            }
            MediaItem.DrmConfiguration.Builder d = new MediaItem.DrmConfiguration.Builder(uuid);
            if (!drm.license.isEmpty()) d.setLicenseUri(drm.license);
            if (!drm.licenseHeaders.isEmpty()) d.setLicenseRequestHeaders(drm.licenseHeaders);
            d.setMultiSession(true);
            b.setDrmConfiguration(d.build());
        }
        return b.build();
    }

    /** Gives the player a DRM session manager for each protected item (and "none" for the rest). One manager is kept per license. */
    static DrmSessionManagerProvider provider(final HttpDataSource.Factory http) {
        final Map<String, DrmSessionManager> cache = new HashMap<>();
        return new DrmSessionManagerProvider() {
            @Override public DrmSessionManager get(MediaItem item) {
                MediaItem.DrmConfiguration d = item.localConfiguration == null ? null : item.localConfiguration.drmConfiguration;
                if (d == null) return DrmSessionManager.DRM_UNSUPPORTED;
                String key = d.scheme + "|" + d.licenseUri + "|" + d.licenseRequestHeaders;
                synchronized (cache) {
                    DrmSessionManager m = cache.get(key);
                    if (m == null) { m = build(d, http); cache.put(key, m); }
                    return m;
                }
            }
        };
    }

    private static DrmSessionManager build(MediaItem.DrmConfiguration d, HttpDataSource.Factory http) {
        MediaDrmCallback callback;
        Uri uri = d.licenseUri;
        String text = uri == null ? "" : uri.toString();
        if (text.startsWith("data:")) {
            int comma = text.indexOf(',');
            byte[] payload;
            try {
                String body = comma >= 0 ? text.substring(comma + 1) : "";
                payload = text.substring(0, Math.max(0, comma)).contains(";base64") ? Base64.decode(body, Base64.DEFAULT) : Uri.decode(body).getBytes(StandardCharsets.UTF_8);
            } catch (RuntimeException e) {
                payload = new byte[0];
            }
            callback = new LocalMediaDrmCallback(payload);
        } else {
            HttpMediaDrmCallback h = new HttpMediaDrmCallback(text, http);
            for (Map.Entry<String, String> e : d.licenseRequestHeaders.entrySet()) h.setKeyRequestProperty(e.getKey(), e.getValue());
            callback = h;
        }
        return new DefaultDrmSessionManager.Builder()
                .setUuidAndExoMediaDrmProvider(d.scheme, FrameworkMediaDrm.DEFAULT_PROVIDER)
                .setMultiSession(d.multiSession)
                .build(callback);
    }

    /** A sentence for the viewer when a protected channel will not play, or null if the failure is not about DRM. */
    static String hint(int errorCode) {
        if (errorCode < 6000 || errorCode >= 7000) return null;
        switch (errorCode) {
            case 6001: return "This channel is protected in a way this device can't play (it needs Widevine, ClearKey or PlayReady).";
            case 6002: return "This device could not get set up for protected channels. Check the internet connection.";
            case 6004: return "The TV provider's license server did not give this device the key for this channel.";
            case 6007: return "This device is not allowed to play protected channels.";
            case 6008: return "The key for this channel has expired. Try again.";
            default: return "This protected channel could not be unlocked on this device.";
        }
    }

    static Map<String, String> none() { return Collections.emptyMap(); }
}
