// The signed page, LiveKit audio and Worker control acknowledgements run unchanged.
// The fixture supplies synthetic microphone input and one repeatable, long reply.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

module.exports = async function verifyApkInterrupt(page, audioDir) {
  const clock = () => page.evaluate(() => performance.now());
  async function play(file) {
    const bytes = readFileSync(join(audioDir, file)).toString('base64');
    return page.evaluate(async wav => {
      const t = performance.now();
      await speakTestWav(wav);
      return t;
    }, bytes);
  }
  async function narration() {
    const start = await play('narration.wav');
    await page.waitForFunction(start => {
      const fresh = testState.renders.find(r => r.at > start && /小声说/.test(r.mine) && !r.reply);
      const reply = fresh && testState.renders.find(r => r.at > fresh.at && r.reply.includes('公园'));
      return reply && testState.audioPeaks.some(at => at >= reply.at && performance.now()-at < 150);
    }, start, {timeout:45000});
    return start;
  }
  async function ready() {
    await page.waitForFunction(() => testState.renders.at(-1)?.phase === 'listening' &&
      performance.now()-(testState.audioPeaks.at(-1) || 0)>1500, null, {timeout:25000});
  }
  const toggle = page.locator('#btn-barge-mode');
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  await toggle.click();
  await page.waitForFunction(() => document.querySelector('#btn-barge-mode').getAttribute('aria-pressed')==='true');
  await narration();
  const noiseAt = await clock();
  const before = await page.evaluate(() => testState.events.filter(e => e === 'tx_caption').length);
  await play('tv-stop.wav');
  await page.waitForTimeout(1100);
  await play('cough.wav');
  await page.waitForTimeout(750);
  await play('barge-clock.wav');
  await page.waitForTimeout(2400);
  const observation = await page.evaluate(({noiseAt,before}) => ({
    captionDelta:testState.events.filter(e => e === 'tx_caption').length-before,
    nearStart:testState.audioPeaks.some(t => t>=noiseAt && t<noiseAt+500),
    stillPlaying:testState.audioPeaks.some(t => performance.now()-t<180),
    elapsedMs:Math.round(performance.now()-noiseAt),
  }),{noiseAt,before});
  assert.equal(observation.captionDelta,0,'a background stimulus started a new visible turn');
  assert.ok(observation.nearStart && observation.stillPlaying, 'narration must outlast all injected sounds');
  const interrupt = page.locator('#btn-interrupt');
  await interrupt.waitFor({state:'visible'});
  assert.ok(await interrupt.isEnabled());
  // Time the user input inside the page, excluding any wait for Playwright actionability.
  await interrupt.evaluate(el => el.addEventListener('click', () => { window.tapTime=performance.now(); }, {capture:true,once:true}));
  await interrupt.click();
  await page.waitForFunction(() => testState.events.includes('cancel_ack'),null,{timeout:8000});
  await page.waitForTimeout(850);
  const stopped = await page.evaluate(() => {
    const after=testState.audioPeaks.filter(t=>t>=tapTime);
    return {audioPeaksAfterTap:after.length,lastPeakAfterTapMs:Math.round(after.length?after.at(-1)-tapTime:0),
      cancelAcks:testState.events.filter(e=>e==='cancel_ack').length};
  });
  assert.equal(stopped.cancelAcks,1);
  assert.ok(stopped.lastPeakAfterTapMs<250,'old reply still audible after manual interrupt');
  await ready();
  await toggle.click();
  await page.waitForFunction(() => document.querySelector('#btn-barge-mode').getAttribute('aria-pressed')==='false');
  await narration();
  const naturalAt=await play('barge-clock.wav');
  await page.waitForFunction(start=>{
    const mine=testState.renders.find(r=>r.at>start && /现在几点|北京时间|北京.*几点/.test(r.mine));
    const clock=mine && testState.renders.find(r=>r.at>=mine.at && /北京时间[^。]{0,10}(?:[零〇一二两三四五六七八九十0-9]+点|\d{1,2}[:：]\d{2})/.test(r.reply));
    return clock && testState.audioPeaks.some(t=>t>=clock.at);
  },naturalAt,{timeout:35000});
  console.log('PASS APK interruption '+JSON.stringify({tap:observation,stopped,naturalClockAnsweredWithAudio:true}));
};
