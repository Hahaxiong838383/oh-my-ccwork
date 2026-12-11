package cc.hahaxiong.xiaoke.night;

import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

import java.util.regex.Pattern;

/**
 * window.NightHost 的实现（addJavascriptInterface 暴露给页面）。
 *
 * 契约：
 *   paired(): boolean
 *   pair(key): boolean
 *   forget(): void
 *   ticket(requestId): void            -> window.Voice.onTicket(requestId, {url,token,room} | {error})
 *   setCall(active: boolean): void
 *   micPermission(requestId): void     -> window.Voice.onPermission(requestId, granted:boolean)
 *   syncState(phase, muted, accent, localAccentPick): void -> window.Voice.onSyncAccent(hex)
 *
 * 约束：
 *   - 只有本地 origin（https://pa.hahaxiong.cc:8666/night-app/index.html）的页面能调；
 *   - requestId 必须匹配 [A-Za-z0-9._-]{1,64}，否则直接丢弃（不回显，避免 JS 注入）；
 *   - 凭据没有任何 getter；票据与同步均只在原生侧取凭据，明文不进入 WebView 上下文；
 *   - 所有 WebView/UI 操作都切回主线程。
 */
public final class NightBridge {

    private static final String TAG = "NightBridge";
    private static final Pattern REQUEST_ID = Pattern.compile("[A-Za-z0-9._-]{1,64}");

    private final NightHostActivity host;
    private final WebView web;
    private final SecureStore store;
    private final TicketClient tickets;
    private final NightSync sync;
    private final Handler main = new Handler(Looper.getMainLooper());

    NightBridge(NightHostActivity host, WebView web, SecureStore store, TicketClient tickets, NightSync sync) {
        this.host = host;
        this.web = web;
        this.store = store;
        this.tickets = tickets;
        this.sync = sync;
    }

    @JavascriptInterface public void event(String kind) {
        if (!host.pageTrusted()) return;
        NightDiagnostics.event(host, kind);
        if (NightDiagEvent.KIND_RX_AUDIO.equals(kind)) main.post(host::observePlayback);
    }
    @JavascriptInterface public String diagnostics() {
        return host.pageTrusted() ? NightDiagnostics.summaryText(host) : "";
    }
    @JavascriptInterface public void syncDiagnostics() {
        if (host.pageTrusted()) NightDiagnostics.flush(host);
    }
    @JavascriptInterface public String updateSnapshot() {
        return host.pageTrusted() ? NightOta.get(host).pageSnapshot(host).toString() : "{}";
    }
    @JavascriptInterface public String updateStatus() {
        return host.pageTrusted() ? NightOta.status(host) : "";
    }
    @JavascriptInterface public void checkUpdate() {
        if (host.pageTrusted()) main.post(() -> {
            NightDiagnostics.event(host, "ota_check");
            NightOta.check(host);
        });
    }
    @JavascriptInterface public void installUpdate() {
        if (host.pageTrusted()) main.post(() -> {
            if (!host.isInVoiceCall()) NightOta.install(host);
        });
    }

    @JavascriptInterface
    public void syncState(final String phase, final boolean muted,
                          final String accent, final boolean localAccentPick) {
        if (!host.pageTrusted() || sync == null) {
            return;
        }
        sync.onWebState(phase, muted, accent, localAccentPick);
    }

    // ---------------------------------------------------------------- pairing

    @JavascriptInterface
    public boolean paired() {
        if (!host.pageTrusted()) {
            return false;
        }
        boolean ok = store.isPaired();
        if (!ok && sync != null) {
            sync.observeUnpaired();
        }
        return ok;
    }

    @JavascriptInterface
    public boolean pair(String key) {
        if (!host.pageTrusted()) {
            return false;
        }
        boolean ok = store.save(key);
        if (ok) {
            Log.i(TAG, "pairing stored");
            if (sync != null) {
                sync.onPaired(NightSyncStore.sha256Hex(key.trim()));
            }
        }
        return ok;
    }

    @JavascriptInterface
    public void forget() {
        if (!host.pageTrusted()) {
            return;
        }
        store.clear();
        if (sync != null) {
            sync.onUnpaired();
        }
        Log.i(TAG, "pairing cleared");
    }

