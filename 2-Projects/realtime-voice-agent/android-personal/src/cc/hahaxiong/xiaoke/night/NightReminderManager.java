package cc.hahaxiong.xiaoke.night;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.ZoneId;
import java.util.Iterator;
import java.util.UUID;

/**
 * 场景 23（含原 35）：本机系统通知提醒、周重复调度、订阅状态去重与勿扰处理。
 * - 回执严格区分 saved / scheduled_local / delivered / snoozed / cancelled / acknowledged / permission_denied / deferred_dnd；
 * - 使用 AlarmManager 提交本机闹钟，锁屏和离线时也可投递；缺少精确闹钟权限时系统可能延迟；
 * - 拒绝通知权限当场返回 permission_denied，绝不谎称已排入。
 */
final class NightReminderManager {

    private static final String PREFS = "night_reminders_v1";
    private static final String KEY_ITEMS = "items_json";
    private static final String KEY_SUBS = "subs_json";
    private static final String KEY_DND_QUIET = "dnd_quiet";
    private static final String KEY_DEVICE_ID = "device_id";

    static final String CHANNEL_ALERT = "night_reminders";
    static final String CHANNEL_SILENT = "night_reminders_silent";

    private NightReminderManager() {}

    static synchronized JSONObject permissionStatus(Context context) {
        JSONObject obj = new JSONObject();
        boolean granted = hasNotificationPermission(context);
        boolean dnd = isDndActive(context);
        boolean exactAlarm = canScheduleExact(context);
        try {
            obj.put("granted", granted);
            obj.put("watchRelease", prefs(context).getBoolean("watch_release", false));
            obj.put("dndActive", dnd);
            obj.put("exactAlarm", exactAlarm);
        } catch (Throwable ignored) { }
        return obj;
    }

    static synchronized void setDndQuiet(Context context, boolean quiet) {
        prefs(context).edit().putBoolean(KEY_DND_QUIET, quiet).apply();
    }

    static synchronized String listJson(Context context) {
        JSONObject map = loadItems(context);
        JSONArray arr = new JSONArray();
        Iterator<String> it = map.keys();
        while (it.hasNext()) {
            String key = it.next();
            JSONObject item = map.optJSONObject(key);
            if (item != null) {
                item.remove("syncOwner");
                item.remove("uploadedAt");
                arr.put(item);
            }
        }
        return arr.toString();
    }

    static synchronized JSONObject scheduleFromJson(Context context, String jsonStr) {
        JSONObject res = new JSONObject();
        try {
            JSONObject spec = new JSONObject(jsonStr == null ? "{}" : jsonStr);
            String id = spec.optString("id", "").trim();
            if (id.matches("voice_[a-f0-9]{32}")) {
                JSONObject existing = loadItems(context).optJSONObject(id);
                if (existing != null) {
                    String status = existing.optString("status");
                    return res.put("ok", !"saved".equals(status) && !"permission_denied".equals(status))
                            .put("id", id).put("status", status).put("triggerAtMs", existing.optLong("triggerAtMs"));
                }
            }
            if (id.isEmpty()) id = "rem_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
            String title = spec.optString("title", "小可提醒").trim();
            if (title.isEmpty()) title = "小可提醒";
            String kind = spec.optString("kind", "countdown").trim();
            String tz = spec.optString("timeZone", "").trim();
            if (tz.isEmpty()) tz = ZoneId.systemDefault().getId();
            long now = spec.optLong("nowMs", System.currentTimeMillis());
            long triggerAtMs = spec.optLong("triggerAtMs", 0L);
            int minutes = spec.optInt("minutes", 2);
            int weekday = spec.optInt("weekday", 5);
            String timeStr = spec.optString("time", "20:00");

            if (triggerAtMs <= now) {
                if ("weekly".equals(kind)) {
                    int[] hm = NightReminderLogic.parseHourMinute(timeStr);
                    triggerAtMs = NightReminderLogic.computeNextWeeklyTriggerMs(weekday, hm[0], hm[1], tz, now);
                } else {
                    triggerAtMs = NightReminderLogic.computeCountdownTriggerMs(minutes, now);
                }
            }

            JSONObject item = new JSONObject();
            item.put("id", id);
            item.put("title", title.substring(0, Math.min(80, title.length())));
            String key = new SecureStore(context).loadKey();
            if (SecureStore.isAcceptableKey(key)) item.put("syncOwner", NightSyncStore.sha256Hex(key.trim()));
            item.put("kind", kind);
            item.put("minutes", minutes);
            item.put("weekday", weekday);
            item.put("time", timeStr);
            item.put("timeZone", tz);
            item.put("triggerAtMs", triggerAtMs);
            item.put("updatedAt", System.currentTimeMillis());

            if (!hasNotificationPermission(context)) {
                item.put("status", "permission_denied");
                saveItem(context, id, item);
                res.put("ok", false);
                res.put("id", id);
                res.put("status", "permission_denied");
                res.put("message", "未开启系统通知权限，无法在本机弹出提醒");
                return res;
            }

            boolean scheduled = scheduleAlarm(context, id, triggerAtMs);
            String status = scheduled ? "scheduled_local" : "saved";
            item.put("status", status);
            saveItem(context, id, item);

            res.put("ok", scheduled);
            res.put("id", id);
            res.put("status", status);
            res.put("triggerAtMs", triggerAtMs);
            res.put("timeZone", tz);
            res.put("item", item);
            if (!scheduled) {
                res.put("message", "已保存提醒，但本机系统闹钟排程失败");
            }
        } catch (Throwable t) {
            try {
                res.put("ok", false);
                res.put("status", "error");
                res.put("message", "提醒参数无效");
            } catch (Throwable ignored) { }
        }
        return res;
    }

