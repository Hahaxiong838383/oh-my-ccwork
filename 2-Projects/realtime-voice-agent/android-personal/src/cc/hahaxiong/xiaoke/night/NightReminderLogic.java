package cc.hahaxiong.xiaoke.night;

import java.time.DayOfWeek;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.temporal.TemporalAdjusters;

/**
 * 提醒与订阅的纯算法层（零 Android 依赖，可直接在宿主 JDK 跑单元测试）：
 * - 倒计时按时长计算；
 * - 周重复提醒按当地 IANA 时区计算（如每周五 20:00 跨两周）；
 * - 订阅状态机严格按 (subscribed, targetDevice, lastTrustedState, dndActive) 判定。
 */
final class NightReminderLogic {

    enum SubscriptionAction {
        NOTIFY_ONCE,
        DEFERRED_DND,
        IGNORED_UNCHANGED,
        IGNORED_UNSUBSCRIBED,
        IGNORED_WRONG_DEVICE
    }

    private NightReminderLogic() {}

    static long computeCountdownTriggerMs(int minutes, long nowMs) {
        int clamped = Math.max(1, Math.min(10080, minutes));
        return nowMs + clamped * 60_000L;
    }

    /**
     * 计算下一次每周固定星期与时间的触发毫秒时间戳（严格大于 nowMs）。
     * @param isoWeekday 1=周一 .. 7=周日
     * @param hour 0..23
     * @param minute 0..59
     * @param tzId IANA 时区 ID（如 Asia/Shanghai）
     * @param nowMs 当前时间戳（毫秒，可注入测试时钟）
     */
    static long computeNextWeeklyTriggerMs(int isoWeekday, int hour, int minute, String tzId, long nowMs) {
        int safeDay = Math.max(1, Math.min(7, isoWeekday));
        int safeHour = Math.max(0, Math.min(23, hour));
        int safeMin = Math.max(0, Math.min(59, minute));
        ZoneId zone;
        try {
            zone = (tzId != null && !tzId.trim().isEmpty()) ? ZoneId.of(tzId.trim()) : ZoneId.systemDefault();
        } catch (Throwable ignored) {
            zone = ZoneId.of("Asia/Shanghai");
        }
        ZonedDateTime now = Instant.ofEpochMilli(nowMs).atZone(zone);
        DayOfWeek targetDow = DayOfWeek.of(safeDay);
        LocalDate candidateDate = now.toLocalDate().with(TemporalAdjusters.nextOrSame(targetDow));
        ZonedDateTime candidate = ZonedDateTime.of(candidateDate, LocalTime.of(safeHour, safeMin), zone);
        if (!candidate.toInstant().isAfter(Instant.ofEpochMilli(nowMs))) {
            candidate = ZonedDateTime.of(candidateDate.plusWeeks(1), LocalTime.of(safeHour, safeMin), zone);
        }
        return candidate.toInstant().toEpochMilli();
    }

    static int[] parseHourMinute(String hhmm) {
        int hour = 20, minute = 0;
        if (hhmm != null) {
            String[] parts = hhmm.trim().split(":");
            if (parts.length >= 2) {
                try {
                    hour = Math.max(0, Math.min(23, Integer.parseInt(parts[0].trim())));
                    minute = Math.max(0, Math.min(59, Integer.parseInt(parts[1].trim())));
                } catch (NumberFormatException ignored) { }
            }
        }
        return new int[]{hour, minute};
    }

    static SubscriptionAction evaluateSubscription(
            String prevTrustedState,
            String nextState,
            boolean subscribed,
            String targetDeviceId,
            String thisDeviceId,
            boolean dndActive) {
        if (!subscribed) {
            return SubscriptionAction.IGNORED_UNSUBSCRIBED;
        }
        if (targetDeviceId != null && !targetDeviceId.trim().isEmpty()
                && thisDeviceId != null && !thisDeviceId.trim().isEmpty()
                && !targetDeviceId.trim().equals(thisDeviceId.trim())) {
            return SubscriptionAction.IGNORED_WRONG_DEVICE;
        }
        String normPrev = prevTrustedState == null ? "" : prevTrustedState.trim();
        String normNext = nextState == null ? "" : nextState.trim();
        if (normNext.isEmpty() || normNext.equals(normPrev)) {
            return SubscriptionAction.IGNORED_UNCHANGED;
        }
        // First observation establishes baseline unless prevTrustedState was explicitly set to a prior state.
        if (normPrev.isEmpty()) {
            return SubscriptionAction.IGNORED_UNCHANGED;
        }
        if (dndActive) {
            return SubscriptionAction.DEFERRED_DND;
        }
        return SubscriptionAction.NOTIFY_ONCE;
    }
}