    // ----------------------------------------------------------------- ticket

    @JavascriptInterface
    public void ticket(final String requestId) {
        requestTicket(requestId, null, null);
    }

    @JavascriptInterface
    public void handoffTicket(final String requestId, final String generation, final String claim) {
        if (!host.pageTrusted() || !isValidRequestId(requestId)) return;
        if (generation == null || !generation.matches("[1-9][0-9]{0,14}")
                || claim == null || !claim.matches("[a-f0-9]{32}")) {
            main.post(() -> deliverTicketError(requestId, "invalid-handoff"));
            return;
        }
        requestTicket(requestId, generation, claim);
    }

    private void requestTicket(final String requestId, final String generation, final String claim) {
        if (!host.pageTrusted()) {
            return;
        }
        if (!isValidRequestId(requestId)) {
            Log.w(TAG, "ticket: rejected requestId");
            return;
        }
        main.post(new Runnable() {
            @Override
            public void run() {
                if (!store.isPaired()) {
                    deliverTicketError(requestId, "not-paired");
                    return;
                }
                final String bearer = store.loadKey();
                if (bearer == null) {
                    deliverTicketError(requestId, "keystore-unavailable");
                    return;
                }
                tickets.request(bearer, requestId, generation, claim, new TicketClient.Callback() {
                    @Override
                    public void onHandoff(final String rid, final JSONObject state) {
                        main.post(() -> evalVoice("onTicket", quote(rid) + "," + state.toString()));
                    }

                    @Override
                    public void onSuccess(final String rid, final String url, final String token, final String room) {
                        main.post(new Runnable() {
                            @Override
                            public void run() {
                                JSONObject payload = new JSONObject();
                                try {
                                    payload.put("url", url);
                                    payload.put("token", token);
                                    payload.put("room", room == null ? "" : room);
                                } catch (Throwable t) {
                                    deliverTicketError(rid, "internal");
                                    return;
                                }
                                evalVoice("onTicket", quote(rid) + "," + payload.toString());
                            }
                        });
                    }

                    @Override
                    public void onError(final String rid, final String code) {
                        main.post(new Runnable() {
                            @Override
                            public void run() {
                                deliverTicketError(rid, code);
                            }
                        });
                    }
                });
            }
        });
    }

    // ------------------------------------------------------------------- call

    @JavascriptInterface
    public void setCall(final boolean active) {
        if (!host.pageTrusted()) {
            return;
        }
        main.post(new Runnable() {
            @Override
            public void run() {
                host.applyCallState(active);
            }
        });
    }

    @JavascriptInterface
    public void setLockScreenCall(final boolean enabled) {
        if (!host.pageTrusted()) return;
        main.post(new Runnable() {
            @Override
            public void run() {
                host.setLockScreenCall(enabled);
            }
        });
    }

    @JavascriptInterface
    public void captureStarted(final boolean userResumed) {
        if (host.pageTrusted()) main.post(() -> host.captureStarted(userResumed));
    }

    @JavascriptInterface
    public void observePlayback() {
        if (host.pageTrusted()) main.post(host::observePlayback);
    }

    @JavascriptInterface
    public String audioRoute() {
        return host.pageTrusted() ? host.audioRouteJson() : "{\"route\":\"speaker\",\"headsetConnected\":false}";
    }

    @JavascriptInterface
    public String networkStatus() {
        return host.pageTrusted() ? host.networkStatusJson() : "{\"online\":false,\"metered\":false}";
    }

    @JavascriptInterface
    public boolean openSourceUrl(final String url) {
        if (!host.pageTrusted() || url == null) return false;
        main.post(new Runnable() {
            @Override
            public void run() {
                host.openSourceUrl(url);
            }
        });
        return true;
    }

    @JavascriptInterface
    public void pickImage(final String requestId) {
        if (!host.pageTrusted()) return;
        if (!isValidRequestId(requestId)) {
            Log.w(TAG, "pickImage: rejected requestId");
            return;
        }
        main.post(new Runnable() {
            @Override
            public void run() {
                host.pickImage(requestId);
            }
        });
    }

