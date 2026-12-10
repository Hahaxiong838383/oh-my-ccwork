// Use one real RTC room and observe actual WebRTC audio tracks and the APK's playback element.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

module.exports = async function verifyApkModalities({phone, newPhone, voiceReady, speak, ended, observations, audioDir}) {
  await phone.evaluate(() => {
    const connections = new Set();
    const original = RTCPeerConnection.prototype.setLocalDescription;
    RTCPeerConnection.prototype.setLocalDescription = function (...args) {
      connections.add(this);
      return original.apply(this, args);
    };
    window.outgoingMic = async () => {
      let packets = 0, enabled = false;
      for (const peer of connections) {
        for (const sender of peer.getSenders()) {
          const t = sender.track;
          if (t?.kind === 'audio' && t.enabled && t.readyState === 'live') enabled = true;
        }
        for (const item of (await peer.getStats()).values()) {
          if (item.type === 'outbound-rtp' && item.kind === 'audio') packets += item.packetsSent;
        }
      }
      return {packets, enabled};
    };
  });
  await phone.locator('#btn-call').click();
  await voiceReady(phone);
  await speak(phone, 'weather-beijing.wav', '北京', '北京.*明天|明天.*北京');
  const spoken = await phone.evaluate(() => outgoingMic());
  assert.ok(spoken.enabled && spoken.packets > 0, 'microphone has a real active RTP track');
  await phone.waitForFunction(() => testState.renders.at(-1)?.phase === 'listening' &&
    performance.now()-(testState.audioPeaks.at(-1)||0) > 1800, null, {timeout:30000});
  await phone.locator('#btn-mic').click();
  await phone.waitForFunction(async () => !(await outgoingMic()).enabled);
  // Allow any packet queued by the mute gesture to leave before the observation window.
  await phone.waitForTimeout(500);
  const muted = await phone.evaluate(async () => ({
    at:performance.now(), mic:await outgoingMic(), peaks:testState.audioPeaks.length,
  }));
  // Speak a recognizable, unrelated question into the same virtual hardware while muted.
  await phone.evaluate(wav=>speakTestWav(wav),readFileSync(join(audioDir,'barge-clock.wav')).toString('base64'));
  await phone.locator('#text-input').fill('上海呢');
  await phone.locator('#btn-text-send').click();
  await phone.waitForFunction(() => /上海/.test(document.querySelector('#reply-text').textContent) &&
    /明天/.test(document.querySelector('#reply-text').textContent), null, {timeout:30000});
  await phone.waitForTimeout(2000);
  const after = await phone.evaluate(async () => ({
    mic:await outgoingMic(), peaks:testState.audioPeaks.length, at:performance.now(),
    clockTranscript:testState.renders.some(r=>/几点/.test(r.mine)),
    sources:document.querySelector('#reply-sources').hidden ? '' : document.querySelector('#reply-sources').innerText,
  }));
  assert.equal(after.mic.enabled, false);
  assert.equal(after.mic.packets, muted.mic.packets, 'audio RTP packets sent while microphone is off');
  assert.equal(after.peaks, muted.peaks, 'unexpected playback during silent text follow-up');
  assert.equal(after.clockTranscript, false, 'muted microphone produced a clock question');
  assert.match(after.sources, /中国天气网|上海/);
  await phone.locator('#btn-mic').click();
  await phone.waitForFunction(async () => (await outgoingMic()).enabled);
  await speak(phone, 'weather-follow.wav', '后天', '上海.*后天|后天.*上海');
  assert.deepEqual(observations,[{status:200,claim:false}], 'all three questions used one ticket');
  console.log('PASS signed page changed from spoken Beijing to typed Shanghai and back to spoken Shanghai without reconnecting '+JSON.stringify({
    activeRtpPackets:spoken.packets,mutedWindowMs:Math.round(after.at-muted.at),
    mutedRtpPackets:after.mic.packets-muted.mic.packets,mutedPlaybackPeaks:after.peaks-muted.peaks,
    mutedClockRecognized:after.clockTranscript,finalVoiceWithAudio:true,tickets:observations.length,
  }));
  await phone.locator('#btn-call').click();
  await ended(phone);

  const textPhone = await newPhone();
  await textPhone.evaluate(() => {
    window.micAccess = {permission:0, capture:0};
    NightHost.micPermission = id => { micAccess.permission++; queueMicrotask(()=>Voice.onPermission(id,false)); };
    navigator.mediaDevices.getUserMedia = async () => {
      micAccess.capture++;
      throw new DOMException('Permission denied', 'NotAllowedError');
    };
  });
  await textPhone.locator('#btn-call').click();
  await textPhone.waitForFunction(() => document.querySelector('#status-text').textContent.includes('权限') && !Voice.debugState().active);
  assert.equal(observations.length,1,'denied voice start must not request a ticket');
  await textPhone.getByRole('button',{name:'仅用文字开始对话'}).click();
  await textPhone.locator('#text-input').fill('现在北京时间几点');
  await textPhone.locator('#btn-text-send').click();
  await textPhone.waitForFunction(() => /北京时间.+(?:点|[:：]\d)/.test(document.querySelector('#reply-text').textContent),null,{timeout:20000});
  assert.deepEqual(await textPhone.evaluate(() => micAccess),{permission:1,capture:0});
  assert.equal(observations.length,2,'one new ticket starts the text-only session');
  await textPhone.locator('#btn-call').click();
  await ended(textPhone);
  console.log('PASS fresh signed page: rejected voice permission before ticket, then text-only clock reply; no capture request');
};