    static synchronized JSONObject snooze(Context context, String id, int minutes) {
        JSONObject res = new JSONObject();
        try {
            JSONObject map = loadItems(context);
            JSONObject item = map.optJSONObject(id);
            if (item == null) {
                res.put("ok", false);
                res.put("status", "not_found");
                res.put("message", "未找到对应提醒");
                return res;
            }
            cancelAlarm(context, id);
            cancelNotification(context, id);
            if (!hasNotificationPermission(context)) {
                item.put("status", "permission_denied");
                saveItem(context, id, item);
                res.put("ok", false);
                res.put("id", id);
                res.put("status", "permission_denied");
                res.put("message", "未开启系统通知权限，无法延后提醒");
                return res;
            }
            long nextTrigger = NightReminderLogic.computeCountdownTriggerMs(Math.max(1, minutes), System.currentTimeMillis());
            item.put("triggerAtMs", nextTrigger);
            boolean scheduled = scheduleAlarm(context, id, nextTrigger);
            item.put("status", scheduled ? "snoozed" : "saved");
            item.put("updatedAt", System.currentTimeMillis());
            saveItem(context, id, item);
            res.put("ok", scheduled);
            if (!scheduled) res.put("message", "已保存延后时间，本机未确认排程。");
            res.put("id", id);
            res.put("status", item.getString("status"));
            res.put("triggerAtMs", nextTrigger);
        } catch (Throwable t) {
            try { res.put("ok", false); res.put("status", "error"); } catch (Throwable ignored) { }
        }
        return res;
    }

    static synchronized JSONObject cancel(Context context, String id) {
        JSONObject res = new JSONObject();
        try {
            cancelAlarm(context, id);
            cancelNotification(context, id);
            JSONObject map = loadItems(context);
            JSONObject item = map.optJSONObject(id);
            if (item == null) return res.put("ok", false).put("status", "not_found");
            item.put("status", "cancelled");
            saveItem(context, id, item);
            res.put("ok", true);
            res.put("id", id);
            res.put("status", "cancelled");
        } catch (Throwable t) {
            try { res.put("ok", false); res.put("status", "error"); } catch (Throwable ignored) { }
        }
        return res;
    }

