// Use the bundled LiveKit participant/publication events and real browser audio.
// Only signalling, Android permissions and the synthetic microphone are local fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assets = path.resolve(process.argv[2] || path.join(__dirname, '../assets'));
const sdkPath = process.env.LIVEKIT_UMD || path.resolve(__dirname, '../../web/personal/node_modules/livekit-client/dist/livekit-client.umd.js');

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,
    args:['--no-sandbox','--autoplay-policy=no-user-gesture-required']});
  try {
    const page = await browser.newPage();
    const html = (await fs.readFile(path.join(assets, 'index.html'), 'utf8')).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<link[^>]*>/gi, '');
    await page.route('http://localhost:13972/', route => route.fulfill({body:html,contentType:'text/html'}));
    await page.goto('http://localhost:13972/');
    await page.addScriptTag({path:sdkPath});
    await page.addScriptTag({path:path.resolve(__dirname, '../../web/personal/handoff.js')});
    await page.addScriptTag({path:path.join(assets,'touch-sound.js')});
    await page.evaluate(() => {
      const sdk = window.LivekitClient;
      const info = {identity:'agent-test',sid:'PA_test',kind:sdk.ParticipantKind.AGENT,state:2,version:1,attributes:{},
        tracks:[{type:0,source:2,sid:'TR_voice',name:'agent-voice',layers:[],codecs:[]}]};
      window.events = [];
      window.petClips = [];
      const startClip = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        petClips.push(this.context);
        return startClip.apply(this,args);
      };
      window.audit = {shows:[], speech:[]};
      window.NightView = {render(s){
          window.display=s; audit.shows.push({t:performance.now(),reply:s.reply,phase:s.phase});
          document.getElementById('status-banner').hidden=!s.status;
        },level(v){audit.level=v;},speech(patch){ audit.speech.push({t:performance.now(),patch}); }};
      window.NightHost = {paired:()=>true,event:e=>events.push(e),setCall(){},captureStarted:resumed=>events.push('route_after_mic_'+resumed),
        observePlayback:()=>events.push('observe_playback'),
        micPermission:id=>queueMicrotask(()=>Voice.onPermission(id,true)),
        ticket:id=>queueMicrotask(()=>Voice.onTicket(id,{url:'wss://pa.hahaxiong.cc:8666',token:'fixture'}))};
      window.setName = name => {
        info.attributes = name ? {'lk.agent.name':name} : {};
        room.getOrCreateParticipant(info.identity,{...info,version:++info.version});
      };
      window.emitTranscript = items => room.emit(sdk.RoomEvent.TranscriptionReceived,
        items.map(([id,text,final])=>({id,text,final,startTime:0,endTime:0,language:'zh'})), peer);
      window.makeTrack = () => {
        const stream = toneDestination.stream;
        return new sdk.RemoteAudioTrack(stream.getAudioTracks()[0].clone(),'TR_voice',undefined);
      };
      window.LivekitClient = {...sdk,Room:class extends sdk.Room {
        constructor(opts) {
          super(opts);
          window.room=this;
          this.getSid=async()=>'RM_playback';
          this.connect=async()=>{
            this.setAndEmitConnectionState(sdk.ConnectionState.Connected);
            window.toneCtx=new AudioContext();
            await toneCtx.resume();
            window.toneDestination=toneCtx.createMediaStreamDestination();
            const oscillator=toneCtx.createOscillator(), gain=toneCtx.createGain();
            gain.gain.value=1;
            oscillator.connect(gain).connect(toneDestination); oscillator.start();
            window.remoteGain=gain.gain;
            window.peer=this.getOrCreateParticipant(info.identity,info);
            peer.updateInfo(info);
            window.pub=peer.audioTrackPublications.get('TR_voice');
            pub.setTrack(makeTrack());
          };
          this.disconnect=async()=>{};
          window.micChanges=[]; this.localParticipant.setMicrophoneEnabled=async enabled=>micChanges.push(enabled);
          this.localParticipant.publishData=async (data,options)=>{
            const frame=JSON.parse(new TextDecoder().decode(data));
            if(options.topic==='personal.v1.input'){
              queueMicrotask(()=>this.emit(sdk.RoomEvent.DataReceived,new TextEncoder().encode(JSON.stringify({type:'ready',voice:true,id:frame.id})),peer,0,'personal.v1.output'));
            } else if(options.topic==='control' && frame.type==='cancel'){
              queueMicrotask(()=>this.emit(sdk.RoomEvent.DataReceived,new TextEncoder().encode(JSON.stringify({type:'cancel.ack',src:'worker',seq:frame.seq,trace_id:frame.trace_id})),peer,0,'control'));
            }
          };
        }
      }};
    });
    await page.addScriptTag({path:process.env.SESSION_JS || path.join(assets,'session.js')});
    await page.evaluate(()=>Voice.start());
    assert.equal(await page.locator('audio').count(),0,'unverified worker must stay silent');
    await page.evaluate(()=>setName('other-worker'));
    assert.equal(await page.locator('audio').count(),0,'incorrect worker must stay silent');
    await page.evaluate(()=>setName('personal-xiaoke'));
    await page.waitForFunction(()=>events.includes('connected'),null,{timeout:3500});
    assert.ok(await page.evaluate(()=>events.includes('route_after_mic_false')), 'capture must request a native route check');
    assert.equal(await page.locator('audio').count(),1,'already-subscribed track must attach when worker attributes arrive');
    await page.waitForFunction(()=>events.includes('rx_audio') && !document.querySelector('audio')?.paused,null,{timeout:4000});
    await page.evaluate(()=>{window.first=document.querySelector('audio'); room.emit(LivekitClient.RoomEvent.Reconnected);});
    assert(await page.evaluate(()=>document.querySelector('audio')===window.first),'repeat reconciliation must preserve playback');
    await page.evaluate(()=>{pub.setTrack(undefined);});
    assert.equal(await page.locator('audio').count(),0,'old publication must be detached');
    // The SDK buffers participant changes during reconnect. Model a subscribed publication
    // already present when the app receives Reconnected, with no TrackSubscribed replay.
    await page.evaluate(()=>{
      room.emit(LivekitClient.RoomEvent.Reconnecting);
      const handlers=room.listeners(LivekitClient.RoomEvent.TrackSubscribed);
      for(const fn of handlers)room.off(LivekitClient.RoomEvent.TrackSubscribed,fn);
      pub.setTrack(makeTrack());
      for(const fn of handlers)room.on(LivekitClient.RoomEvent.TrackSubscribed,fn);
      room.emit(LivekitClient.RoomEvent.Reconnected);
    });
    assert.equal(await page.locator('audio').count(),1,'reconnected room must attach the existing publication');
    await page.evaluate(()=>setName(''));
    assert.equal(await page.locator('audio').count(),0,'losing worker identity must stop playback');
    await page.evaluate(()=>{
      const proto=HTMLMediaElement.prototype;
      const original=proto.play, autoplay=Object.getOwnPropertyDescriptor(proto,'autoplay');
      Object.defineProperty(proto,'autoplay',{...autoplay,set(){autoplay.set.call(this,false);}});
      window.restorePlay=()=>{proto.play=original;Object.defineProperty(proto,'autoplay',autoplay);};
      HTMLMediaElement.prototype.play=function(){return Promise.reject(new DOMException('fixture','NotAllowedError'));};
      setName('personal-xiaoke');
    });
    const retry=page.getByRole('button',{name:'恢复声音'});
    await retry.waitFor({timeout:2500});
    await page.waitForTimeout(1300);
    assert(await retry.isVisible(),'playback rejection must survive a health poll');
    await page.evaluate(()=>restorePlay());
    await retry.click();
    await page.waitForFunction(()=>!document.querySelector('audio').paused && ![...document.querySelectorAll('button')].some(b=>b.textContent==='恢复声音' && !b.hidden));

    // The control packet and the final transcript travel on separate channels.
    await page.evaluate(()=>{remoteGain.value=0;});
    await page.waitForFunction(()=>display.phase==='listening');
    await page.evaluate(()=>Voice.pet('classic'));
    await page.waitForFunction(()=>petClips.length===1);
    await page.waitForTimeout(380);
    assert.equal(await page.evaluate(()=>petClips[0].state),'running','touch must reuse the live room context');
    const stopStates=await page.evaluate(()=>{
      const E=LivekitClient.RoomEvent, results=[];
      const final=(id,text)=>room.emit(E.TranscriptionReceived,[{id,text,final:true}],room.localParticipant);
      const stop=segment=>room.emit(E.DataReceived,new TextEncoder().encode(JSON.stringify({type:'turn_stopped',segment})),peer,0,'personal.v1.output');
      const first='SG_012345678900',second='SG_012345678901';
      final(first,'退出');results.push(display.phase);stop(first);results.push(display.phase);
      stop(second);final(second,'退出');results.push(display.phase);
      final('SG_012345678902','退出是什么意思');stop(second);results.push(display.phase);
      return results;
    });
    assert.deepEqual(stopStates,['thinking','listening','listening','thinking']);

    // The production worker sends interim on the first played sample of each
    // sentence, final on the last. Lost audio must not suppress text.
    await page.evaluate(()=>{ audit.shows=[]; audit.speech=[]; window.remoteGain.value=0; });
    await page.waitForTimeout(700);
    await page.evaluate(()=>emitTranscript([['SG_a7_0','我先查一下。',false]]));
    assert.equal(await page.evaluate(()=>display.reply),'我先查一下。');
    assert.equal(await page.evaluate(()=>audit.speech.filter(x=>x.patch).length),0);
    await page.evaluate(()=>{window.remoteGain.value=.35;});
    await page.waitForFunction(()=>audit.speech.some(x=>x.patch?.kind==='explain'));
    await page.evaluate(()=>emitTranscript([['SG_a7_0','我先查一下。',true],['SG_a7_1','你要现在听吗？',false]]));
    await page.waitForFunction(()=>audit.speech.some(x=>x.patch?.kind==='question'));
    assert.equal(await page.evaluate(()=>display.reply),'我先查一下。你要现在听吗？');
    await page.evaluate(()=>emitTranscript([['SG_a7_1','你要现在听吗？',true]]));
    assert.deepEqual(await page.evaluate(()=>audit.speech.filter(x=>x.patch).map(x=>x.patch.kind)),['explain','question']);
    // WebView can play the subscribed audio while its Web Audio tap returns zero.
    await page.evaluate(()=>{
      AnalyserNode.prototype.getFloatTimeDomainData = data => data.fill(0);
      peer.isSpeaking = true; peer.audioLevel = .18;
      emitTranscript([['SG_a7_2','一定要记住。',false]]);
    });
    await page.waitForFunction(()=>Math.abs(audit.level-.36)<.02 && audit.speech.at(-1)?.patch?.kind==='emphasis');
    await page.evaluate(()=>Voice.pet('classic'));
    assert.equal(await page.evaluate(()=>petClips.length),1,'speaker output takes priority over touch');
    await page.evaluate(()=>{peer.isSpeaking=false;});
    await page.waitForFunction(()=>audit.level===0);
    await page.evaluate(()=>{ Voice.mute(); peer.isSpeaking=true; Voice.pet('robot'); });
    assert.equal(await page.evaluate(()=>petClips.length),1,'muting suppresses touch sounds too');
    await page.waitForTimeout(250);
    assert.deepEqual(await page.evaluate(()=>[display.muted,document.querySelector('audio').volume,
      audit.level,micChanges]),[true,0,0,[true]],'muting the reply must leave the microphone open');
    await page.evaluate(()=>{
      pub.setTrack(makeTrack());
      emitTranscript([['SG_a7_3','静音时仍然收到字幕。',true]]);
    });
    assert.deepEqual(await page.evaluate(()=>[document.querySelector('audio').volume,
      display.reply.endsWith('静音时仍然收到字幕。')]),[0,true],'replacement audio stays quiet; captions continue');
    await page.evaluate(()=>Voice.mute());
    await page.waitForFunction(()=>audit.level>.025 && !display.muted);
    assert.deepEqual(await page.evaluate(()=>[document.querySelector('audio').volume,micChanges]),[1,[true]]);
    // A packet for a cancelled turn cannot restore its text or expression.
    await page.waitForTimeout(250);
    await page.evaluate(()=>Voice.interrupt());
    await page.waitForFunction(()=>events.includes('cancel_ack'),null,{timeout:4000});
    const cancelled=await page.evaluate(()=>({reply:display.reply,last:audit.speech.at(-1)?.patch??null}));
    assert.equal(cancelled.last,null,'interrupt clears the speech cue');
    await page.evaluate(()=>emitTranscript([['SG_a7_4','打断后的这句也不显示。',true]]));
    await page.waitForTimeout(900);
    const interrupted=await page.evaluate(()=>display.reply);
    assert.ok(!interrupted.includes('打断后的'),'post-interrupt transcript for the cancelled turn is ignored');

    await page.evaluate(()=>Voice.stop());
    assert.equal(await page.locator('audio').count(),0);
    const cleaned=await page.evaluate(()=>({reply:display.reply,last:audit.speech.at(-1)?.patch??null}));
    assert.equal(cleaned.reply,''); assert.equal(cleaned.last,null);
    // A fresh call starts with no reply or expression cue left over.
    await page.evaluate(()=>Voice.start());
    await page.waitForFunction(()=>events.filter(e=>e==='call_start').length>=2,null,{timeout:5000});
    const fresh=await page.evaluate(()=>({reply:display.reply,last:audit.speech.at(-1)?.patch??null}));
    assert.equal(fresh.reply,''); assert.equal(fresh.last,null);
    await page.evaluate(()=>Voice.stop());
    // Audio playback must wait until setMicrophoneEnabled(true) + captureStarted(false) finish,
    // preventing mid-getUserMedia HAL attachment races on Samsung S24 WebView, and observePlayback()
    // must run at the start of every assistant voice turn.
    await page.evaluate(()=>{
      events.length = 0;
      setName('personal-xiaoke');
      window.releaseMicGate = null;
      const origConnect = window.LivekitClient.Room;
      window.LivekitClient.Room = class extends origConnect {
        constructor(opts) {
          super(opts);
          this.localParticipant.setMicrophoneEnabled = enabled => new Promise(resolve => {
            micChanges.push(enabled);
            window.releaseMicGate = resolve;
          });
        }
      };
      window.pendingStart = Voice.start();
    });
    await page.waitForFunction(()=>typeof window.releaseMicGate === 'function',null,{timeout:3500});
    assert.equal(await page.locator('audio').count(),0,'<audio> must not attach mid-getUserMedia HAL transition');
    await page.evaluate(()=>{ window.releaseMicGate(); return window.pendingStart; });
    await page.waitForFunction(()=>events.includes('route_after_mic_false') && events.includes('connected'),null,{timeout:3500});
    assert.equal(await page.locator('audio').count(),1,'<audio> attaches immediately once mic capture and speaker route settle');
    await page.evaluate(()=>emitTranscript([['SG_a1_0','你好，我在。',false]]));
    assert.ok(await page.evaluate(()=>events.includes('observe_playback')),'new assistant turn verifies native speaker route');
    await page.evaluate(()=>Voice.stop());
    console.log('PASS early subscription, identity gate/revocation, post-capture audio attach, PCM playback, stable element, reconnect recovery, gesture retry, worker-timed captions/semantics, interrupt cleanup, new-call reset, teardown');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