    // --------------------------------------------------- reminders & calendar

    @JavascriptInterface
    public String notificationPermissionStatus() {
        return host.pageTrusted() ? NightReminderManager.permissionStatus(host).toString() : "{\"granted\":false}";
    }

    @JavascriptInterface
    public void watchPrivateRelease(final boolean enabled) {
        if (host.pageTrusted()) NightReminderManager.watchRelease(host, enabled);
    }

    @JavascriptInterface
    public void setDndQuiet(final boolean quiet) {
        if (!host.pageTrusted()) return;
        NightReminderManager.setDndQuiet(host, quiet);
    }

    @JavascriptInterface
    public String reminderList() {
        return host.pageTrusted() ? NightReminderManager.listJson(host) : "[]";
    }

    @JavascriptInterface
    public String reminderSchedule(final String specJson) {
        return host.pageTrusted() ? NightReminderManager.scheduleFromJson(host, specJson).toString() : "{\"ok\":false}";
    }

    @JavascriptInterface
    public String reminderSnooze(final String id, final int minutes) {
        return host.pageTrusted() ? NightReminderManager.snooze(host, id, minutes).toString() : "{\"ok\":false}";
    }

    @JavascriptInterface
    public String reminderCancel(final String id) {
        return host.pageTrusted() ? NightReminderManager.cancel(host, id).toString() : "{\"ok\":false}";
    }

    @JavascriptInterface
    public String reminderAck(final String id) {
        return host.pageTrusted() ? NightReminderManager.acknowledge(host, id).toString() : "{\"ok\":false}";
    }

    @JavascriptInterface
    public String subscriptionEvent(final String eventJson) {
        return host.pageTrusted() ? NightReminderManager.handleSubscriptionEvent(host, eventJson).toString() : "{\"ok\":false}";
    }

    @JavascriptInterface
    public void approxLocation(final String id) {
        if (host.pageTrusted() && isValidRequestId(id)) main.post(() -> host.requestApproxLocation(id));
    }

    void deliverApproxLocation(String id, JSONObject point) {
        if (isValidRequestId(id) && host.pageTrusted())
            evalVoice("onApproxLocation", quote(id) + "," + (point == null ? "null" : point.toString()));
    }

    @JavascriptInterface
    public void calendarPermission(final String requestId) {
        if (!host.pageTrusted()) return;
        if (!isValidRequestId(requestId)) return;
        main.post(new Runnable() {
            @Override
            public void run() {
                host.requestCalendarPermission(requestId);
            }
        });
    }

    @JavascriptInterface
    public String calendarList() {
        return host.pageTrusted() ? NightCalendarManager.listCalendars(host).toString() : "{\"ok\":false}";
    }

    @JavascriptInterface
    public String calendarSelect(final String calendarId) {
        return host.pageTrusted() ? NightCalendarManager.selectCalendar(host, calendarId).toString() : "{\"ok\":false}";
    }

    @JavascriptInterface
    public String calendarQuery(final String queryJson) {
        return host.pageTrusted() ? NightCalendarManager.queryEvents(host, queryJson).toString() : "{\"ok\":false}";
    }

    @JavascriptInterface
    public String calendarCreate(final String payloadJson) {
        return host.pageTrusted() ? NightCalendarManager.createEvent(host, payloadJson).toString() : "{\"ok\":false}";
    }

    @JavascriptInterface
    public String calendarUpdate(final String payloadJson) {
        return host.pageTrusted() ? NightCalendarManager.updateEvent(host, payloadJson).toString() : "{\"ok\":false}";
    }

    @JavascriptInterface
    public String calendarDelete(final String payloadJson) {
        return host.pageTrusted() ? NightCalendarManager.deleteEvent(host, payloadJson).toString() : "{\"ok\":false}";
    }

    // ------------------------------------------------------------- mic prompt

    @JavascriptInterface
    public void micPermission(final String requestId) {
        if (!host.pageTrusted()) {
            return;
        }
        if (!isValidRequestId(requestId)) {
            Log.w(TAG, "micPermission: rejected requestId");
            return;
        }
        main.post(new Runnable() {
            @Override
            public void run() {
                host.requestMicPermission(requestId);
            }
        });
    }

