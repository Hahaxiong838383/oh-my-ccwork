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
 * - 使用 AlarmManager 精确/允许空闲唤醒闹钟，锁屏与飞行模式下仍可准点投递系统通知；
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
            if (item != null) arr.put(item);
        }
        return arr.toString();
    }

    static synchronized JSONObject scheduleFromJson(Context context, String jsonStr) {
        JSONObject res = new JSONObject();
        try {
            JSONObject spec = new JSONObject(jsonStr == null ? "{}" : jsonStr);
            String id = spec.optString("id", "").trim();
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
            item.put("title", title);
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
            item.put("status", "snoozed");
            item.put("updatedAt", System.currentTimeMillis());
            saveItem(context, id, item);
            scheduleAlarm(context, id, nextTrigger);

            res.put("ok", true);
            res.put("id", id);
            res.put("status", "snoozed");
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
            if (item != null) {
                item.put("status", "cancelled");
                item.put("updatedAt", System.currentTimeMillis());
                saveItem(context, id, item);
            }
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
            JSONObject map = loadItems(context);
            JSONObject item = map.optJSONObject(id);
            if (item != null) {
                item.put("status", "acknowledged");
                item.put("acknowledgedAt", System.currentTimeMillis());
                item.put("updatedAt", System.currentTimeMillis());
                saveItem(context, id, item);
            }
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

            JSONObject subs = loadSubs(context);
            JSONObject record = subs.optJSONObject(subId);
            if (record == null) record = new JSONObject();
            String prevState = record.optString("lastTrustedState", "");

            boolean dnd = isDndActive(context);
            NightReminderLogic.SubscriptionAction decision = NightReminderLogic.evaluateSubscription(
                    prevState, state, subscribed, targetDevice, thisDevice, dnd);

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
                    postNotification(context, "sub_" + subId, title, message, false);
                    status = "delivered";
                    notified = true;
                }
            } else if (decision == NightReminderLogic.SubscriptionAction.DEFERRED_DND) {
                if (hasNotificationPermission(context)) {
                    postNotification(context, "sub_" + subId, title, message + "（勿扰静默通知）", true);
                }
                status = "deferred_dnd";
            } else if (decision == NightReminderLogic.SubscriptionAction.IGNORED_UNSUBSCRIBED) {
                status = "unsubscribed";
            } else if (decision == NightReminderLogic.SubscriptionAction.IGNORED_WRONG_DEVICE) {
                status = "ignored_other_device";
            } else {
                status = "unchanged";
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
        if ("cancelled".equals(currentStatus) || "acknowledged".equals(currentStatus)) {
            return;
        }
        String title = item.optString("title", "小可提醒");
        boolean silent = isDndActive(context);
        if (hasNotificationPermission(context)) {
            postNotification(context, id, title, "到点提醒" + (silent ? "（勿扰静默）" : ""), silent);
            try {
                item.put("status", "delivered");
                item.put("deliveredAt", System.currentTimeMillis());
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
    }

    /** 开机或覆盖安装后重排所有尚未触发的本地提醒。 */
    static synchronized void rescheduleAll(Context context) {
        if (!hasNotificationPermission(context)) return;
        JSONObject map = loadItems(context);
        long now = System.currentTimeMillis();
        Iterator<String> it = map.keys();
        while (it.hasNext()) {
            String id = it.next();
            JSONObject item = map.optJSONObject(id);
            if (item == null) continue;
            String st = item.optString("status", "");
            if ("scheduled_local".equals(st) || "snoozed".equals(st)) {
                long triggerAt = item.optLong("triggerAtMs", 0L);
                if (triggerAt > now) {
                    scheduleAlarm(context, id, triggerAt);
                } else if ("weekly".equals(item.optString("kind"))) {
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
                .setAction(NightReminderReceiver.ACTION_FIRE)
                .putExtra(NightReminderReceiver.EXTRA_ID, id);
        return PendingIntent.getBroadcast(
                context.getApplicationContext(),
                notificationIdFor(id),
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static void postNotification(Context context, String id, String title, String body, boolean silent) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return;
        String channelId = silent ? CHANNEL_SILENT : CHANNEL_ALERT;
        if (nm.getNotificationChannel(channelId) == null) {
            NotificationChannel ch = new NotificationChannel(
                    channelId,
                    silent ? "静默提醒通知" : "小可日程与提醒",
                    silent ? NotificationManager.IMPORTANCE_LOW : NotificationManager.IMPORTANCE_HIGH);
            if (silent) ch.setSound(null, null);
            nm.createNotificationChannel(ch);
        }
        int notifId = notificationIdFor(id);
        Intent openIntent = new Intent(context, NightHostActivity.class)
                .setAction(Intent.ACTION_MAIN)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentPi = PendingIntent.getActivity(context, notifId, openIntent, PendingIntent.FLAG_IMMUTABLE);

        Intent ackIntent = new Intent(context, NightReminderReceiver.class)
                .setAction(NightReminderReceiver.ACTION_ACK)
                .putExtra(NightReminderReceiver.EXTRA_ID, id);
        PendingIntent ackPi = PendingIntent.getBroadcast(
                context, notifId + 1, ackIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent snoozeIntent = new Intent(context, NightReminderReceiver.class)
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
        nm.notify(notifId, builder.build());
    }

    private static void cancelNotification(Context context, String id) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(notificationIdFor(id));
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
        if (id == null || id.isEmpty()) {
            id = "s24-" + UUID.randomUUID().toString().replace("-", "").substring(0, 8);
            p.edit().putString(KEY_DEVICE_ID, id).apply();
        }
        return id;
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
            map.put(id, item);
            prefs(context).edit().putString(KEY_ITEMS, map.toString()).apply();
        } catch (Throwable ignored) { }
    }
}
