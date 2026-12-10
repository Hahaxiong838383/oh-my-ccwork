package cc.hahaxiong.xiaoke.night;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.provider.CalendarContract;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;

/**
 * 场景 24：S24 系统私人日历原生接入（Android CalendarContract）。
 * - 严格区分 no_read_permission / read_only / conflict / write_failed；
 * - 写入前读取目标时段并检测重叠，冲突时绝不写入，返回具体可选空闲时段；
 * - 创建写入 UTC 毫秒与显式 IANA 时区；修改按外部 eventId 原地更新（ID 保持不变、旧时段释放）。
 */
final class NightCalendarManager {

    private static final String PREFS = "night_calendar_v1";
    // Older builds auto-selected the first writable calendar. Only a manual selection sets this key.
    private static final String KEY_SELECTED_CALENDAR = "owner_selected_calendar_id";

    // CalendarProvider accepts a selection on the collection URI. Keep both IDs
    // in that selection so a stale event cannot modify another calendar.
    private static final String SELECT_EVENT = CalendarContract.Events._ID + "=? AND "
            + CalendarContract.Events.CALENDAR_ID + "=?";

    private NightCalendarManager() {}

    static boolean hasReadPermission(Context context) {
        return context.checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean hasWritePermission(Context context) {
        return context.checkSelfPermission(Manifest.permission.WRITE_CALENDAR) == PackageManager.PERMISSION_GRANTED;
    }

    static JSONObject listCalendars(Context context) {
        JSONObject out = new JSONObject();
        try {
            if (!hasReadPermission(context)) {
                out.put("ok", false);
                out.put("code", "no_read_permission");
                out.put("message", "未授予系统日历读取权限，请先授权");
                return out;
            }
            boolean hasWrite = hasWritePermission(context);
            long savedId = prefs(context).getLong(KEY_SELECTED_CALENDAR, -1L);
            long selectedId = -1L;
            JSONArray list = new JSONArray();
            String[] projection = new String[]{
                    CalendarContract.Calendars._ID,
                    CalendarContract.Calendars.CALENDAR_DISPLAY_NAME,
                    CalendarContract.Calendars.ACCOUNT_NAME,
                    CalendarContract.Calendars.ACCOUNT_TYPE,
                    CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL,
                    CalendarContract.Calendars.CALENDAR_TIME_ZONE
            };
            Cursor c = context.getContentResolver().query(
                    CalendarContract.Calendars.CONTENT_URI, projection, null, null, null);
            if (c != null) {
                try {
                    while (c.moveToNext()) {
                        long id = c.getLong(0);
                        String name = c.getString(1);
                        String acct = c.getString(2);
                        String type = c.getString(3);
                        int access = c.getInt(4);
                        String tz = c.getString(5);
                        boolean writable = hasWrite && access >= CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR;
                        JSONObject item = new JSONObject();
                        item.put("id", id);
                        item.put("displayName", name == null ? "日历" : name);
                        item.put("accountName", acct == null ? "" : acct);
                        item.put("accountType", type == null ? "" : type);
                        item.put("accessLevel", access);
                        item.put("writable", writable);
                        item.put("timeZone", tz == null || tz.isEmpty() ? ZoneId.systemDefault().getId() : tz);
                        list.put(item);
                        if (id == savedId) selectedId = id;
                    }
                } finally {
                    c.close();
                }
            }
            out.put("ok", true);
            out.put("code", "ok");
            out.put("hasWritePermission", hasWrite);
            out.put("selectedCalendarId", selectedId);
            out.put("calendars", list);
        } catch (Throwable t) {
            try {
                out.put("ok", false);
                out.put("code", "read_failed");
                out.put("message", "读取系统日历列表失败");
            } catch (Throwable ignored) { }
        }
        return out;
    }

    static JSONObject selectCalendar(Context context, String rawId) {
        JSONObject out = new JSONObject();
        try {
            long id = Long.parseLong(rawId == null ? "" : rawId.trim());
            JSONObject available = listCalendars(context);
            if (!available.optBoolean("ok")) return available;
            boolean found = false;
            JSONArray calendarList = available.getJSONArray("calendars");
            for (int i = 0; i < calendarList.length(); i++) {
                if (calendarList.getJSONObject(i).optLong("id", -1L) == id) found = true;
            }
            if (!found || id < 0) return errorJson("invalid_calendar_id", "找不到这个日历");
            prefs(context).edit().putLong(KEY_SELECTED_CALENDAR, id).apply();
            out.put("ok", true);
            out.put("selectedCalendarId", id);
        } catch (Throwable t) {
            try {
                out.put("ok", false);
                out.put("code", "invalid_calendar_id");
            } catch (Throwable ignored) { }
        }
        return out;
    }

    static JSONObject queryEvents(Context context, String jsonStr) {
        JSONObject out = new JSONObject();
        try {
            if (!hasReadPermission(context)) {
                out.put("ok", false);
                out.put("code", "no_read_permission");
                out.put("message", "未授予系统日历读取权限");
                return out;
            }
            JSONObject req = new JSONObject(jsonStr == null ? "{}" : jsonStr);
            long calId = resolveCalendarId(context, req);
            if (calId < 0) return errorJson("no_calendar", "请先选择要用的私人日历");
            long startMs = req.optLong("startMs", System.currentTimeMillis());
            long endMs = req.optLong("endMs", startMs + 24L * 3600_000L);
            String tz = req.optString("timeZone", ZoneId.systemDefault().getId());
            List<NightCalendarLogic.TimeSlot> slots = readInstances(context, calId, startMs, endMs);
            JSONArray arr = new JSONArray();
            for (NightCalendarLogic.TimeSlot s : slots) {
                JSONObject item = new JSONObject();
                item.put("eventId", s.eventId);
                item.put("title", s.title);
                item.put("startMs", s.startMs);
                item.put("endMs", s.endMs);
                item.put("startIso", NightCalendarLogic.formatIsoInZone(s.startMs, tz));
                item.put("endIso", NightCalendarLogic.formatIsoInZone(s.endMs, tz));
                arr.put(item);
            }
            out.put("ok", true);
            out.put("calendarId", calId);
            out.put("timeZone", tz);
            out.put("events", arr);
        } catch (Throwable t) {
            try {
                out.put("ok", false);
                out.put("code", "read_failed");
                out.put("message", "读取日程失败");
            } catch (Throwable ignored) { }
        }
        return out;
    }

    static JSONObject createEvent(Context context, String jsonStr) {
        return writeEvent(context, jsonStr, false);
    }

    static JSONObject updateEvent(Context context, String jsonStr) {
        return writeEvent(context, jsonStr, true);
    }

    static JSONObject deleteEvent(Context context, String jsonStr) {
        JSONObject out = new JSONObject();
        try {
            if (!hasReadPermission(context)) {
                return errorJson("no_read_permission", "未授予系统日历读取权限");
            }
            if (!hasWritePermission(context)) {
                return errorJson("read_only", "当前日历为只读权限，无法删除日程");
            }
            JSONObject req = new JSONObject(jsonStr == null ? "{}" : jsonStr);
            long calId = resolveCalendarId(context, req);
            if (calId < 0 || !isCalendarWritable(context, calId)) return errorJson("no_calendar", "请先选择可写的私人日历");
            long eventId = Long.parseLong(req.optString("eventId", "").trim());
            int rows = context.getContentResolver().delete(CalendarContract.Events.CONTENT_URI, SELECT_EVENT,
                    new String[]{String.valueOf(eventId), String.valueOf(calId)});
            out.put("ok", rows > 0);
            out.put("code", rows > 0 ? "deleted" : "not_found");
            out.put("eventId", String.valueOf(eventId));
        } catch (Throwable t) {
            return errorJson("write_failed", "删除日程失败");
        }
        return out;
    }

    private static JSONObject writeEvent(Context context, String jsonStr, boolean isUpdate) {
        try {
            if (!hasReadPermission(context)) {
                return errorJson("no_read_permission", "未授予系统日历读取权限，无法检查日程冲突");
            }
            if (!hasWritePermission(context)) {
                return errorJson("read_only", "当前日历为只读权限，无法创建或修改日程");
            }
            JSONObject req = new JSONObject(jsonStr == null ? "{}" : jsonStr);
            long calId = resolveCalendarId(context, req);
            if (calId < 0) {
                return errorJson("no_calendar", "尚未选择可用的私人日历");
            }
            if (!isCalendarWritable(context, calId)) {
                return errorJson("read_only", "所选系统日历为只读权限，无法写入日程");
            }
            String title = req.optString("title", "").trim();
            long startMs = req.optLong("startMs", 0L);
            long endMs = req.optLong("endMs", 0L);
            String tz = req.optString("timeZone", "").trim();
            if (tz.isEmpty()) tz = ZoneId.systemDefault().getId();
            String description = req.optString("description", "");
            String eventIdStr = req.optString("eventId", "").trim();
            if (title.isEmpty() || startMs <= 0L || endMs <= startMs) {
                return errorJson("invalid_params", "日程标题或时间范围无效");
            }
            if (isUpdate && eventIdStr.isEmpty()) {
                return errorJson("invalid_params", "修改日程缺少外部事件 ID");
            }

            // Read target window + 6 hours ahead to detect conflicts and propose concrete free slots.
            List<NightCalendarLogic.TimeSlot> existing = readInstances(
                    context, calId, startMs - 60_000L, endMs + 6L * 3600_000L);
            List<NightCalendarLogic.TimeSlot> conflicts = NightCalendarLogic.findConflicts(
                    existing, startMs, endMs, isUpdate ? eventIdStr : "");
            if (!conflicts.isEmpty()) {
                JSONObject conflictRes = new JSONObject();
                conflictRes.put("ok", false);
                conflictRes.put("code", "conflict");
                conflictRes.put("message", "目标时段已有其他日程，未写入新事件");
                conflictRes.put("timeZone", tz);
                conflictRes.put("conflicts", slotsToJson(conflicts, tz));
                List<NightCalendarLogic.TimeSlot> suggestions = NightCalendarLogic.suggestFreeSlots(
                        existing, startMs, endMs - startMs, isUpdate ? eventIdStr : "", 3);
                conflictRes.put("suggestions", slotsToJson(suggestions, tz));
                return conflictRes;
            }

            ContentResolver cr = context.getContentResolver();
            ContentValues values = new ContentValues();
            values.put(CalendarContract.Events.TITLE, title);
            values.put(CalendarContract.Events.DTSTART, startMs);
            values.put(CalendarContract.Events.DTEND, endMs);
            values.put(CalendarContract.Events.EVENT_TIMEZONE, tz);
            if (!description.isEmpty()) {
                values.put(CalendarContract.Events.DESCRIPTION, description);
            }

            String finalEventId;
            if (isUpdate) {
                long eid = Long.parseLong(eventIdStr);
                int updated = cr.update(CalendarContract.Events.CONTENT_URI, values, SELECT_EVENT,
                        new String[]{String.valueOf(eid), String.valueOf(calId)});
                if (updated <= 0) {
                    return errorJson("write_failed", "未能更新指定日程事件");
                }
                finalEventId = String.valueOf(eid);
            } else {
                values.put(CalendarContract.Events.CALENDAR_ID, calId);
                Uri inserted = cr.insert(CalendarContract.Events.CONTENT_URI, values);
                if (inserted == null || inserted.getLastPathSegment() == null) {
                    return errorJson("write_failed", "系统日历写入失败");
                }
                finalEventId = inserted.getLastPathSegment();
            }

            JSONObject ok = new JSONObject();
            ok.put("ok", true);
            ok.put("code", isUpdate ? "updated" : "created");
            ok.put("eventId", finalEventId);
            ok.put("calendarId", calId);
            ok.put("title", title);
            ok.put("startMs", startMs);
            ok.put("endMs", endMs);
            ok.put("durationMinutes", Math.max(1L, (endMs - startMs) / 60_000L));
            ok.put("timeZone", tz);
            ok.put("startIso", NightCalendarLogic.formatIsoInZone(startMs, tz));
            ok.put("endIso", NightCalendarLogic.formatIsoInZone(endMs, tz));
            return ok;
        } catch (SecurityException se) {
            return errorJson("read_only", "系统日历写入权限不足");
        } catch (Throwable t) {
            return errorJson("write_failed", "写入系统日历失败");
        }
    }

    private static List<NightCalendarLogic.TimeSlot> readInstances(
            Context context, long calId, long startMs, long endMs) {
        List<NightCalendarLogic.TimeSlot> slots = new ArrayList<NightCalendarLogic.TimeSlot>();
        Uri.Builder builder = CalendarContract.Instances.CONTENT_URI.buildUpon();
        ContentUris.appendId(builder, startMs);
        ContentUris.appendId(builder, endMs);
        String[] projection = new String[]{
                CalendarContract.Instances.EVENT_ID,
                CalendarContract.Instances.TITLE,
                CalendarContract.Instances.BEGIN,
                CalendarContract.Instances.END,
                CalendarContract.Instances.STATUS,
                CalendarContract.Instances.AVAILABILITY
        };
        String selection = calId >= 0 ? (CalendarContract.Instances.CALENDAR_ID + "=?") : null;
        String[] args = calId >= 0 ? new String[]{String.valueOf(calId)} : null;
        Cursor c = context.getContentResolver().query(builder.build(), projection, selection, args, null);
        if (c != null) {
            try {
                while (c.moveToNext()) {
                    int status = c.getInt(4);
                    int avail = c.getInt(5);
                    if (status == CalendarContract.Events.STATUS_CANCELED) continue;
                    if (avail == CalendarContract.Events.AVAILABILITY_FREE) continue;
                    slots.add(new NightCalendarLogic.TimeSlot(
                            String.valueOf(c.getLong(0)),
                            c.getString(1),
                            c.getLong(2),
                            c.getLong(3)));
                }
            } finally {
                c.close();
            }
        }
        return slots;
    }

    private static boolean isCalendarWritable(Context context, long calId) {
        String[] proj = new String[]{CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL};
        Cursor c = context.getContentResolver().query(
                CalendarContract.Calendars.CONTENT_URI,
                proj,
                CalendarContract.Calendars._ID + "=?",
                new String[]{String.valueOf(calId)},
                null);
        if (c == null) return false;
        try {
            if (!c.moveToFirst()) return false;
            return c.getInt(0) >= CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR;
        } finally {
            c.close();
        }
    }

    private static long resolveCalendarId(Context context, JSONObject req) {
        long fromReq = req.optLong("calendarId", -1L);
        long saved = prefs(context).getLong(KEY_SELECTED_CALENDAR, -1L);
        return saved >= 0 && (fromReq < 0 || fromReq == saved) ? saved : -1L;
    }

    private static JSONArray slotsToJson(List<NightCalendarLogic.TimeSlot> slots, String tz) throws Exception {
        JSONArray arr = new JSONArray();
        for (NightCalendarLogic.TimeSlot s : slots) {
            JSONObject obj = new JSONObject();
            if (!s.eventId.isEmpty()) obj.put("eventId", s.eventId);
            if (!s.title.isEmpty()) obj.put("title", s.title);
            obj.put("startMs", s.startMs);
            obj.put("endMs", s.endMs);
            obj.put("durationMinutes", Math.max(1L, (s.endMs - s.startMs) / 60_000L));
            obj.put("timeZone", tz);
            obj.put("startIso", NightCalendarLogic.formatIsoInZone(s.startMs, tz));
            obj.put("endIso", NightCalendarLogic.formatIsoInZone(s.endMs, tz));
            arr.put(obj);
        }
        return arr;
    }

    private static JSONObject errorJson(String code, String message) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("ok", false);
            obj.put("code", code);
            obj.put("message", message);
        } catch (Throwable ignored) { }
        return obj;
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
