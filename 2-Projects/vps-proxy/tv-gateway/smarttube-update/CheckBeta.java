package cn.hahaxiong.tvupdate;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;

/** Read the official armeabi-v7a beta feed without starting or changing SmartTube. */
public final class CheckBeta {
    private static final String RELEASE = "/releases/download/latest/";
    private static final String FEED = "smarttube_beta2.json";
    private static final String APK = "smarttube_beta_armeabi-v7a.apk";
    private static final URI START = URI.create("https://github.com/yuliskov/SmartTubeNext" + RELEASE + FEED);
    private static final int MAX_BYTES = 1024 * 1024;
    private static final int MAX_REDIRECTS = 4;
    private static final Pattern VERSION_NAME = Pattern.compile("[0-9]{1,9}(?:\\.[0-9]{1,9}){1,3}");

    private static boolean officialFile(URI uri, String file) {
        String path = uri.getRawPath();
        return "https".equalsIgnoreCase(uri.getScheme()) && "github.com".equalsIgnoreCase(uri.getHost())
                && uri.getUserInfo() == null && (uri.getPort() == -1 || uri.getPort() == 443)
                && uri.getRawQuery() == null && uri.getRawFragment() == null
                && (("/yuliskov/SmartTubeNext" + RELEASE + file).equals(path)
                    || ("/yuliskov/SmartTube" + RELEASE + file).equals(path));
    }

    private static boolean allowedFeed(URI uri) {
        if (officialFile(uri, FEED)) return true;
        return "https".equalsIgnoreCase(uri.getScheme())
                && "release-assets.githubusercontent.com".equalsIgnoreCase(uri.getHost())
                && uri.getUserInfo() == null && (uri.getPort() == -1 || uri.getPort() == 443)
                && uri.getRawFragment() == null && uri.getRawPath().startsWith("/github-production-release-asset/");
    }

    private static int remainingMillis(long deadline, int maximum) throws IOException {
        long ms = (deadline - System.nanoTime()) / 1_000_000L;
        if (ms <= 0) throw new IOException("deadline");
        return (int) Math.min(ms, maximum);
    }

    private static String fetch() throws IOException {
        URI uri = START;
        long deadline = System.nanoTime() + 30_000_000_000L;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (!allowedFeed(uri)) throw new IOException("unexpected feed location");
            HttpsURLConnection conn = (HttpsURLConnection) uri.toURL().openConnection();
            try {
                conn.setInstanceFollowRedirects(false);
                conn.setUseCaches(false);
                conn.setConnectTimeout(remainingMillis(deadline, 7000));
                conn.setReadTimeout(remainingMillis(deadline, 8000));
                conn.setRequestProperty("Accept-Encoding", "identity");
                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String location = conn.getHeaderField("Location");
                    if (location == null || location.isEmpty()) throw new IOException("missing redirect");
                    uri = uri.resolve(location);
                    continue;
                }
                if (code != 200) throw new IOException("HTTP " + code);
                long size = conn.getContentLengthLong();
                if (size > MAX_BYTES) throw new IOException("feed too large");
                try (InputStream in = conn.getInputStream()) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buffer = new byte[8192];
                    int count;
                    while ((count = in.read(buffer)) != -1) {
                        remainingMillis(deadline, 8000);
                        if (count > MAX_BYTES - out.size()) throw new IOException("feed too large");
                        out.write(buffer, 0, count);
                    }
                    if (size >= 0 && out.size() != size) throw new IOException("incomplete feed");
                    return out.toString(StandardCharsets.UTF_8.name());
                }
            } finally {
                conn.disconnect();
            }
        }
        throw new IOException("too many redirects");
    }

    static String latest(String json) throws JSONException {
        JSONTokener tokens = new JSONTokener(json);
        Object value = tokens.nextValue();
        if (!(value instanceof JSONObject) || tokens.nextClean() != 0) throw new JSONException("invalid feed");
        JSONObject root = (JSONObject) value;
        JSONArray assets = root.getJSONObject("package").getJSONArray("downloadUrlList");
        boolean betaArm = false;
        for (int i = 0; i < assets.length(); i++) {
            Object url = assets.opt(i);
            if (!(url instanceof String)) continue;
            try {
                if (officialFile(URI.create((String) url), APK)) {
                    betaArm = true;
                    break;
                }
            } catch (IllegalArgumentException ignored) {
                // A malformed URL does not establish an official beta asset.
            }
        }
        if (!betaArm) throw new JSONException("missing beta armeabi-v7a asset");
        long highest = 0;
        String name = null;
        boolean ambiguous = false;
        for (Iterator<String> keys = root.keys(); keys.hasNext();) {
            String key = keys.next();
            if (!VERSION_NAME.matcher(key).matches()) continue;
            JSONObject entry = root.optJSONObject(key);
            Object rawCode = entry == null ? null : entry.opt("versionCode");
            if (!(rawCode instanceof Integer || rawCode instanceof Long)) continue;
            long code = ((Number) rawCode).longValue();
            if (code <= 0 || code > Integer.MAX_VALUE) continue;
            if (code > highest) {
                highest = code;
                name = key;
                ambiguous = false;
            } else if (code == highest) {
                ambiguous = true;
            }
        }
        if (name == null || ambiguous) throw new JSONException("missing or ambiguous version");
        return highest + " " + name;
    }

    public static void main(String[] args) {
        try {
            if (args.length != 0) throw new IllegalArgumentException();
            System.out.println(latest(fetch()));
        } catch (Exception e) {
            // Remote errors may contain signed redirect URLs. Keep diagnostics free of them.
            System.err.println("SmartTube beta check failed (" + e.getClass().getSimpleName() + ")");
            System.exit(1);
        }
    }
}
