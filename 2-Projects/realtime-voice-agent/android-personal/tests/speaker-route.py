"""Replay AudioGuard against Android 14 route transitions. No phone or cloud credentials."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

project = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument('--guard', type=Path, default=project / 'src/cc/hahaxiong/xiaoke/night/AudioGuard.java')
parser.add_argument('--compare-notification', action='store_true')
args = parser.parse_args()
toolchain = Path.home() / '.local/share/codeg-android-toolchain'
jdk = Path(os.environ.get('NIGHT_JAVA_HOME', toolchain / 'jdk-21')) / 'bin'
sdk = Path(os.environ.get('NIGHT_PLATFORM', toolchain / 'android-sdk/platforms/android-36/android.jar'))
stubs = {
    'android.os.Build': 'public static class VERSION {public static int SDK_INT=34;}',
    'android.os.Looper': 'public static Looper getMainLooper(){return new Looper();}',
    'android.os.Handler': '''public Handler(Looper l){} public boolean post(Runnable r){r.run();return true;}
        public static Runnable pending; public boolean postDelayed(Runnable r,long delay){pending=r;return true;}
        public void removeCallbacks(Runnable r){if(pending==r)pending=null;}''',
    'android.content.BroadcastReceiver': 'public void onReceive(Context ctx,Intent i){}',
    'android.content.IntentFilter': 'public IntentFilter(String s){}',
    'android.content.Context': '''public static final int RECEIVER_NOT_EXPORTED=4; public final android.media.AudioManager audio=new android.media.AudioManager();
        public Context getApplicationContext(){return this;}
        public <T> T getSystemService(Class<T> t){return t.cast(audio);}
        public Intent registerReceiver(BroadcastReceiver b,IntentFilter f,int flags){return null;}
        public Intent registerReceiver(BroadcastReceiver b,IntentFilter f){return null;}
        public void unregisterReceiver(BroadcastReceiver b){}''',
    'android.media.AudioDeviceCallback': '''public void onAudioDevicesAdded(AudioDeviceInfo[] d){}
        public void onAudioDevicesRemoved(AudioDeviceInfo[] d){}''',
    'android.media.AudioDeviceInfo': '''public static final int TYPE_BUILTIN_SPEAKER=2,TYPE_BUILTIN_EARPIECE=1,
        TYPE_USB_HEADSET=22,TYPE_WIRED_HEADSET=3,TYPE_WIRED_HEADPHONES=4,TYPE_USB_DEVICE=11,TYPE_USB_ACCESSORY=12,
        TYPE_BLUETOOTH_SCO=7,TYPE_BLUETOOTH_A2DP=8,TYPE_BLE_HEADSET=26,TYPE_BLE_SPEAKER=27,TYPE_HEARING_AID=23;
        final int type; final boolean sink; public AudioDeviceInfo(int t,boolean s){type=t;sink=s;}
        public boolean isSink(){return sink;} public int getType(){return type;}''',
    'android.media.AudioManager': '''public static final String ACTION_AUDIO_BECOMING_NOISY="noisy";
        public static final int MODE_IN_COMMUNICATION=3,MODE_RINGTONE=1,MODE_IN_CALL=2,GET_DEVICES_OUTPUTS=2,
            STREAM_VOICE_CALL=0,STREAM_MUSIC=3;
        public interface OnCommunicationDeviceChangedListener {void onCommunicationDeviceChanged(AudioDeviceInfo d);}
        public interface OnModeChangedListener {void onModeChanged(int m);}
        public static class AudioRecordingCallback {public void onRecordingConfigChanged(java.util.List<AudioRecordingConfiguration> l){}}
        public AudioDeviceInfo speaker=new AudioDeviceInfo(2,true),ear=new AudioDeviceInfo(1,true),
            bt=new AudioDeviceInfo(7,true),route=speaker,selected; public boolean headset,reject;
        public AudioDeviceCallback callback; public OnCommunicationDeviceChangedListener commListener; public int mode,setCalls;
        public java.util.List<AudioDeviceInfo> getAvailableCommunicationDevices(){return headset?
            java.util.List.of(speaker,ear,bt):java.util.List.of(speaker,ear);}
        public AudioDeviceInfo[] getDevices(int mask){return getAvailableCommunicationDevices().toArray(new AudioDeviceInfo[0]);}
        public AudioDeviceInfo getCommunicationDevice(){return route;}
        public boolean setCommunicationDevice(AudioDeviceInfo d){if(reject)return false;setCalls++;route=selected=d;return true;}
        public void clearCommunicationDevice(){selected=null;}
        public void setMode(int m){mode=m;} public int getMode(){return mode;}
        public boolean isSpeakerphoneOn(){return route==speaker;}
        public boolean isWiredHeadsetOn(){return false;} public boolean isBluetoothScoOn(){return route==bt;}
        public void setSpeakerphoneOn(boolean b){} public int getStreamVolume(int stream){return 4;}
        public void registerAudioDeviceCallback(AudioDeviceCallback c,android.os.Handler h){callback=c;}
        public void unregisterAudioDeviceCallback(AudioDeviceCallback c){}
        public void registerAudioRecordingCallback(AudioRecordingCallback c,android.os.Handler h){}
        public void unregisterAudioRecordingCallback(AudioRecordingCallback c){}
        public void addOnModeChangedListener(java.util.concurrent.Executor e,OnModeChangedListener l){}
        public void removeOnModeChangedListener(OnModeChangedListener l){}
        public void addOnCommunicationDeviceChangedListener(java.util.concurrent.Executor e,OnCommunicationDeviceChangedListener l){commListener=l;}
        public void removeOnCommunicationDeviceChangedListener(OnCommunicationDeviceChangedListener l){if(commListener==l)commListener=null;}''',
    'cc.hahaxiong.xiaoke.night.NightDiagnostics': 'static void event(android.content.Context c,String k){}',
}
test = '''package cc.hahaxiong.xiaoke.night;
import android.content.Context;
import android.media.*;
import android.os.Handler;
public class RouteReplay {
    static void check(boolean condition,String reason){if(!condition)throw new AssertionError(reason);}
    // Older releases had no capture-stage hook. Replay that same capture transition on both versions.
    static void capture(AudioGuard guard,boolean resume) throws Exception {
        try {AudioGuard.class.getDeclaredMethod("captureStarted",boolean.class).invoke(guard,resume);}
        catch(NoSuchMethodException olderVersion){}
        if(Handler.pending!=null)Handler.pending.run();
    }
    public static void main(String[] args) throws Exception {
        Context context=new Context(); AudioManager manager=context.audio; AudioGuard guard=new AudioGuard(context);
        manager.route=manager.ear; guard.enterCall();
        check(manager.selected==manager.speaker,"precondition: speaker selected before microphone");
        if(manager.callback!=null)manager.callback.onAudioDevicesAdded(new AudioDeviceInfo[]{new AudioDeviceInfo(7,false)});
        if(manager.selected==null)manager.route=manager.ear;
        capture(guard,false);
        check(manager.route==manager.speaker,"input-only notification released the working speaker selection");
        if(args.length>0){System.out.println("PASS previous-version speaker selection survived the notification");return;}
        guard.exitCall();manager.route=manager.speaker;guard.enterCall();
        if(manager.selected==null) manager.route=manager.ear;
        capture(guard,false);
        check(manager.route==manager.speaker,"capture switched the unpinned speaker to the earpiece");
        guard.exitCall(); check(manager.selected==null,"speaker override survived hangup");
        manager.route=manager.ear; manager.reject=true; guard.enterCall();
        manager.reject=false; capture(guard,false);
        check(manager.route==manager.speaker,"capture did not recover an initially rejected speaker");
        manager.callback.onAudioDevicesAdded(new AudioDeviceInfo[]{new AudioDeviceInfo(7,false)});
        check(manager.selected==manager.speaker,"input-only announcement released the output");
        guard.exitCall();manager.headset=true;manager.route=manager.bt;guard.enterCall();capture(guard,false);
        check(manager.route==manager.bt && manager.selected==null,"active headset was overridden");
        manager.headset=false;manager.route=manager.ear;
        manager.callback.onAudioDevicesRemoved(new AudioDeviceInfo[]{manager.bt});
        capture(guard,false);check(manager.selected==null,"unplug unexpectedly enabled the speaker");
        capture(guard,true);check(manager.route==manager.speaker,"explicit resume did not restore speaker");
        guard.exitCall();
        // V1.0.34 regression: selectedSpeaker latched before capture while route transiently still reads speaker,
        // then Chromium AudioRecord clears native selection without updating pre-capture route yet.
        manager.headset=false; manager.route=manager.speaker; manager.selected=null;
        guard.enterCall();
        check(manager.selected==manager.speaker,"enterCall should request speaker before capture");
        manager.selected=null;
        capture(guard,false);
        check(manager.selected==manager.speaker && manager.route==manager.speaker,
            "captureStarted must re-pin speaker even when selectedSpeaker was latched pre-capture");
        // Late (>450ms) earpiece switch by Chromium/OneUI must immediately reclaim speaker.
        Thread.sleep(130);
        manager.selected=null; manager.route=manager.ear;
        if(manager.commListener!=null) manager.commListener.onCommunicationDeviceChanged(manager.ear);
        check(manager.selected==manager.speaker && manager.route==manager.speaker,
            "late earpiece switch was not reclaimed by OnCommunicationDeviceChangedListener");
        // Per-turn observePlayback() must self-heal drifted earpiece route.
        manager.selected=null; manager.route=manager.ear;
        guard.observePlayback();
        check(manager.selected==manager.speaker && manager.route==manager.speaker,
            "observePlayback did not self-heal drifted earpiece route");
        // Headset unplug must block commListener from reclaiming speaker.
        manager.headset=false; manager.route=manager.ear;
        manager.callback.onAudioDevicesRemoved(new AudioDeviceInfo[]{manager.bt});
        Thread.sleep(130);
        if(manager.commListener!=null) manager.commListener.onCommunicationDeviceChanged(manager.ear);
        check(manager.selected==null,"commListener unexpectedly enabled speaker after headset unplug");
        capture(guard,true);
        check(manager.route==manager.speaker && manager.selected==manager.speaker,"explicit resume after unplug commListener check");
        guard.exitCall();check(Handler.pending==null && manager.selected==null,"call retained a pending route");
        System.out.println("PASS speaker before capture, rejected selection retry, input-only change, Bluetooth, unplug, explicit resume and hangup");
    }
}'''
with tempfile.TemporaryDirectory(prefix='night-route-replay-') as tmp:
    out = Path(tmp)
    sources = [args.guard.resolve()]
    for qualified, body in stubs.items():
        package, _, name = qualified.rpartition('.')
        path = out / (name + '.java')
        path.write_text(f'package {package}; public class {name} {{ {body} }}')
        sources.append(path)
    main = out / 'RouteReplay.java'
    main.write_text(test)
    subprocess.run([jdk/'javac', '-cp', sdk, '-d', out, *sources, main], check=True)
    subprocess.run([jdk/'java', '-cp', os.pathsep.join(map(str,[out,sdk])),
                    'cc.hahaxiong.xiaoke.night.RouteReplay', *(['compare'] if args.compare_notification else [])], check=True)