    static synchronized JSONObject acknowledge(Context context, String id) {
        JSONObject res = new JSONObject();
        try {
            cancelNotification(context, id);
            if (id.startsWith("sub_")) {
                JSONObject subs = loadSubs(context);
                JSONObject sub = subs.optJSONObject(id.substring(4));
                if (sub == null || !sub.has("notificationState")) return res.put("ok", false).put("status", "not_found");
                sub.put("acknowledgedState", sub.getString("notificationState"));
                sub.put("status", "acknowledged");
                prefs(context).edit().putString(KEY_SUBS, subs.toString()).apply();
                JSONObject entry = loadItems(context).optJSONObject(id);
                if (entry != null) { entry.put("status", "acknowledged"); saveItem(context, id, entry); }
                return res.put("ok", true).put("id", id).put("status", "acknowledged");
            }
            JSONObject map = loadItems(context);
            JSONObject item = map.optJSONObject(id);
            if (item == null) return res.put("ok", false).put("status", "not_found");
            item.put("status", "acknowledged");
            item.put("acknowledgedAt", System.currentTimeMillis());
            saveItem(context, id, item);
            res.put("ok", true);
            res.put("id", id);
            res.put("status", "acknowledged");
        } catch (Throwable t) {
            try { res.put("ok", false); res.put("status", "error"); } catch (Throwable ignored) { }
        }
        return res;
    }

    /** 场景 23(原 35)：订阅状态变化检测（A, A, B, B 仅在 A->B 触发指定设备一次，勿扰延后/静默）。 */
    static synchronized JSONObject handleSubscriptionEvent(Context context, String jsonStr) {
        JSONObject res = new JSONObject();
        try {
            JSONObject ev = new JSONObject(jsonStr == null ? "{}" : jsonStr);
            String subId = ev.optString("subscription_id", ev.optString("id", "")).trim();
            String state = ev.optString("state", "").trim();
            String title = ev.optString("title", "订阅状态变化").trim();
            String message = ev.optString("message", "状态已更新为 " + state).trim();
            boolean subscribed = ev.optBoolean("subscribed", true);
            String targetDevice = ev.optString("target_device", "").trim();
            String thisDevice = localDeviceId(context);

            if (subId.isEmpty() || targetDevice.isEmpty() || !targetDevice.equals(thisDevice))
                return res.put("ok", false).put("status", "ignored_other_device");
            JSONObject subs = loadSubs(context);
            JSONObject record = subs.optJSONObject(subId);
            if (record == null) record = new JSONObject();
            String prevState = record.optString("lastTrustedState", "");

            boolean dnd = isDndActive(context);
            NightReminderLogic.SubscriptionAction decision = NightReminderLogic.evaluateSubscription(
                    prevState, state, subscribed, targetDevice, thisDevice, dnd);

            if (decision == NightReminderLogic.SubscriptionAction.IGNORED_WRONG_DEVICE) {
                res.put("ok", false); res.put("status", "ignored_other_device"); return res;
            }
            if (!state.isEmpty() && subscribed) {
                record.put("lastTrustedState", state);
            }
            record.put("subscribed", subscribed);
            record.put("updatedAt", System.currentTimeMillis());

            String status;
            boolean notified = false;
            if (decision == NightReminderLogic.SubscriptionAction.NOTIFY_ONCE) {
                if (!hasNotificationPermission(context)) {
                    status = "permission_denied";
                } else {
                    record.put("notificationState", state);
                    notified = postNotification(context, "sub_" + subId, title, message, false);
                    status = notified ? "delivered" : "permission_denied";
                }
            } else if (decision == NightReminderLogic.SubscriptionAction.DEFERRED_DND) {
                if (hasNotificationPermission(context)) {
                    record.put("notificationState", state);
                    notified = postNotification(context, "sub_" + subId, title, message + "（勿扰静默通知）", true);
                }
                status = notified ? "deferred_dnd" : "permission_denied";
            } else if (decision == NightReminderLogic.SubscriptionAction.IGNORED_UNSUBSCRIBED) {
                record.remove("lastTrustedState");
                status = "unsubscribed";
            } else if (decision == NightReminderLogic.SubscriptionAction.IGNORED_WRONG_DEVICE) {
                status = "ignored_other_device";
            } else {
                status = "unchanged";
            }
            if ("delivered".equals(status) || "deferred_dnd".equals(status) && hasNotificationPermission(context)) {
                JSONObject item = new JSONObject();
                String id = "sub_" + subId;
                item.put("id", id).put("title", title).put("kind", "subscription").put("status", status)
                        .put("triggerAtMs", System.currentTimeMillis()).put("deliveredAt", System.currentTimeMillis())
                        .put("syncOwner", prefs(context).getString("sync_owner", ""));
                saveItem(context, id, item);
            }
            record.put("status", status);
            subs.put(subId, record);
            prefs(context).edit().putString(KEY_SUBS, subs.toString()).apply();

            res.put("ok", true);
            res.put("id", subId);
            res.put("status", status);
            res.put("notified", notified);
            res.put("previousState", prevState);
            res.put("currentState", state);
        } catch (Throwable t) {
            try { res.put("ok", false); res.put("status", "error"); } catch (Throwable ignored) { }
        }
        return res;
    }

