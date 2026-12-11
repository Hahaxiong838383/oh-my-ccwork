package cc.hahaxiong.xiaoke.night;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.AudioRecordingConfiguration;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONObject;

import java.util.List;
import java.util.concurrent.Executor;

/**
 * 音频路由与中断守卫：
 * - WebView 仍独占播放焦点，避免 Activity 二次申请焦点与自身 WebRTC 音轨冲突；
 * - 监听耳机/蓝牙拔出（ACTION_AUDIO_BECOMING_NOISY + AudioDeviceCallback）、来电模式切换
 *   （API 31+ OnModeChangedListener）及录音被外部静默（API 29+ AudioRecordingCallback）；
 * - 耳机拔出时立即撤销外放路由选择并上报中断，绝不突然外放。
 */
final class AudioGuard {

    interface Listener {
        void onAudioInterrupted(String reason);
        void onAudioRouteChanged(String route, boolean headsetConnected);
    }

    private final Context appContext;
    private final AudioManager audio;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Executor mainExecutor = new Executor() {
        @Override
        public void execute(Runnable command) {
            main.post(command);
        }
    };

    private Listener listener;
    private boolean active;
    private boolean previousSpeaker;
    private int previousMode;
    private boolean selectedSpeaker;
    private boolean postCaptureSpeakerPinned;
    private boolean recordingActive;
    private boolean nativeRecordingActive;
    private boolean speakerBlockedAfterUnplug;
    private boolean reclaimingSpeaker;
    private boolean hasReclaimTimestamp;
    private long lastSpeakerReclaimNs;
    private int pendingFollowUps;
    private String lastReportedOutput = "";
    // Routing settles asynchronously when Chromium starts capture.
    private final Runnable checkOutput = new Runnable() {
        @Override
        public void run() {
            if (!active) {
                pendingFollowUps = 0;
                return;
            }
            try {
                if (!speakerBlockedAfterUnplug) {
                    String route = currentRoute();
                    boolean force = !postCaptureSpeakerPinned
                            || "earpiece".equals(route)
                            || "unknown".equals(route);
                    selectSpeakerIfNoHeadset(force);
                }
                notifyRouteChanged();
            } catch (RuntimeException ignored) { }
            if (active && !speakerBlockedAfterUnplug && pendingFollowUps > 0) {
                pendingFollowUps--;
                main.postDelayed(this, 600);
            }
        }
    };
    private boolean noisyRegistered;
    private boolean deviceCallbackRegistered;
    private boolean recordingCallbackRegistered;
    private Object modeListener;
    private Object communicationListener;

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || !AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                return;
            }
            if (!active) return;
            suppressSpeakerAfterHeadsetDrop();
            notifyInterrupted("headset_disconnected");
            notifyRouteChanged();
        }
    };

    private final AudioDeviceCallback deviceCallback = new AudioDeviceCallback() {
        @Override
        public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) {
            if (!active) return;
            if (containsHeadset(addedDevices) && hasCommunicationHeadset()) {
                releaseSpeakerOverride();
            }
            notifyRouteChanged();
        }

        @Override
        public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) {
            if (!active) return;
            if (containsHeadset(removedDevices)) {
                suppressSpeakerAfterHeadsetDrop();
                notifyInterrupted("headset_disconnected");
            }
            notifyRouteChanged();
        }
    };

    private final AudioManager.AudioRecordingCallback recordingCallback = new AudioManager.AudioRecordingCallback() {
        @Override
        public void onRecordingConfigChanged(List<AudioRecordingConfiguration> configs) {
            if (!active || configs == null || Build.VERSION.SDK_INT < 29) return;
            boolean hasActiveClientRecord = false;
            for (AudioRecordingConfiguration cfg : configs) {
                if (cfg == null) continue;
                if (cfg.isClientSilenced()) {
                    notifyInterrupted("audio_focus_lost");
                    return;
                }
                hasActiveClientRecord = true;
            }
            if (hasActiveClientRecord) {
                if (!nativeRecordingActive) {
                    nativeRecordingActive = true;
                    recordingActive = true;
                    postCaptureSpeakerPinned = false;
                    if (!speakerBlockedAfterUnplug) {
                        scheduleSpeakerChecks(true);
                    } else {
                        notifyRouteChanged();
                    }
                }
            } else {
                nativeRecordingActive = false;
                postCaptureSpeakerPinned = false;
            }
        }
    };

    AudioGuard(Context context) {
        this.appContext = context.getApplicationContext();
        this.audio = this.appContext.getSystemService(AudioManager.class);
    }

    void setListener(Listener listener) {
        this.listener = listener;
    }

    void enterCall() {
        if (audio == null || active) return;
        previousMode = audio.getMode();
        previousSpeaker = audio.isSpeakerphoneOn();
        active = true;
        selectedSpeaker = false;
        postCaptureSpeakerPinned = false;
        recordingActive = false;
        nativeRecordingActive = false;
        speakerBlockedAfterUnplug = false;
        reclaimingSpeaker = false;
        hasReclaimTimestamp = false;
        pendingFollowUps = 0;
        lastReportedOutput = "";
        try {
            audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
            selectSpeakerIfNoHeadset(false);
        } catch (RuntimeException ignored) { }
        registerMonitors();
        notifyRouteChanged();
    }

    void exitCall() {
        if (!active || audio == null) return;
        active = false;
        pendingFollowUps = 0;
        main.removeCallbacks(checkOutput);
        unregisterMonitors();
        releaseSpeakerOverride();
        try { audio.setMode(previousMode); } catch (RuntimeException ignored) { }
        selectedSpeaker = false;
        postCaptureSpeakerPinned = false;
        recordingActive = false;
        nativeRecordingActive = false;
    }

    String currentRoute() {
        if (audio == null) return "unknown";
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                AudioDeviceInfo comm = audio.getCommunicationDevice();
                if (comm != null) {
                    String mapped = mapDeviceType(comm.getType());
                    return mapped != null ? mapped : "unknown";
                }
                return "unknown";
            }
            AudioDeviceInfo[] outputs = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
            boolean hasWired = false;
            for (AudioDeviceInfo d : outputs) {
                if (d == null) continue;
                int t = d.getType();
                if (isBluetoothDevice(t)) return "bluetooth";
                if (isWiredHeadsetDevice(t)) hasWired = true;
            }
            if (hasWired) return "wired";
            if (audio.isBluetoothScoOn()) return "bluetooth";
            if (audio.isWiredHeadsetOn()) return "wired";
            if (audio.isSpeakerphoneOn() || selectedSpeaker) return "speaker";
        } catch (RuntimeException ignored) { }
        return Build.VERSION.SDK_INT >= 31 ? "unknown" : "speaker";
    }

    JSONObject routeSnapshot() {
        JSONObject obj = new JSONObject();
        try {
            String route = currentRoute();
            obj.put("route", route);
            obj.put("headsetConnected", "wired".equals(route) || "bluetooth".equals(route));
        } catch (Throwable ignored) { }
        return obj;
    }

    private boolean hasCommunicationHeadset() {
        if (Build.VERSION.SDK_INT < 31) return true;
        try {
            for (AudioDeviceInfo device : audio.getAvailableCommunicationDevices()) {
                if (isBluetoothDevice(device.getType()) || isWiredHeadsetDevice(device.getType())) return true;
            }
        } catch (RuntimeException ignored) { }
        return false;
    }

    private void selectSpeakerIfNoHeadset() {
        selectSpeakerIfNoHeadset(false);
    }

    private void selectSpeakerIfNoHeadset(boolean force) {
        if (audio == null || speakerBlockedAfterUnplug) return;
        if (active) {
            int mode = audio.getMode();
            if (mode != AudioManager.MODE_IN_COMMUNICATION
                    && mode != AudioManager.MODE_RINGTONE
                    && mode != AudioManager.MODE_IN_CALL) {
                try {
                    audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
                } catch (RuntimeException ignored) { }
            }
        }
        if (Build.VERSION.SDK_INT >= 31) {
            AudioDeviceInfo route = audio.getCommunicationDevice();
            if (route != null && route.getType() != AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
                    && route.getType() != AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) return;
            AudioDeviceInfo speaker = null;
            for (AudioDeviceInfo device : audio.getAvailableCommunicationDevices()) {
                if (device == null) continue;
                if (isBluetoothDevice(device.getType()) || isWiredHeadsetDevice(device.getType())) return;
                if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) speaker = device;
            }
            if (!force && postCaptureSpeakerPinned && selectedSpeaker
                    && route != null && route.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                return;
            }
            // A speaker reported before capture is only the current default, and Chromium's
            // WebRTC AudioRecord startup can switch communication output to the handset receiver.
            // Re-assert speaker explicitly after capture opens or whenever forced.
            if (speaker != null && audio.setCommunicationDevice(speaker)) {
                selectedSpeaker = true;
                if (recordingActive || nativeRecordingActive) {
                    postCaptureSpeakerPinned = true;
                }
            }
        } else if (!audio.isBluetoothScoOn() && !audio.isWiredHeadsetOn()) {
            if (force || !postCaptureSpeakerPinned || !selectedSpeaker || !audio.isSpeakerphoneOn()) {
                audio.setSpeakerphoneOn(true);
                selectedSpeaker = true;
                if (recordingActive || nativeRecordingActive) {
                    postCaptureSpeakerPinned = true;
                }
            }
        }
    }

    private void scheduleSpeakerChecks(boolean forceImmediate) {
        pendingFollowUps = 0;
        main.removeCallbacks(checkOutput);
        try {
            if (!speakerBlockedAfterUnplug) {
                selectSpeakerIfNoHeadset(forceImmediate);
            }
            notifyRouteChanged();
        } catch (RuntimeException ignored) { }
        if (active && !speakerBlockedAfterUnplug) {
            pendingFollowUps = 1;
            main.postDelayed(checkOutput, 350);
        }
    }

    void captureStarted(boolean userResumed) {
        if (!active) return;
        if (userResumed) speakerBlockedAfterUnplug = false;
        recordingActive = true;
        postCaptureSpeakerPinned = false;
        if (!speakerBlockedAfterUnplug) {
            scheduleSpeakerChecks(true);
        } else {
            pendingFollowUps = 0;
            main.removeCallbacks(checkOutput);
            notifyRouteChanged();
        }
    }

    void observePlayback() {
        if (!active || audio == null) return;
        try {
            if (!speakerBlockedAfterUnplug) {
                String route = currentRoute();
                if (!postCaptureSpeakerPinned || "earpiece".equals(route) || "unknown".equals(route)) {
                    selectSpeakerIfNoHeadset(true);
                }
            }
        } catch (RuntimeException ignored) { }
        notifyRouteChanged();
        try {
            if (audio.getStreamVolume(AudioManager.STREAM_VOICE_CALL) == 0)
                NightDiagnostics.event(appContext, "out_call_volume_zero");
            if (audio.getStreamVolume(AudioManager.STREAM_MUSIC) == 0)
                NightDiagnostics.event(appContext, "out_media_volume_zero");
        } catch (RuntimeException ignored) { }
    }

    private void releaseSpeakerOverride() {
        if (audio == null || !selectedSpeaker) {
            postCaptureSpeakerPinned = false;
            return;
        }
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                audio.clearCommunicationDevice();
            } else {
                audio.setSpeakerphoneOn(previousSpeaker);
            }
        } catch (RuntimeException ignored) { }
        selectedSpeaker = false;
        postCaptureSpeakerPinned = false;
    }

    private void suppressSpeakerAfterHeadsetDrop() {
        speakerBlockedAfterUnplug = true;
        pendingFollowUps = 0;
        main.removeCallbacks(checkOutput);
        if (audio == null) return;
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                audio.clearCommunicationDevice();
            } else {
                audio.setSpeakerphoneOn(false);
            }
        } catch (RuntimeException ignored) { }
        selectedSpeaker = false;
        postCaptureSpeakerPinned = false;
    }

    private void registerMonitors() {
        if (!noisyRegistered) {
            try {
                IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
                if (Build.VERSION.SDK_INT >= 33) {
                    appContext.registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
                } else {
                    appContext.registerReceiver(noisyReceiver, filter);
                }
                noisyRegistered = true;
            } catch (RuntimeException ignored) { }
        }
        if (!deviceCallbackRegistered && audio != null) {
            try {
                audio.registerAudioDeviceCallback(deviceCallback, main);
                deviceCallbackRegistered = true;
            } catch (RuntimeException ignored) { }
        }
        if (!recordingCallbackRegistered && audio != null) {
            try {
                audio.registerAudioRecordingCallback(recordingCallback, main);
                recordingCallbackRegistered = true;
            } catch (RuntimeException ignored) { }
        }
        if (Build.VERSION.SDK_INT >= 31 && communicationListener == null && audio != null) {
            try {
                AudioManager.OnCommunicationDeviceChangedListener changed = device -> {
                    if (!active) return;
                    if (!speakerBlockedAfterUnplug && !reclaimingSpeaker
                            && (device == null || device.getType() == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE)) {
                        postCaptureSpeakerPinned = false;
                        long nowNs = System.nanoTime();
                        if (!hasReclaimTimestamp || nowNs - lastSpeakerReclaimNs >= 120_000_000L) {
                            hasReclaimTimestamp = true;
                            lastSpeakerReclaimNs = nowNs;
                            reclaimingSpeaker = true;
                            try {
                                selectSpeakerIfNoHeadset(true);
                            } finally {
                                reclaimingSpeaker = false;
                            }
                            if (active && !speakerBlockedAfterUnplug) {
                                pendingFollowUps = 1;
                                main.removeCallbacks(checkOutput);
                                main.postDelayed(checkOutput, 350);
                            }
                        }
                    }
                    notifyRouteChanged();
                };
                audio.addOnCommunicationDeviceChangedListener(mainExecutor, changed);
                communicationListener = changed;
            } catch (RuntimeException ignored) { }
        }
        if (Build.VERSION.SDK_INT >= 31 && modeListener == null && audio != null) {
            try {
                AudioManager.OnModeChangedListener l = new AudioManager.OnModeChangedListener() {
                    @Override
                    public void onModeChanged(int mode) {
                        if (!active) return;
                        if (mode == AudioManager.MODE_RINGTONE || mode == AudioManager.MODE_IN_CALL) {
                            notifyInterrupted("incoming_call");
                        }
                    }
                };
                audio.addOnModeChangedListener(mainExecutor, l);
                modeListener = l;
            } catch (RuntimeException ignored) { }
        }
    }

    private void unregisterMonitors() {
        if (noisyRegistered) {
            try { appContext.unregisterReceiver(noisyReceiver); } catch (RuntimeException ignored) { }
            noisyRegistered = false;
        }
        if (deviceCallbackRegistered && audio != null) {
            try { audio.unregisterAudioDeviceCallback(deviceCallback); } catch (RuntimeException ignored) { }
            deviceCallbackRegistered = false;
        }
        if (recordingCallbackRegistered && audio != null) {
            try { audio.unregisterAudioRecordingCallback(recordingCallback); } catch (RuntimeException ignored) { }
            recordingCallbackRegistered = false;
        }
        if (Build.VERSION.SDK_INT >= 31 && communicationListener != null && audio != null) {
            try {
                audio.removeOnCommunicationDeviceChangedListener(
                    (AudioManager.OnCommunicationDeviceChangedListener) communicationListener);
            } catch (RuntimeException ignored) { }
            communicationListener = null;
        }
        if (Build.VERSION.SDK_INT >= 31 && modeListener != null && audio != null) {
            try {
                audio.removeOnModeChangedListener((AudioManager.OnModeChangedListener) modeListener);
            } catch (RuntimeException ignored) { }
            modeListener = null;
        }
    }

    private void notifyInterrupted(final String reason) {
        final Listener l = listener;
        if (l == null) return;
        main.post(new Runnable() {
            @Override
            public void run() {
                l.onAudioInterrupted(reason);
            }
        });
    }

    private void notifyRouteChanged() {
        final Listener l = listener;
        if (l == null) return;
        final String route = currentRoute();
        final boolean headset = "wired".equals(route) || "bluetooth".equals(route);
        if (active && !route.equals(lastReportedOutput)) {
            lastReportedOutput = route;
            NightDiagnostics.event(appContext, "out_" + route);
        }
        main.post(new Runnable() {
            @Override
            public void run() {
                l.onAudioRouteChanged(route, headset);
            }
        });
    }

    private static boolean containsHeadset(AudioDeviceInfo[] devices) {
        if (devices == null) return false;
        for (AudioDeviceInfo d : devices) {
            if (d == null || !d.isSink()) continue;
            int t = d.getType();
            if (isWiredHeadsetDevice(t) || isBluetoothDevice(t)) return true;
        }
        return false;
    }

    private static boolean isWiredHeadsetDevice(int type) {
        return type == AudioDeviceInfo.TYPE_WIRED_HEADSET
                || type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
                || type == AudioDeviceInfo.TYPE_USB_HEADSET
                || type == AudioDeviceInfo.TYPE_USB_DEVICE
                || type == AudioDeviceInfo.TYPE_USB_ACCESSORY;
    }

    private static boolean isBluetoothDevice(int type) {
        return type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                || type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                || type == AudioDeviceInfo.TYPE_HEARING_AID
                || (Build.VERSION.SDK_INT >= 31 && (type == AudioDeviceInfo.TYPE_BLE_HEADSET
                || type == AudioDeviceInfo.TYPE_BLE_SPEAKER));
    }

    private static String mapDeviceType(int type) {
        if (isBluetoothDevice(type)) return "bluetooth";
        if (isWiredHeadsetDevice(type)) return "wired";
        if (type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return "speaker";
        if (type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) return "earpiece";
        return null;
    }
}
