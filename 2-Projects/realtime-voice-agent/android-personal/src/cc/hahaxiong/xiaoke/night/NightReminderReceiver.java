package cc.hahaxiong.xiaoke.night;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * 接收 AlarmManager 触发以及通知栏「知道了」「延后 5 分钟」动作。
 */
public final class NightReminderReceiver extends BroadcastReceiver {

    static final String ACTION_FIRE = "cc.hahaxiong.xiaoke.night.REMINDER_FIRE";
    static final String ACTION_ACK = "cc.hahaxiong.xiaoke.night.REMINDER_ACK";
    static final String ACTION_SNOOZE = "cc.hahaxiong.xiaoke.night.REMINDER_SNOOZE";
    static final String EXTRA_ID = "reminder_id";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        String id = intent.getStringExtra(EXTRA_ID);
        if (id == null || id.trim().isEmpty()) return;
        if (ACTION_FIRE.equals(action)) {
            NightReminderManager.onAlarmFired(context, id);
        } else if (ACTION_ACK.equals(action)) {
            NightReminderManager.acknowledge(context, id);
        } else if (ACTION_SNOOZE.equals(action)) {
            NightReminderManager.snooze(context, id, 5);
        }
    }
}