    static synchronized void onAlarmFired(Context context, String id) {
        if (id == null || id.isEmpty()) return;
        JSONObject map = loadItems(context);
        JSONObject item = map.optJSONObject(id);
        if (item == null) return;
        String currentStatus = item.optString("status", "");
        if ("cancelled".equals(currentStatus) || (!"weekly".equals(item.optString("kind"))
                && ("delivered".equals(currentStatus) || "acknowledged".equals(currentStatus)))) {
            return;
        }
        String title = item.optString("title", "小可提醒");
        if (System.currentTimeMillis() < item.optLong("triggerAtMs")) return; // obsolete delivery after a snooze or a weekly reschedule
        boolean silent = isDndActive(context);
        boolean posted = hasNotificationPermission(context)
                && postNotification(context, id, title, "到点提醒" + (silent ? "（勿扰静默）" : ""), silent);
        try {
            item.put("status", posted ? "delivered" : "permission_denied");
            if (posted) item.put("deliveredAt", System.currentTimeMillis());
            if ("weekly".equals(item.optString("kind"))) {
                int weekday = item.optInt("weekday", 5);
                int[] hm = NightReminderLogic.parseHourMinute(item.optString("time", "20:00"));
                String tz = item.optString("timeZone", ZoneId.systemDefault().getId());
                long nextMs = NightReminderLogic.computeNextWeeklyTriggerMs(weekday, hm[0], hm[1], tz, System.currentTimeMillis() + 1000L);
                item.put("nextTriggerAtMs", nextMs);
                item.put("triggerAtMs", nextMs);
                scheduleAlarm(context, id, nextMs);
            }
            item.put("updatedAt", System.currentTimeMillis());
            saveItem(context, id, item);
        } catch (Throwable ignored) { }
    }

    /** 开机或覆盖安装后重排所有尚未触发的本地提醒。 */
    static synchronized void rescheduleAll(Context context) {
        boolean canNotify = hasNotificationPermission(context);
        JSONObject map = loadItems(context);
        long now = System.currentTimeMillis();
        Iterator<String> it = map.keys();
        while (it.hasNext()) {
            String id = it.next();
            JSONObject item = map.optJSONObject(id);
            if (item == null) continue;
            String st = item.optString("status", "");
            boolean weekly = "weekly".equals(item.optString("kind"));
            if (!canNotify && !weekly) continue;
            // An initially denied reminder has no nextTriggerAtMs and was never armed.
            boolean continuingWeekly = weekly && ("delivered".equals(st) || "acknowledged".equals(st)
                    || ("permission_denied".equals(st) && item.has("nextTriggerAtMs")));
            if ("scheduled_local".equals(st) || "snoozed".equals(st) || continuingWeekly) {
                long triggerAt = item.optLong("triggerAtMs", 0L);
                if (triggerAt > now) {
                    scheduleAlarm(context, id, triggerAt);
                } else if (weekly) {
                    int weekday = item.optInt("weekday", 5);
                    int[] hm = NightReminderLogic.parseHourMinute(item.optString("time", "20:00"));
                    String tz = item.optString("timeZone", ZoneId.systemDefault().getId());
                    long nextMs = NightReminderLogic.computeNextWeeklyTriggerMs(weekday, hm[0], hm[1], tz, now);
                    try {
                        item.put("triggerAtMs", nextMs);
                        saveItem(context, id, item);
                    } catch (Throwable ignored) { }
                    scheduleAlarm(context, id, nextMs);
                }
            }
        }
    }

