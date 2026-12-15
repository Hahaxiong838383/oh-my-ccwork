import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_VOICE_PROGRESS_WINDOWS, isVoiceCompletion, withVoiceProgress } from './voice-progress.js';

const windows = {chatWaitMs: 15, searchWaitMs: 5};
const signal = () => new AbortController().signal;
const testRoom = 'pv-' + 'a'.repeat(32);

test('only worker streaming room IDs receive spoken progress', () => {
  assert.ok(isVoiceCompletion(testRoom, false));
  assert.ok(!isVoiceCompletion(testRoom, true));
  for (const room of [undefined, 'diagnostic', 'pv-1234', testRoom + 'x']) {
    assert.ok(!isVoiceCompletion(room, false));
  }
});
test('quick tool and chat replies pass through without a preface or a timer delay', async () => {
  for (const body of ['北京时间七点。', '清晨我们一起出门，', '好的。']) {
    const out: string[] = [];
    const result = await withVoiceProgress(testRoom, async (say, lookup) => {
      lookup();
      await say(body);
      if (body.length >= 6) assert.deepEqual(out, [body]);
      return body;
    }, async s => { out.push(s); }, signal(), windows);
    await delay(20);
    assert.equal(result, body);
    assert.deepEqual(out, [body]);
  }
});
test('while looking up, one stand-alone sentence precedes slow body; stored answer stays clean', async () => {
  const seen = new Set();
  for (let i = 0; i < 2; i++) {
    const out: string[] = [];
    const body = '我找到了两条来源。';
    const result = await withVoiceProgress(testRoom, async (say, lookup) => {
      lookup();
      await delay(25);
      assert.equal(out.length, 1);
      assert.ok(Array.from(out[0]).length >= 6 && out[0].endsWith('。'));
      assert.ok(!seen.has(out[0]));
      seen.add(out[0]);
      await say(body);
      return body;
    }, async s => { out.push(s); }, signal(), windows);
    assert.equal(result, body);
    assert.equal(out.length, 2);
    assert.equal(out[1], body);
  }
});
test('a delayed incomplete model token cannot suppress the first audible sentence, or reorder writes', async () => {
  const out: string[] = [];
  await withVoiceProgress(testRoom, async say => {
    await say('肥');
    await delay(40);
    await say('皂泡会反光。');
  }, async s => { await delay(1); out.push(s); }, signal(), windows);
  assert.equal(out.length, 3);
  assert.ok(out[0].endsWith('。') && Array.from(out[0]).length >= 6);
  assert.equal(out.slice(1).join(''), '肥皂泡会反光。');
  // Repeated slow ordinary turns within the cooldown go straight to the answer.
  const next: string[] = [];
  await withVoiceProgress(testRoom, async say => { await delay(25); await say('是薄膜干涉。'); }, async s => { next.push(s); }, signal(), windows);
  assert.deepEqual(next, ['是薄膜干涉。']);
});
test('simultaneous slow chats on separate devices each get one cue and keep independent cooldowns', async () => {
  const rooms = ['b', 'c'].map(byte => 'pv-' + byte.repeat(32));
  async function question(room: string) {
    const out: string[] = [];
    await withVoiceProgress(room, async say => {
      await delay(30);
      await say('这次已经想好了。');
    }, async s => { out.push(s); }, signal(), windows);
    return out;
  }
  const first = await Promise.all(rooms.map(question));
  for (const chunks of first) {
    assert.equal(chunks.length, 2);
    assert.equal(chunks[1], '这次已经想好了。');
  }
  const repeated = await Promise.all(rooms.map(question));
  assert.deepEqual(repeated, [['这次已经想好了。'], ['这次已经想好了。']]);
});
test('interrupting before and after acknowledgement never writes late audio', async () => {
  for (const wait of [0, 25]) {
    const controller = new AbortController();
    const out: string[] = [];
    const run = withVoiceProgress(testRoom, async (say, lookup) => {
      lookup();
      await delay(60, undefined, {signal: controller.signal});
      await say('过期的答复。');
    }, async s => { out.push(s); }, controller.signal, windows);
    if (wait) await delay(wait);
    controller.abort();
    await assert.rejects(run, {name: 'AbortError'});
    await delay(15);
    assert.equal(out.length, Number(wait > 0));
    assert.ok(!out.includes('过期的答复。'));
  }
});

test('default wait windows shorten slow chat and search waits while fast replies still cancel before firing', async () => {
  assert.deepEqual(DEFAULT_VOICE_PROGRESS_WINDOWS, {chatWaitMs: 580, searchWaitMs: 250});
  const fastRoom = 'pv-' + 'd'.repeat(32);
  const out: string[] = [];
  const reply = await withVoiceProgress(fastRoom, async say => {
    await delay(30);
    await say('现在是北京时间十二点。');
    return '现在是北京时间十二点。';
  }, async s => { out.push(s); }, signal());
  await delay(60);
  assert.equal(reply, '现在是北京时间十二点。');
  assert.deepEqual(out, ['现在是北京时间十二点。']);
});

