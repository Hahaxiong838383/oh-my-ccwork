// Opt-in real provider exercise for verify-handoff-rtc.cjs --night-audio.
// Input is the four synthetic 24 kHz S16LE files from render_night_rtc_stimuli.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

module.exports = async function verifyNightCall(page, audioDir) {
  let previousRoom;
  async function joinCall() {
    await page.locator('#connect-text').click();
    await page.waitForFunction(() => active?.voicePeer && active?.peer);
    const roomName = await page.evaluate(async () => {
      const room = active.room;
      const ctx = new AudioContext({sampleRate:48000});
      await ctx.resume();
      const mic = ctx.createMediaStreamDestination();
      const frames = [], captions = [];
      room.on(LivekitClient.RoomEvent.DataReceived,(data,peer,kind,topic) => {
        if (topic !== 'personal.v1.output' || !isWorker(peer)) return;
        const frame = JSON.parse(new TextDecoder().decode(data));
        if (frame.type==='ready' || frame.type==='session_mode') frames.push(frame);
      });
      room.on(LivekitClient.RoomEvent.TranscriptionReceived,(items,who) => {
        for(const item of items) if(item.final) captions.push({text:item.text,worker:isWorker(who)});
      });
      window.testNight = {ctx,mic,frames,captions};
      const track = mic.stream.getAudioTracks()[0];
      await room.localParticipant.publishTrack(track,{source:LivekitClient.Track.Source.Microphone, dtx:false});
      return room.name;
    });
    if(previousRoom) assert.notEqual(roomName,previousRoom,'must enter a fresh voice room');
    previousRoom=roomName;
    await page.waitForFunction(()=>document.querySelector('#tracks audio')?.srcObject?.getAudioTracks().length);
  }
  async function readMode() {
    return page.evaluate(async () => {
      const id = crypto.randomUUID().replaceAll('-','');
      const room = active.room;
      const target = active.peer.identity;
      const frame={type:'hello',id,recipient:target};
      for(let retry=0;retry<8;retry++){
        await room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(frame)),{
          reliable:true,topic:'personal.v1.input',destinationIdentities:[target]});
        await new Promise(done=>setTimeout(done,600));
        const ready=testNight.frames.find(f=>f.type==='ready' && f.id===id);
        if(ready)return ready.night_whisper;
      }
      throw Error('authenticated Worker mode readback unavailable');
    });
  }
  async function speak(name, userMatch, responseMatch) {
    const pcm = readFileSync(join(audioDir,name+'.pcm'));
    const before=await page.evaluate(base64=>{
      const bytes=Uint8Array.from(atob(base64),ch=>ch.charCodeAt(0));
      const samples=new DataView(bytes.buffer);
      const {ctx,mic,captions}=testNight;
      const buffer=ctx.createBuffer(1,bytes.length/2,24000);
      const values=buffer.getChannelData(0);
      for(let i=0;i<values.length;i++)values[i]=samples.getInt16(i*2,true)/32768;
      const src=ctx.createBufferSource();
      src.buffer=buffer;
      src.connect(mic);
      src.start();
      return captions.length;
    },pcm.toString('base64'));
    try {
      await page.waitForFunction(({before,userMatch,responseMatch})=>{
        const all=testNight.captions.slice(before);
        return all.some(x=>!x.worker && new RegExp(userMatch).test(x.text)) &&
          all.some(x=>x.worker && new RegExp(responseMatch).test(x.text));
      },{before,userMatch,responseMatch},{timeout:25000});
    } catch(error) {
      const captions=await page.evaluate(at=>testNight.captions.slice(at),before);
      throw Error(name+' lacked matching final captions: '+JSON.stringify(captions));
    }
    console.log('PASS real private voice captions',name,JSON.stringify(await page.evaluate(at=>testNight.captions.slice(at),before)));
  }
  await joinCall();
  assert.equal(await readMode(),false);
  await speak('enable','小声说','这通我轻声说');
  assert.equal(await readMode(),true);
  await speak('question','北京.*几点','点|时');
  assert.equal(await readMode(),true);
  await speak('mention','小声说.*(什么|啥)意思','是指降低说话的音量');
  assert.equal(await readMode(),true);
  await speak('normal','恢复正常音量','恢复正常音量');
  assert.equal(await readMode(),false);
  await speak('enable','小声说','这通我轻声说');
  await page.locator('#end').click();
  await page.locator('#compose').waitFor({state:'hidden'});
  await joinCall();
  assert.equal(await readMode(),false);
  console.log('PASS real cloud ASR and TTS with the private RTC Worker: quiet command, independent clock, quoted term, explicit restore, fresh room defaults to standard');
};