    static synchronized void watchRelease(Context context, boolean enabled) {
        SharedPreferences p = prefs(context);
        if (p.getBoolean("watch_release", false) == enabled) return;
        JSONObject subs = loadSubs(context);
        subs.remove("private-release");
        cancelNotification(context, "sub_private-release");
        if (!enabled) cancel(context, "sub_private-release");
        p.edit().putBoolean("watch_release", enabled).putString(KEY_SUBS, subs.toString()).apply();
    }

    // Only records created under the authenticated pairing are eligible. Older local reminders stay local.
    static synchronized JSONObject syncBatch(Context context, String owner) {
        SharedPreferences p = prefs(context);
        if (!owner.equals(p.getString("sync_owner", "")) || !p.getBoolean("sync_supported", false)) return null;
        JSONObject map = loadItems(context);
        JSONArray items = new JSONArray();
        try {
            Iterator<String> ids = map.keys();
            while (ids.hasNext() && items.length() < 4) {
                JSONObject item = map.optJSONObject(ids.next());
                if (item == null || !owner.equals(item.optString("syncOwner"))
                        || item.optLong("uploadedAt", -1) == item.optLong("updatedAt")) continue;
                items.put(new JSONObject(item, new String[]{"id","updatedAt","title","status","triggerAtMs"}));
            }
            return new JSONObject().put("items", items).put("watchRelease", p.getBoolean("watch_release", false));
        } catch (Exception ignored) { return null; }
    }

    static synchronized void syncAccepted(Context context, String owner, JSONObject sent, NightSyncClient.SyncResponse response) {
        SharedPreferences p = prefs(context);
        String previousOwner = p.getString("sync_owner", "");
        if (!previousOwner.isEmpty() && !owner.equals(previousOwner)) watchRelease(context, false);
        p.edit().putString("sync_owner", owner).putString(KEY_DEVICE_ID, response.device)
                .putBoolean("sync_supported", response.acceptsReminders).apply();
        if (!response.acceptsReminders || sent == null) return;
        try {
            JSONObject map = loadItems(context);
            JSONArray items = sent.getJSONArray("items");
            for (int i = 0; i < items.length(); i++) {
                JSONObject entry = items.getJSONObject(i);
                JSONObject original = map.optJSONObject(entry.getString("id"));
                if (original != null && owner.equals(original.optString("syncOwner")))
                    original.put("uploadedAt", entry.getLong("updatedAt"));
            }
            if (items.length() > 0) p.edit().putString(KEY_ITEMS, map.toString()).apply();
            if (sent.optBoolean("watchRelease") && p.getBoolean("watch_release", false) && response.releaseState != null) {
                String state = response.releaseState;
                handleSubscriptionEvent(context, new JSONObject().put("id", "private-release").put("state", state)
                        .put("target_device", response.device).put("title", "小可私人版更新")
                        .put("message", "发布目录出现版本 " + state.split("/")[0]).toString());
            }
        } catch (Exception ignored) { /* Keep unsent records pending. */ }
    }

