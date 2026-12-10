package cc.hahaxiong.xiaoke.night;

import java.time.Instant;
import java.time.ZonedDateTime;
import java.util.Arrays;
import java.util.List;

/**
 * 宿主 JDK 21 单元测试：覆盖场景 23（周重复跨两周、订阅 A/A/B/B 去重与勿扰/退订/跨设备）
 * 与场景 24（日程冲突拦截、空闲时段推荐、原地更新去重、跨时区同一时刻）。
 */
public final class HandsetLogicTest {

    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError("FAIL: " + msg);
    }

    public static void main(String[] args) {
        testCountdownAndWeeklyRecurrence();
        testSubscriptionStateMachine();
        testCalendarConflictAndTimezone();
        System.out.println("PASS HandsetLogicTest (Scenario 23 recurrence/subscription + Scenario 24 conflict/timezone)");
    }

    private static void testCountdownAndWeeklyRecurrence() {
        long base = ZonedDateTime.parse("2026-12-10T10:00:00+08:00[Asia/Shanghai]").toInstant().toEpochMilli();
        long twoMin = NightReminderLogic.computeCountdownTriggerMs(2, base);
        check(twoMin - base == 120_000L, "2-minute countdown exact duration");

        // 2026-12-10 is Thursday -> next Friday 20:00 is 2026-12-11T20:00+08:00, second is 2026-12-18T20:00+08:00
        long firstFri = NightReminderLogic.computeNextWeeklyTriggerMs(5, 20, 0, "Asia/Shanghai", base);
        long secondFri = NightReminderLogic.computeNextWeeklyTriggerMs(5, 20, 0, "Asia/Shanghai", firstFri);
        String firstIso = NightCalendarLogic.formatIsoInZone(firstFri, "Asia/Shanghai");
        String secondIso = NightCalendarLogic.formatIsoInZone(secondFri, "Asia/Shanghai");
        check("2026-12-11T20:00:00+08:00".equals(firstIso), "first Friday 20:00 mismatch: " + firstIso);
        check("2026-12-18T20:00:00+08:00".equals(secondIso), "second Friday 20:00 mismatch: " + secondIso);
        check(secondFri - firstFri == 7L * 24 * 3600_000L, "exact 7-day cadence in Asia/Shanghai");
    }

    private static void testSubscriptionStateMachine() {
        // Sequence A, A, B, B on target device s24-owner:
        // First A establishes baseline (no notify), second A unchanged (no notify),
        // A -> B notifies ONCE, B -> B unchanged (no notify).
        check(NightReminderLogic.evaluateSubscription("", "A", true, "s24-owner", "s24-owner", false)
                == NightReminderLogic.SubscriptionAction.IGNORED_UNCHANGED, "baseline A must not spam");
        check(NightReminderLogic.evaluateSubscription("A", "A", true, "s24-owner", "s24-owner", false)
                == NightReminderLogic.SubscriptionAction.IGNORED_UNCHANGED, "A->A must not notify");
        check(NightReminderLogic.evaluateSubscription("A", "B", true, "s24-owner", "s24-owner", false)
                == NightReminderLogic.SubscriptionAction.NOTIFY_ONCE, "A->B must notify once");
        check(NightReminderLogic.evaluateSubscription("B", "B", true, "s24-owner", "s24-owner", false)
                == NightReminderLogic.SubscriptionAction.IGNORED_UNCHANGED, "B->B must not notify");

        // Second paired device must NOT notify when target is s24-owner
        check(NightReminderLogic.evaluateSubscription("A", "B", true, "s24-owner", "pad-other", false)
                == NightReminderLogic.SubscriptionAction.IGNORED_WRONG_DEVICE, "other device ignored");

        // DND defers / silent only
        check(NightReminderLogic.evaluateSubscription("A", "B", true, "s24-owner", "s24-owner", true)
                == NightReminderLogic.SubscriptionAction.DEFERRED_DND, "DND defers notification");

        // Unsubscribed ignores state transition
        check(NightReminderLogic.evaluateSubscription("A", "B", false, "s24-owner", "s24-owner", false)
                == NightReminderLogic.SubscriptionAction.IGNORED_UNSUBSCRIBED, "unsubscribed ignored");
    }

    private static void testCalendarConflictAndTimezone() {
        // Scenario 24: Tuesday 2026-12-15 15:00-15:30 Asia/Shanghai occupied
        long t1500 = ZonedDateTime.parse("2026-12-15T15:00:00+08:00[Asia/Shanghai]").toInstant().toEpochMilli();
        long t1530 = t1500 + 30L * 60_000L;
        long t1600 = t1500 + 60L * 60_000L;
        long t1630 = t1600 + 30L * 60_000L;
        long t1700 = t1500 + 120L * 60_000L;
        long t1730 = t1700 + 30L * 60_000L;

        List<NightCalendarLogic.TimeSlot> existing = Arrays.asList(
                new NightCalendarLogic.TimeSlot("10", "已有会议", t1500, t1530)
        );
        // Overlapping 15:00-15:30 rejected & gives concrete free slots
        List<NightCalendarLogic.TimeSlot> conflicts = NightCalendarLogic.findConflicts(existing, t1500, t1530, "");
        check(conflicts.size() == 1 && "10".equals(conflicts.get(0).eventId), "15:00-15:30 conflict detected");
        List<NightCalendarLogic.TimeSlot> suggestions = NightCalendarLogic.suggestFreeSlots(existing, t1500, 30L * 60_000L, "", 3);
        check(suggestions.size() == 3, "returns 3 concrete free slots");
        check(suggestions.get(0).startMs == t1530, "first free slot starts at 15:30");
        check(suggestions.get(1).startMs == t1600, "second free slot starts at 16:00");

        // Created event #42 at 16:00-16:30 -> updating #42 to 17:00-17:30 has zero conflict and frees 16:00
        List<NightCalendarLogic.TimeSlot> afterCreate = Arrays.asList(
                new NightCalendarLogic.TimeSlot("10", "已有会议", t1500, t1530),
                new NightCalendarLogic.TimeSlot("42", "客户沟通", t1600, t1630)
        );
        check(NightCalendarLogic.findConflicts(afterCreate, t1700, t1730, "42").isEmpty(), "updating #42 to 17:00 free");

        // Cross-timezone instant equivalence: 2026-12-15 17:00+08:00 == 2026-12-15 04:00-05:00 (America/New_York)
        String shIso = NightCalendarLogic.formatIsoInZone(t1700, "Asia/Shanghai");
        String nyIso = NightCalendarLogic.formatIsoInZone(t1700, "America/New_York");
        check(Instant.parse(ZonedDateTime.parse(shIso).toInstant().toString()).toEpochMilli()
                == Instant.parse(ZonedDateTime.parse(nyIso).toInstant().toString()).toEpochMilli(),
                "cross-timezone instant identical");
        check("2026-12-15T04:00:00-05:00".equals(nyIso), "New York local view exact: " + nyIso);
    }
}
