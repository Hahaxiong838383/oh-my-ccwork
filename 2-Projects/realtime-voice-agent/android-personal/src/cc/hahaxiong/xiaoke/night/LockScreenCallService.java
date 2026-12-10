package cc.hahaxiong.xiaoke.night;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * 显式「锁屏续聊」前台服务（场景 16）：
 * - 默认切后台仍结束通话，只有主人主动开启锁屏续聊且正在通话时才启动；
 * - API 34+ 按 microphone 类型声明前台服务，并提供常驻通知与「结束通话」入口。
 */
public final class LockScreenCallService extends Service {

    static final String ACTION_START = "cc.hahaxiong.xiaoke.night.LOCK_CALL_START";
    static final String ACTION_STOP = "cc.hahaxiong.xiaoke.night.LOCK_CALL_STOP";
    static final String ACTION_END_FROM_NOTIF = "cc.hahaxiong.xiaoke.night.END_CALL_FROM_NOTIF";

    private static final String CHANNEL_ID = "night_lock_call";
    private static final int NOTIF_ID = 11601;

    static void start(Context context) {
        if (context == null) return;
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        Intent intent = new Intent(context, LockScreenCallService.class).setAction(ACTION_START);
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
        } catch (Throwable ignored) { }
    }

    static void stop(Context context) {
        if (context == null) return;
        try {
            context.stopService(new Intent(context, LockScreenCallService.class));
        } catch (Throwable ignored) { }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            stopSelf();
            return START_NOT_STICKY;
        }
        ensureChannel();
        Notification notification = buildNotification();
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else {
                startForeground(NOTIF_ID, notification);
            }
        } catch (Throwable ignored) {
            stopSelf();
            return START_NOT_STICKY;
        }
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        try {
            stopForeground(true);
        } catch (Throwable ignored) { }
        super.onDestroy();
    }

    private void ensureChannel() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "锁屏持续通话", NotificationManager.IMPORTANCE_LOW);
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        Intent openIntent = new Intent(this, NightHostActivity.class)
                .setAction(Intent.ACTION_MAIN)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentPending = PendingIntent.getActivity(
                this, 11610, openIntent, PendingIntent.FLAG_IMMUTABLE);

        Intent endIntent = new Intent(this, NightHostActivity.class)
                .setAction(ACTION_END_FROM_NOTIF)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent endPending = PendingIntent.getActivity(
                this, 11611, endIntent, PendingIntent.FLAG_IMMUTABLE);

        return new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_phone_call)
                .setContentTitle("小可通话中（锁屏续聊）")
                .setContentText("麦克风保持连接，点此返回或结束通话")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(contentPending)
                .addAction(new Notification.Action.Builder(
                        null, "结束通话", endPending).build())
                .build();
    }
}