    private static boolean hasNotificationPermission(Context context) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null || !nm.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= 33) {
            return context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
        }
        return true;
    }

    private static boolean isDndActive(Context context) {
        if (prefs(context).getBoolean(KEY_DND_QUIET, false)) return true;
        try {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm != null) {
                int filter = nm.getCurrentInterruptionFilter();
                return filter != NotificationManager.INTERRUPTION_FILTER_ALL
                        && filter != NotificationManager.INTERRUPTION_FILTER_UNKNOWN;
            }
        } catch (Throwable ignored) { }
        return false;
    }

    private static boolean canScheduleExact(Context context) {
        AlarmManager am = context.getSystemService(AlarmManager.class);
        if (am == null) return false;
        if (Build.VERSION.SDK_INT >= 31) {
            try { return am.canScheduleExactAlarms(); } catch (Throwable ignored) { return false; }
        }
        return true;
    }

    private static boolean scheduleAlarm(Context context, String id, long triggerAtMs) {
        AlarmManager am = context.getSystemService(AlarmManager.class);
        if (am == null) return false;
        PendingIntent pi = alarmPendingIntent(context, id);
        try {
            if (canScheduleExact(context)) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi);
            } else {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi);
            }
            return true;
        } catch (SecurityException se) {
            try {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi);
                return true;
            } catch (Throwable ignored) {
                return false;
            }
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static void cancelAlarm(Context context, String id) {
        AlarmManager am = context.getSystemService(AlarmManager.class);
        if (am == null) return;
        try {
            am.cancel(alarmPendingIntent(context, id));
        } catch (Throwable ignored) { }
    }

    private static PendingIntent alarmPendingIntent(Context context, String id) {
        Intent intent = new Intent(context, NightReminderReceiver.class)
                .setData(android.net.Uri.fromParts("night-reminder", id, null))
                .setAction(NightReminderReceiver.ACTION_FIRE)
                .putExtra(NightReminderReceiver.EXTRA_ID, id);
        return PendingIntent.getBroadcast(
                context.getApplicationContext(),
                notificationIdFor(id),
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static boolean postNotification(Context context, String id, String title, String body, boolean silent) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return false;
        String channelId = silent ? CHANNEL_SILENT : CHANNEL_ALERT;
        if (nm.getNotificationChannel(channelId) == null) {
            NotificationChannel ch = new NotificationChannel(
                    channelId,
                    silent ? "静默提醒通知" : "小可日程与提醒",
                    silent ? NotificationManager.IMPORTANCE_LOW : NotificationManager.IMPORTANCE_HIGH);
            if (silent) ch.setSound(null, null);
            nm.createNotificationChannel(ch);
        }
        if (nm.getNotificationChannel(channelId).getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
        int notifId = notificationIdFor(id);
        Intent openIntent = new Intent(context, NightHostActivity.class)
                .setAction(Intent.ACTION_MAIN)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentPi = PendingIntent.getActivity(context, notifId, openIntent, PendingIntent.FLAG_IMMUTABLE);

        Intent ackIntent = new Intent(context, NightReminderReceiver.class)
                .setData(android.net.Uri.fromParts("night-reminder", id, null))
                .setAction(NightReminderReceiver.ACTION_ACK)
                .putExtra(NightReminderReceiver.EXTRA_ID, id);
        PendingIntent ackPi = PendingIntent.getBroadcast(
                context, notifId + 1, ackIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent snoozeIntent = new Intent(context, NightReminderReceiver.class)
                .setData(android.net.Uri.fromParts("night-reminder", id, null))
                .setAction(NightReminderReceiver.ACTION_SNOOZE)
                .putExtra(NightReminderReceiver.EXTRA_ID, id);
        PendingIntent snoozePi = PendingIntent.getBroadcast(
                context, notifId + 2, snoozeIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder builder = new Notification.Builder(context, channelId)
                .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
                .setContentTitle(title)
                .setContentText(body)
                .setAutoCancel(true)
                .setContentIntent(contentPi)
                .addAction(new Notification.Action.Builder(null, "知道了", ackPi).build())
                .addAction(new Notification.Action.Builder(null, "延后 5 分钟", snoozePi).build());
        nm.notify(id, notifId, builder.build());
        return true;
    }

    private static void cancelNotification(Context context, String id) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) { nm.cancel(id, notificationIdFor(id)); nm.cancel(notificationIdFor(id)); }
    }

    private static int notificationIdFor(String id) {
        return 23000 + Math.abs((id == null ? 0 : id.hashCode()) % 4000);
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static String localDeviceId(Context context) {
        SharedPreferences p = prefs(context);
        String id = p.getString(KEY_DEVICE_ID, "");
        return id == null ? "" : id;
    }

    private static JSONObject loadItems(Context context) {
        try {
            return new JSONObject(prefs(context).getString(KEY_ITEMS, "{}"));
        } catch (Throwable ignored) {
            return new JSONObject();
        }
    }

    private static JSONObject loadSubs(Context context) {
        try {
            return new JSONObject(prefs(context).getString(KEY_SUBS, "{}"));
        } catch (Throwable ignored) {
            return new JSONObject();
        }
    }

    private static void saveItem(Context context, String id, JSONObject item) {
        JSONObject map = loadItems(context);
        try {
            JSONObject prior = map.optJSONObject(id);
            long version = System.currentTimeMillis();
            if (prior != null) version = Math.max(version, prior.optLong("updatedAt") + 1);
            item.put("updatedAt", version);
            map.put(id, item);
            prefs(context).edit().putString(KEY_ITEMS, map.toString()).apply();
        } catch (Throwable ignored) { }
    }
}
