package cc.hahaxiong.xiaoke.night;

import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * 日程冲突检测、空闲时段推荐与时区格式化纯算法层（零 Android 依赖，可宿主直测）。
 */
final class NightCalendarLogic {

    static final class TimeSlot {
        final String eventId;
        final String title;
        final long startMs;
        final long endMs;

        TimeSlot(String eventId, String title, long startMs, long endMs) {
            this.eventId = eventId == null ? "" : eventId;
            this.title = title == null ? "" : title;
            this.startMs = startMs;
            this.endMs = endMs;
        }
    }

    private static final long STEP_MS = 30L * 60_000L;

    private NightCalendarLogic() {}

    static List<TimeSlot> findConflicts(List<TimeSlot> existing, long startMs, long endMs, String excludeEventId) {
        List<TimeSlot> conflicts = new ArrayList<TimeSlot>();
        if (existing == null || endMs <= startMs) return conflicts;
        String skip = excludeEventId == null ? "" : excludeEventId.trim();
        for (TimeSlot slot : existing) {
            if (slot == null) continue;
            if (!skip.isEmpty() && skip.equals(slot.eventId)) continue;
            if (slot.startMs < endMs && slot.endMs > startMs) {
                conflicts.add(slot);
            }
        }
        Collections.sort(conflicts, new Comparator<TimeSlot>() {
            @Override
            public int compare(TimeSlot a, TimeSlot b) {
                return Long.compare(a.startMs, b.startMs);
            }
        });
        return conflicts;
    }

    static List<TimeSlot> suggestFreeSlots(
            List<TimeSlot> existing,
            long desiredStartMs,
            long durationMs,
            String excludeEventId,
            int maxSuggestions) {
        List<TimeSlot> suggestions = new ArrayList<TimeSlot>();
        if (durationMs <= 0L || maxSuggestions <= 0) return suggestions;
        long cursor = desiredStartMs;
        int attempts = 0;
        while (suggestions.size() < maxSuggestions && attempts < 48) {
            attempts++;
            List<TimeSlot> hit = findConflicts(existing, cursor, cursor + durationMs, excludeEventId);
            if (hit.isEmpty()) {
                suggestions.add(new TimeSlot("", "", cursor, cursor + durationMs));
                cursor += Math.max(STEP_MS, durationMs);
            } else {
                long latestEnd = cursor + STEP_MS;
                for (TimeSlot c : hit) {
                    if (c.endMs > latestEnd) latestEnd = c.endMs;
                }
                cursor = alignUp(latestEnd, STEP_MS);
            }
        }
        return suggestions;
    }

    static String formatIsoInZone(long epochMs, String tzId) {
        ZoneId zone;
        try {
            zone = (tzId != null && !tzId.trim().isEmpty()) ? ZoneId.of(tzId.trim()) : ZoneId.systemDefault();
        } catch (Throwable ignored) {
            zone = ZoneId.of("Asia/Shanghai");
        }
        return Instant.ofEpochMilli(epochMs).atZone(zone).format(DateTimeFormatter.ISO_OFFSET_DATE_TIME);
    }

    private static long alignUp(long value, long step) {
        if (step <= 0L) return value;
        long rem = value % step;
        return rem == 0L ? value : value + (step - rem);
    }
}