    // ----------------------------------------------------------- host -> page

    void deliverPermission(final String requestId, final boolean granted) {
        if (!isValidRequestId(requestId)) {
            return;
        }
        main.post(new Runnable() {
            @Override
            public void run() {
                evalVoice("onPermission", quote(requestId) + (granted ? ",true" : ",false"));
            }
        });
    }

    void deliverCalendarPermission(final String requestId, final boolean granted) {
        if (!isValidRequestId(requestId)) return;
        main.post(new Runnable() {
            @Override
            public void run() {
                evalVoice("onCalendarPermission", quote(requestId) + (granted ? ",true" : ",false"));
            }
        });
    }

    void deliverImagePicked(final String requestId, final String jsonPayload) {
        if (!isValidRequestId(requestId)) return;
        final String safe = jsonPayload == null ? "{\"cancelled\":true}" : jsonPayload;
        main.post(new Runnable() {
            @Override
            public void run() {
                if (!host.pageTrusted()) return;
                evalVoice("onImagePicked", quote(requestId) + "," + safe);
            }
        });
    }

    void deliverAudioInterrupted(final String reason) {
        final JSONObject obj = new JSONObject();
        try {
            obj.put("type", "interrupted");
            obj.put("reason", reason == null ? "audio_focus_lost" : reason);
        } catch (Throwable ignored) {
            return;
        }
        main.post(new Runnable() {
            @Override
            public void run() {
                if (!host.pageTrusted()) return;
                evalVoice("onNativeAudioEvent", obj.toString());
            }
        });
    }

    void deliverAudioRoute(final String route, final boolean headsetConnected) {
        final JSONObject obj = new JSONObject();
        try {
            obj.put("type", "route");
            obj.put("route", route == null ? "speaker" : route);
            obj.put("headsetConnected", headsetConnected);
        } catch (Throwable ignored) {
            return;
        }
        main.post(new Runnable() {
            @Override
            public void run() {
                if (!host.pageTrusted()) return;
                evalVoice("onNativeAudioEvent", obj.toString());
            }
        });
    }

    void deliverSyncAccent(final String hex) {
        final String normalized = NightSyncClient.normalizeAccent(hex);
        if (normalized == null) {
            return;
        }
        main.post(new Runnable() {
            @Override
            public void run() {
                if (!host.pageTrusted()) {
                    return;
                }
                evalVoice("onSyncAccent", quote(normalized));
            }
        });
    }

    void notifyOtaChange() {
        main.post(new Runnable() {
            @Override
            public void run() {
                if (web == null || !host.pageTrusted()) {
                    return;
                }
                try {
                    web.evaluateJavascript("window.dispatchEvent(new Event('night-ota-change'))", null);
                } catch (Throwable ignored) {
                }
            }
        });
    }

    /** 原生侧要求页面停止：window.Voice.stop()。 */
    void notifyStop() {
        main.post(new Runnable() {
            @Override
            public void run() {
                evalVoice("stop", "");
            }
        });
    }

    private void deliverTicketError(String requestId, String code) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("error", code);
        } catch (Throwable ignored) {
            return;
        }
        evalVoice("onTicket", quote(requestId) + "," + payload.toString());
    }

    // ---------------------------------------------------------------- helpers

    private static boolean isValidRequestId(String requestId) {
        return requestId != null && REQUEST_ID.matcher(requestId).matches();
    }

    private static String quote(String value) {
        return JSONObject.quote(value);
    }

    /** 只允许固定的 window.Voice 方法名，参数由调用方自行拼装成合法 JS 字面量。 */
    private void evalVoice(String method, String args) {
        if (web == null) {
            return;
        }
        StringBuilder js = new StringBuilder(128);
        js.append("(function(){try{var v=window.Voice;if(v&&typeof v.")
                .append(method)
                .append("==='function'){v.")
                .append(method)
                .append('(')
                .append(args)
                .append(");}}catch(e){}})();");
        try {
            web.evaluateJavascript(js.toString(), null);
        } catch (Throwable t) {
            Log.w(TAG, "evaluateJavascript failed: " + t.getClass().getSimpleName());
        }
    }
}