test('keyword chooses a custom scene; real search overrides it; cancelling and fast replies do not emit receipts',async()=>{
  const {applySceneLibrary,applyVoiceCues,defaultVoiceCues}=await import('./voice-progress.js');
  const {fromLegacy,prewarmPhrases,matchScene}=await import('./cue-scenes.js');
  const lib=fromLegacy(defaultVoiceCues);
  const local={id:'rainbow',name:'虹',keywords:['故事','讲故事','彩虹故事'],phrases:['我来听听彩虹的声音。'],waitMs:100,enabled:true};
  lib.scenes.push(local);
  assert.equal(matchScene(lib.scenes,'我要讲故事').scene.id,'rainbow');
  assert.equal(matchScene(lib.scenes,'说个普通话题').scene.id,'chat');
  const prewarm=prewarmPhrases(lib).phrases;
  assert(prewarm.includes(local.phrases[0]));
  assert(prewarm.indexOf(local.phrases[0]) < prewarm.indexOf(defaultVoiceCues.chat[1]));
  applySceneLibrary(lib);
  try{
    for (const mode of ['slow','search','fast','brief','off']) {
      if(mode==='off'){applySceneLibrary({...lib,scenes:lib.scenes.map(s=>({...s,enabled:false}))});}
      const out:string[]=[], receipts:any[]=[];
      await withVoiceProgress(testRoom+mode,async(say,search,suppress)=>{
        if(mode==='search')search();
        if(mode==='brief')suppress();
        if(mode!=='fast') await delay(40);
        await say('这里就是我的回复。');
      },async text=>{out.push(text);},signal(),{chatWaitMs:10,searchWaitMs:10,text:'来聊彩虹故事',onCue:c=>receipts.push(c)});
      if(mode==='slow'||mode==='search'){
        assert.equal(out.length,2);assert.equal(receipts.length,1);
        assert.equal(receipts[0].sceneId,mode==='slow'?'rainbow':'search');
        assert.equal(receipts[0].keyword,mode==='slow'?'彩虹故事':null);
        assert.equal(receipts[0].phrase,out[0]);
      }else{assert.deepEqual(out,['这里就是我的回复。']);assert.equal(receipts.length,0);}
    }
  }finally{applyVoiceCues(defaultVoiceCues);}
});

test('a capable voice worker receives the cue before a pending lookup and only the answer on its text stream', async () => {
  const frames: string[] = [];
  let release!: () => void;
  const lookupPending = new Promise<void>(resolve => { release = resolve; });
  const writeCue = async (text: string) => {
    assert.ok(text.trim());
    frames.push('cue');
    release();
  };
  const reply = await withVoiceProgress(testRoom, async (say, lookup) => {
    lookup();
    await lookupPending;
    assert.deepEqual(frames, ['cue']);
    await say('明天白天晴。');
    return '明天白天晴。';
  }, async text => { frames.push(text); }, signal(), {...windows, writeCue});
  assert.deepEqual(frames, ['cue', reply]);
});

test('cancellation after a distinct cue blocks a provider result that still arrives', async () => {
  const controller = new AbortController();
  const frames: string[] = [];
  let release!: () => void;
  const lookupPending = new Promise<void>(resolve => { release = resolve; });
  const reply = withVoiceProgress(testRoom, async (say, lookup) => {
    lookup();
    await lookupPending;
    await say('旧的天气预报。');
  }, async text => { frames.push(text); }, controller.signal, {
    ...windows,
    writeCue: async () => { frames.push('cue'); controller.abort(); release(); },
  });
  await assert.rejects(reply, {name: 'AbortError'});
  assert.deepEqual(frames, ['cue']);
});

test('two-syllable conversational openers release at first comma while single-char comma waits', async () => {
  const fastOut: string[] = [];
  await withVoiceProgress(testRoom, async say => {
    await say('好呀，');
    assert.deepEqual(fastOut, ['好呀，']);
    await say('我们接着往下讲。');
  }, async s => { fastOut.push(s); }, signal(), {chatWaitMs: 80, searchWaitMs: 25});
  assert.deepEqual(fastOut, ['好呀，', '我们接着往下讲。']);

  const singleCharOut: string[] = [];
  await withVoiceProgress(testRoom, async say => {
    await say('嗯，');
    assert.deepEqual(singleCharOut, []);
    await say('可以这样安排。');
  }, async s => { singleCharOut.push(s); }, signal(), {chatWaitMs: 80, searchWaitMs: 25});
  assert.deepEqual(singleCharOut, ['嗯，可以这样安排。']);

  const emDashOut: string[] = [];
  await withVoiceProgress(testRoom, async say => {
    await say('讲个小故事—');
    assert.deepEqual(emDashOut, []);
    await say('—海边杂货铺。');
    assert.deepEqual(emDashOut, ['讲个小故事——海边杂货铺。']);
  }, async s => { emDashOut.push(s); }, signal(), {chatWaitMs: 80, searchWaitMs: 25});
});

test('non-primary tenant useDefaultLibrary isolates custom owner cue scenes and phrases', async () => {
  const {applySceneLibrary,applyVoiceCues,defaultVoiceCues}=await import('./voice-progress.js');
  const {fromLegacy}=await import('./cue-scenes.js');
  const customLib=fromLegacy(defaultVoiceCues);
  customLib.scenes.push({id:'secret_proj',name:'内部项目',keywords:['保密代号'],phrases:['我查下你的保密代号。'],waitMs:100,enabled:true});
  applySceneLibrary(customLib);
  try {
    const isolatedReceipts:any[]=[];
    await withVoiceProgress(testRoom+'tenant2', async say => {
      await delay(30);
      await say('普通回答。');
    }, async () => {}, signal(), {chatWaitMs:10, text:'聊聊保密代号', useDefaultLibrary:true, onCue:c=>isolatedReceipts.push(c)});
    assert.equal(isolatedReceipts.length, 1);
    assert.equal(isolatedReceipts[0].sceneId, 'chat');
    assert.notEqual(isolatedReceipts[0].phrase, '我查下你的保密代号。');
  } finally {
    applyVoiceCues(defaultVoiceCues);
  }
});
