// Comprehensive browser test suite for S24 personal handset scenarios:
// 06 (sources), 13 (bridge/cancel/timing/hotwords), 14 (tap-to-interrupt),
// 15 (same-room voice/text + zero-mic + 200% font scale), 16 (audio pause/resume/lockscreen/idempotency),
// 23/24 (offline tools drawer, reminders & calendar RPC), 26 (single-image preview/binding), 34 (night whisper & confirm chime).
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const assets = path.resolve(process.argv[2] || path.join(__dirname, '../build/assets'));
const sdkPath = process.env.LIVEKIT_UMD || path.resolve(__dirname, '../../web/personal/node_modules/livekit-client/dist/livekit-client.umd.js');
const origin = 'http://localhost:13974';

async function setupPage(browser, initOpts = {}) {
  const page = await browser.newPage({
    viewport: initOpts.viewport || { width: 412, height: 860 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true
  });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route(origin + '/**', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (name === 'livekit.js') {
      const body = await fs.readFile(path.join(assets, name)).catch(() => fs.readFile(sdkPath));
      return route.fulfill({ contentType: 'text/javascript', body });
    }
    const file = path.join(assets, name);
    const body = await fs.readFile(file);
    const ext = path.extname(name);
    const ct = ext === '.html' ? 'text/html' : ext === '.css' ? 'text/css' : ext === '.js' ? 'text/javascript' : 'application/octet-stream';
    return route.fulfill({ contentType: ct, body });
  });

  await page.addInitScript(opts => {
    window.__test = {
      sent: [],
      openedUrls: [],
      handoffClaims: [],
      callStates: [],
      micPermCalls: 0,
      tickets: 0,
      online: opts.online !== false,
      micChanges: [],
      lockCallStates: [],
      confirmChimes: 0,
      calendarOps: [],
      reminders: [],
      notifGranted: opts.notifGranted !== false,
      exactAlarm: opts.exactAlarm !== false,
      micGranted: opts.micGranted !== false,
      visionEnabled: opts.visionEnabled !== false
    };

    const origStart = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      const dur = this.buffer ? this.buffer.length / this.buffer.sampleRate : 0;
      // Confirm chime is ~143ms (0.143s); touch sounds are >= 190ms.
      if (dur > 0.10 && dur < 0.17) window.__test.confirmChimes++;
      return origStart.apply(this, args);
    };

    window.NightHost = {
      paired: () => true,
      event() {},
      setCall(active) { window.__test.callStates.push(active); },
      setLockScreenCall(v) { window.__test.lockCallStates.push(Boolean(v)); },
      audioRoute: () => JSON.stringify({ route: 'speaker', headsetConnected: false }),
      networkStatus: () => JSON.stringify({ online: window.__test.online, metered: false }),
      openSourceUrl(url) { window.__test.openedUrls.push(url); return true; },
      micPermission(id) {
        window.__test.micPermCalls++;
        queueMicrotask(() => window.Voice.onPermission(id, window.__test.micGranted));
      },
      ticket(id) {
        window.__test.tickets++;
        const reply = opts.callActive ? {error:'call_active',generation:7} : {url:'wss://pa.hahaxiong.cc:8666',token:'fixture-token',room:'pv-testroom'};
        queueMicrotask(() => window.Voice.onTicket(id,reply));
      },
      handoffTicket(id,generation,claim) {
        window.__test.handoffClaims.push([generation,claim]);
        const reply = window.__test.handoffClaims.length===1 ? {state:'releasing'} : {url:'wss://pa.hahaxiong.cc:8666',token:'fixture-token',room:'pv-successor'};
        queueMicrotask(() => window.Voice.onTicket(id,reply));
      },
      notificationPermissionStatus: () => JSON.stringify({ granted: window.__test.notifGranted, dndActive: false, exactAlarm: window.__test.exactAlarm }),
      approxLocation(id){queueMicrotask(()=>window.Voice.onApproxLocation(id,window.__test.mapPoint||null));},
      reminderList: () => JSON.stringify(window.__test.reminders),
      reminderSchedule(raw) {
        const spec = JSON.parse(raw);
        if (!window.__test.notifGranted) {
          return JSON.stringify({ ok: false, id: 'rem_denied', status: 'permission_denied', message: '未开启系统通知权限，无法在本机弹出提醒' });
        }
        const item = { id: spec.id || 'rem_1', title: spec.title || '提醒', status: 'scheduled_local', triggerAtMs: Date.now() + 120000 };
        window.__test.reminders.push(item);
        return JSON.stringify({ ok: true, id: item.id, status: 'scheduled_local', item });
      },
      reminderSnooze(id, mins) {
        const it = window.__test.reminders.find(x => x.id === id);
        if (it) it.status = 'snoozed';
        return JSON.stringify({ ok: true, id, status: 'snoozed', minutes: mins });
      },
      reminderCancel(id) {
        const it = window.__test.reminders.find(x => x.id === id);
        if (it) it.status = 'cancelled';
        return JSON.stringify({ ok: true, id, status: 'cancelled' });
      },
      reminderAck(id) {
        const it = window.__test.reminders.find(x => x.id === id);
        if (it) it.status = 'acknowledged';
        return JSON.stringify({ ok: true, id, status: 'acknowledged' });
      },
      calendarList: () => JSON.stringify({
        ok: true, hasWritePermission: true, selectedCalendarId: 7,
        calendars: [{ id: 7, displayName: '私人日程', writable: true }, { id: 8, displayName: '订阅只读', writable: false }]
      }),
      calendarCreate(raw) {
        const req = JSON.parse(raw);
        window.__test.calendarOps.push(['create', req]);
        if (req.title === '冲突预约') {
          return JSON.stringify({
            ok: false, code: 'conflict', message: '目标时段已有其他日程，未写入新事件',
            suggestions: [{ startMs: req.endMs, endMs: req.endMs + 1800000, durationMinutes: 30, timeZone: 'Asia/Shanghai' }]
          });
        }
        return JSON.stringify({ ok: true, code: 'created', eventId: '42', startMs: req.startMs, endMs: req.endMs, durationMinutes: 30, timeZone: req.timeZone || 'Asia/Shanghai' });
      },
      calendarUpdate(raw) {
        const req = JSON.parse(raw);
        window.__test.calendarOps.push(['update', req]);
        return JSON.stringify({ ok: true, code: 'updated', eventId: req.eventId, startMs: req.startMs, endMs: req.endMs, durationMinutes: 30, timeZone: req.timeZone || 'Asia/Shanghai' });
      }
    };
  }, initOpts);

  await page.goto(origin);

  // Patch LivekitClient.Room after livekit.js loaded (or before session starts)
  await page.evaluate(() => {
    const sdk = window.LivekitClient;
    const info = {
      identity: 'agent-xiaoke', sid: 'PA_worker', kind: sdk.ParticipantKind.AGENT, state: 2, version: 1,
      attributes: { 'lk.agent.name': 'personal-xiaoke' },
      tracks: [{ type: 0, source: 2, sid: 'TR_voice', name: 'agent-voice', layers: [], codecs: [] }]
    };
    const enc = new TextEncoder(), dec = new TextDecoder();
    window.emitWorkerData = (topic, obj) => {
      window.__room.emit(sdk.RoomEvent.DataReceived, enc.encode(JSON.stringify(obj)), window.__peer, 0, topic);
    };
    window.emitAgentTranscript = items => {
      window.__room.emit(sdk.RoomEvent.TranscriptionReceived,
        items.map(([id, text, final]) => ({ id, text, final, startTime: 0, endTime: 0, language: 'zh' })), window.__peer);
    };
    window.emitUserTranscript = items => {
      window.__room.emit(sdk.RoomEvent.TranscriptionReceived,
        items.map(([id, text, final]) => ({ id, text, final, startTime: 0, endTime: 0, language: 'zh' })), window.__room.localParticipant);
    };
    window.LivekitClient = {
      ...sdk,
      Room: class extends sdk.Room {
        constructor(opts) {
          super(opts);
          window.__room = this;
          this.rpcMethods = new Map();
          this.registerRpcMethod = (name, handler) => this.rpcMethods.set(name, handler);
          this.getSid = async () => this.testRoomSid;
          this.testRoomSid = "RM_original";
          this.connect = async () => {
            this.setAndEmitConnectionState(sdk.ConnectionState.Connected);
            window.__toneCtx = new AudioContext();
            await window.__toneCtx.resume();
            const dest = window.__toneCtx.createMediaStreamDestination();
            const osc = window.__toneCtx.createOscillator();
            const gain = window.__toneCtx.createGain();
            gain.gain.value = 0.5;
            osc.connect(gain).connect(dest);
            osc.start();
            window.__remoteGain = gain.gain;
            const peer = window.__peer = this.getOrCreateParticipant(info.identity, info);
            peer.updateInfo(info);
            const pub = peer.audioTrackPublications.get('TR_voice');
            pub.setTrack(new sdk.RemoteAudioTrack(dest.stream.getAudioTracks()[0].clone(), 'TR_voice', undefined));
          };
          this.disconnect = async () => {};
          this.localParticipant.setMicrophoneEnabled = async enabled => {
            window.__test.micChanges.push(Boolean(enabled));
          };
          this.localParticipant.publishData = async (data, options) => {
            const frame = JSON.parse(dec.decode(data));
            window.__test.sent.push({ topic: options.topic, frame });
            if (options.topic === 'personal.v1.input' && frame.type === 'hello') {
              queueMicrotask(() => window.emitWorkerData('personal.v1.output', {
                type: 'ready', voice: true, id: frame.id, device_location:true, vision_enabled: window.__test.visionEnabled, hotword_version: 'hw-v1'
              }));
            } else if (options.topic === 'control' && frame.type === 'cancel') {
              queueMicrotask(() => window.emitWorkerData('control', {
                type: 'cancel.ack', src: 'worker', seq: frame.seq, trace_id: frame.trace_id,
                cancelled_turns: frame.payload?.cancel_turn_ids || []
              }));
            }
          };
        }
      }
    };
  });
  return { page, errors };
}

async function imageSelectionRaces(browser) {
  const { page, errors } = await setupPage(browser, { micGranted: false });
  try {
    await page.locator('#btn-text-start').click();
    await page.waitForFunction(() => document.getElementById('app').dataset.active === 'true' && !document.getElementById('btn-text-send').disabled);
    const images = await page.evaluate(() => {
      window.imageRequests = [];
      window.NightHost.pickImage = id => window.imageRequests.push(id);
      return ['A17','B29'].map((label, i) => {
        const c = document.createElement('canvas'); c.width = 100; c.height = 40;
        const ctx = c.getContext('2d');
        ctx.fillStyle = i ? 'green' : 'purple';
        ctx.fillRect(i ? 70 : 0, 0, 30, 40);
        ctx.fillStyle = 'black';
        ctx.fillText(label, i ? 8 : 55, 20);
        return c.toDataURL();
      });
    });
    async function pick() {
      const count = await page.evaluate(() => imageRequests.length);
      await page.locator('#btn-pick-image').click();
      await page.waitForFunction(n => imageRequests.length > n, count);
      return page.evaluate(() => imageRequests.at(-1));
    }
    async function finishPick(id, dataUrl) {
      await page.evaluate(({id,dataUrl}) => Voice.onImagePicked(id,
        dataUrl ? {dataUrl, mime:'image/png', width:100, height:40} : {cancelled:true}), {id,dataUrl});
    }
    async function preview() {
      return page.locator('#image-preview-thumb').getAttribute('src');
    }
    async function ask(text) {
      const start = await page.evaluate(() => window.__test.sent.length);
      await page.locator('#text-input').fill(text);
      await page.locator('#btn-text-send').click();
      await page.waitForFunction(n => window.__test.sent.slice(n).some(x => x.frame.type === 'text'), start);
      const frames = await page.evaluate(n => window.__test.sent.slice(n).map(x => x.frame), start);
      const turn = frames.find(f => f.type === 'text');
      await page.evaluate(id => emitWorkerData('personal.v1.output', {type:'text_result', id, text:'收到'}), turn.id);
      await page.waitForFunction(() => !document.getElementById('btn-text-send').disabled);
      return { bytes:turn.attachment?.data_base64 || null, chunks:frames.filter(f => f.type === 'image_chunk').length, ref:!!turn.attachment_ref };
    }
    const name = url => url === null ? null : (url === images[0] ? 'A' : (url === images[1] ? 'B' : 'unexpected'));
    const packet = ({bytes,chunks,ref}) => ({ image:name(bytes && 'data:image/png;base64,' + bytes), chunks, ref });
    const observed = {};
    await finishPick(await pick(), images[0]);
    await page.waitForFunction(() => document.querySelector('#btn-text-send').textContent === '发送图片' && !document.querySelector('#btn-text-send').disabled);
    const before = await page.evaluate(() => window.__test.sent.length);
    assert.equal(await page.evaluate(() => Voice.sendText('过期的预览', {approvedImageId:'0'.repeat(32)})),false);
    assert.equal(await page.evaluate(() => window.__test.sent.length),before);
    await page.evaluate(() => Voice.sendText('仅发送程序触发的文字'));
    const plain = await page.evaluate(() => window.__test.sent.map(x=>x.frame).filter(f=>f.type==='text').at(-1));
    assert.equal(plain.text,'仅发送程序触发的文字');
    assert.ok(!plain.image_approval && !plain.attachment && !plain.attachment_ref);
    await page.evaluate(id=>emitWorkerData('personal.v1.output',{type:'text_result',id,text:'收到'}),plain.id);

    // Closing the system picker preserves the still-visible previous attachment.
    await finishPick(await pick(), images[0]);
    await finishPick(await pick(), null);
    observed.cancelPicker = [name(await preview()), packet(await ask('请读已选图片'))];

    // Android has returned to the app while its IO thread is decoding B.
    await finishPick(await pick(), images[0]);
    const pendingB = await pick();
    await page.locator('#btn-image-clear').click();
    assert.equal(await preview(), null);
    await finishPick(pendingB, images[1]);
    observed.clear = [name(await preview()), packet(await ask('只发文字'))];

    // Commit this turn before the picker/decoder returns. Nothing may leak into the next turn.
    const pendingA = await pick();
    observed.first = packet(await ask('第一轮纯文字'));
    await finishPick(pendingA, images[0]);
    observed.next = [name(await preview()), packet(await ask('下一轮也是纯文字'))];

    // Older browser FileReader completes after the newer file is already visible.
    await page.evaluate(() => {
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (file) {
        if (file.name === 'older.png') {
          window.readOlder = () => new Promise(resolve => {
            this.addEventListener('loadend', resolve, {once:true});
            read.call(this,file);
          });
        } else read.call(this,file);
      };
    });
    for (const [i,filename] of ['older.png','latest.png'].entries()) {
      await page.locator('#image-file-input').setInputFiles({name:filename, mimeType:'image/png', buffer:Buffer.from(images[i].split(',')[1],'base64')});
    }
    await page.waitForFunction(url => document.querySelector('#image-preview-thumb').getAttribute('src') === url, images[1]);
    await page.evaluate(() => readOlder());
    observed.latest = [name(await preview()), packet(await ask('只能读最后选择的一张'))];

    assert.deepEqual(errors, []);
    return observed;
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    headless: true,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required']
  });

  try {
    const imageFrame = image => ({image, chunks:0, ref:false});
    assert.deepEqual(await imageSelectionRaces(browser), {
      cancelPicker:['A',imageFrame('A')],
      clear:[null,imageFrame(null)],
      first:imageFrame(null),
      next:[null,imageFrame(null)],
      latest:['B',imageFrame('B')]
    }, 'Scenario 26: the preview and the actual RTC image must belong to the current draft');
    // Keep this user turn out of the following bridge-interruption scenario.
    {
      const {page: literals} = await setupPage(browser);
      try {
        await literals.locator('#btn-call').click();
        await literals.waitForFunction(() => document.getElementById('app').dataset.active === 'true' && !document.getElementById('btn-text-send').disabled);
        await literals.evaluate(() => {
          emitUserTranscript([['SG_u_tech', '请检查 AX-17  B2', true]]);
          emitWorkerData('personal.v1.output', {type:'voice_delivery',turn:1,profile:{speech_rate:'normal',motion:'normal',bilingual:{source:'检查 AX-17  B2',translated:'Check AX-17  B2.'}}});
          emitAgentTranscript([['SG_a1_0', 'Check AX-17  B2.', true]]);
        });
        for (const [selector, expected] of [
          ['#mine-text', '请检查 AX-17  B2'],
          ['#reply-text', 'Check AX-17  B2.'],
          ['#translation-source', '检查 AX-17  B2'],
          ['#translation-target', 'Check AX-17  B2.'],
        ]) {
          const field = literals.locator(selector);
          await field.waitFor({state:'visible'});
          assert.equal(await field.innerText(), expected, 'Scenario 19: preserve visible literal spacing in '+selector);
        }
      } finally { await literals.close(); }
    }
    // =========================================================================
    // TEST 1: Scenarios 06, 13, 14, 15 (voice->text->voice), 16, 26, 34
    // =========================================================================
    const { page, errors } = await setupPage(browser);
    await page.locator('#btn-call').click();
    await page.waitForFunction(() => document.getElementById('app').dataset.active === 'true' && !document.getElementById('btn-text-send').disabled);

    // --- Scenario 06: Sources attached to voice_result, HTTPS-only, click calls NightHost.openSourceUrl, cleared on empty/next turn ---
    await page.evaluate(() => {
      emitWorkerData('personal.v1.output',{type:'voice_delivery',turn:1,profile:{speech_rate:'slow',motion:'subtle',bilingual:{source:'请检查 AX-17、B2',translated:'Check AX-17 and B2.'}}});
      emitAgentTranscript([['SG_a1_0', '上月发布的新闻称营收增长 12%。', true]]);
      emitWorkerData('personal.v1.output', {
        type: 'voice_result', id: '1',
        metadata: {
          tool: 'search',
          sources: [
            { title: '官方公告原文', url: 'https://example.org/news/1', date: '2026-12-08', event_date: '2026-11-15' },
            { title: '不安全链接应丢弃', url: 'http://insecure.example.com/x' },
            { title: '脚本链接应丢弃', url: 'javascript:alert(1)' }
          ]
        }
      });
    });
    await page.locator('#reply-sources').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sources-list .source-link').count(), 1, 'Scenario 06: only HTTPS source kept');
    assert.ok((await page.locator('#reply-sources').innerText()).includes('事件 2026-11-15'), 'Scenario 06: event_date rendered');
    await page.locator('#sources-list .source-link').first().click();
    assert.deepEqual(await page.evaluate(() => window.__test.openedUrls), ['https://example.org/news/1'], 'Scenario 06: native openSourceUrl invoked');

    // Empty result / next turn must NEVER carry over previous sources
    assert.equal(await page.locator('#translation-source').textContent(),'请检查 AX-17、B2');
    assert.equal(await page.locator('#translation-target').textContent(),'Check AX-17 and B2.');
    await page.evaluate(() => {
      emitAgentTranscript([['SG_a2_0', '这次没有查到相关资料。', true]]);
      emitWorkerData('personal.v1.output', { type: 'voice_result', id: '2', metadata: { tool: '', sources: [] } });
    });
    assert.ok(await page.locator('#reply-sources').isHidden(), 'Scenario 06: empty/next turn clears previous sources');

    assert.equal(await page.locator('#translation-pair').isHidden(),true);
    // --- Scenario 13: Bridge phrase cancelled before formal caption arrives + separate timing + hotword receipt ---
    await page.evaluate(() => {
      emitWorkerData('personal.v1.output', { type: 'hotwords_updated', version: 'hw-v2', count: 3 });
      emitUserTranscript([['SG_u_search', '查一下某某报告', true]]);
      emitWorkerData('personal.v1.output', { type: 'bridge', turn: 3, text: '我来查一下' });
    });
    await page.waitForFunction(() => Voice.debugState().turnTiming?.bridgeAudioAt > 0, null, { timeout: 3000 });
    assert.equal(await page.evaluate(() => Voice.debugState().turnTiming.formalAudioAt), 0, 'Scenario 13: bridge audio timed separately from formal audio');
    // Interrupt before formal caption for turn 3 arrives
    await page.locator('#btn-interrupt').click();
    await page.waitForFunction(() => Voice.debugState().cancelledTurns.includes(3));
    // Late formal caption & late sources for cancelled turn 3 must be dropped
    await page.evaluate(() => {
      emitAgentTranscript([['SG_a3_0', '迟到的旧搜索结果绝不能上屏。', true]]);
      emitWorkerData('personal.v1.output', {
        type: 'voice_result', id: '3',
        metadata: { tool: 'search', sources: [{ title: '迟到来源', url: 'https://stale.example.org/3' }] }
      });
    });
    assert.ok(!(await page.locator('#reply-text').textContent()).includes('迟到的旧搜索'), 'Scenario 13: stale turn dropped');
    assert.ok(await page.locator('#reply-sources').isHidden(), 'Scenario 13: stale turn sources dropped');
    await page.evaluate(()=>emitWorkerData('state',{k:'speaking',speaking:true}));
    assert.equal(await page.evaluate(()=>document.querySelector('audio').muted),false,'normal interruption accepts the deployed unnumbered speaking signal');
    // New turn 4 ("现在几点") renders cleanly and records formalAudioAt
    await page.evaluate(() => {
      emitUserTranscript([['SG_u_time', '现在几点', true]]);
      emitAgentTranscript([['SG_a4_0', '现在北京时间 14:00。', true]]);
    });
    await page.waitForFunction(() => Voice.debugState().turnTiming?.formalAudioAt > 0, null, { timeout: 3000 });
    assert.equal(await page.locator('#reply-text').textContent(), '现在北京时间 14:00。');
    assert.equal(await page.evaluate(() => Voice.debugState().hotwordVersion), 'hw-v2');

    // A natural change of question can precede or follow the Worker's cancellation notice.
    for (const workerFirst of [false, true]) {
      const bridge = await setupPage(browser);
      const peerPage = bridge.page;
      try {
        await peerPage.locator('#btn-call').click();
        await peerPage.waitForFunction(() => document.getElementById('app').dataset.active === 'true' && !document.getElementById('btn-text-send').disabled);
        await peerPage.evaluate(() => {
          emitUserTranscript([['SG_u1', '查一下报告', true]]);
          emitWorkerData('personal.v1.output', {type:'bridge',turn:3,text:'我来查一下'});
        });
        await peerPage.waitForFunction(() => Voice.debugState().turnTiming?.bridgeAudioAt > 0);
        const bridgeTiming = await peerPage.evaluate(() => Voice.debugState().turnTiming);
        assert.equal(bridgeTiming.turn,3);
        assert.equal(bridgeTiming.formalAudioAt,0);
        if (workerFirst) {
          await peerPage.evaluate(() => {
            emitWorkerData('personal.v1.output',{type:'turn_cancelled',turn:3});
            emitWorkerData('state',{k:'speaking',speaking:true});
          });
          assert.equal(await peerPage.locator('#reply-text').textContent(),'');
          assert.equal(await peerPage.locator('audio').evaluate(audio=>audio.muted),true);
        }
        await peerPage.evaluate(() => {
          emitUserTranscript([['SG_u2','现在几点',false]]);
          emitWorkerData('personal.v1.output',{type:'turn_cancelled',turn:3});
          emitAgentTranscript([['SG_a3_0','迟到旧答',true]]);
          emitWorkerData('personal.v1.output',{type:'voice_result',id:'3',metadata:{tool:'search',sources:[{title:'旧来源',url:'https://example.org/old'}]}});
        });
        assert.equal(await peerPage.locator('#reply-text').textContent(),'');
        assert.equal(await peerPage.locator('#reply-sources').isHidden(),true);
        assert.equal(await peerPage.locator('audio').evaluate(audio=>audio.muted),true);
        await peerPage.evaluate(() => {
          emitUserTranscript([['SG_u2','现在几点',true]]);
          emitAgentTranscript([['SG_a4_0','现在是两点。',true]]);
          emitWorkerData('personal.v1.output',{type:'bridge',turn:3,text:'过期桥句'});
          emitWorkerData('personal.v1.output',{type:'bridge',turn:4,text:'晚于正式字幕的桥句'});
        });
        await peerPage.waitForFunction(()=>Voice.debugState().turnTiming?.formalAudioAt>0);
        const debug=await peerPage.evaluate(()=>Voice.debugState());
        assert.equal(debug.turnTiming.turn,4);
        assert.equal(debug.turnTiming.bridgeAudioAt,0);
        assert.ok(debug.timingHistory.some(t=>t.turn===3 && t.bridgeAudioAt>0 && t.formalAudioAt===0));
        assert.equal(await peerPage.locator('#reply-text').textContent(),'现在是两点。');
        assert.deepEqual(bridge.errors,[]);
      } finally {
        await peerPage.close();
      }
    }

    // --- Scenario 14: Tap-to-interrupt drops TV/cough while speaking; explicit tap stops immediately ---
    await page.evaluate(() => { window.__test.micChanges.length = 0; });
    await page.locator('#btn-barge-mode').click();
    assert.equal(await page.locator('#btn-barge-mode').getAttribute('aria-pressed'), 'true', 'Scenario 14: tap mode active');
    await page.evaluate(() => {
      emitWorkerData('state', { k: 'speaking', speaking: true, turn: 5 });
      emitAgentTranscript([['SG_a5_0', '这是一段正在播报的长回答。', false]]);
    });
    await page.waitForFunction(() => window.__test.micChanges.includes(false), null, { timeout: 3000 });
    // Simulate TV saying "停" and cough while XiaoKe is speaking in tap mode
    await page.evaluate(() => {
      emitUserTranscript([['SG_tv_1', '停', true], ['SG_cough_1', '咳咳', true]]);
    });
    const tapState = await page.evaluate(() => ({
      suppressed: Voice.debugState().suppressedBargeCount,
      mine: document.getElementById('mine-text').textContent,
      reply: document.getElementById('reply-text').textContent
    }));
    assert.equal(tapState.suppressed, 2, 'Scenario 14: TV & cough suppressed in tap mode');
    assert.notEqual(tapState.mine, '停', 'Scenario 14: TV speech must not create user turn');
    assert.ok(tapState.reply.includes('长回答'), 'Scenario 14: playback continues uninterrupted');
    // Explicit tap on interrupt button stops immediately and re-enables mic
    await page.locator('#btn-interrupt').click();
    await page.waitForFunction(() => Voice.debugState().lastInterruptAudit?.reason === 'tap_interrupt');
    assert.ok(await page.evaluate(() => window.__test.micChanges.at(-1) === true), 'Scenario 14: mic restored after tap interrupt');
    // Switch back to natural mode
    await page.locator('#btn-barge-mode').click();
    assert.equal(await page.locator('#btn-barge-mode').getAttribute('aria-pressed'), 'false');

    // --- Scenario 15: Same-room voice -> turn mic OFF -> text "上海呢" -> turn mic back ON ---
    await page.evaluate(() => { window.__test.micChanges.length = 0; window.__test.sent.length = 0; });
    await page.locator('#btn-mic').click();
    assert.equal(await page.locator('#btn-mic').getAttribute('aria-pressed'), 'true', 'Scenario 15: mic muted independently');
    assert.deepEqual(await page.evaluate(() => window.__test.micChanges), [false], 'Scenario 15: mic uplink stopped');
    await page.locator('#text-input').fill('上海呢');
    await page.locator('#btn-text-send').click();
    const sentText = await page.evaluate(() => window.__test.sent.find(x => x.topic === 'personal.v1.input' && x.frame.type === 'text'));
    assert.ok(sentText && sentText.frame.text === '上海呢' && sentText.frame.reply_audio === false, 'Scenario 15: text sent in same room');
    await page.evaluate(id => {
      emitWorkerData('personal.v1.output', {
        type: 'text_result', id, text: '上海明天多云，18度。',
        metadata: { tool: 'weather', sources: [{ title: '上海气象', url: 'https://weather.example.org/sh', date: '2026-12-10' }] }
      });
    }, sentText.frame.id);
    assert.equal(await page.locator('#reply-text').textContent(), '上海明天多云，18度。');
    assert.ok(await page.locator('#reply-sources').isVisible(), 'Scenario 15/06: text_result source card visible');
    // Re-enable mic in the SAME room
    await page.locator('#btn-mic').click();
    assert.equal(await page.locator('#btn-mic').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.evaluate(() => window.__test.micChanges.at(-1)), true, 'Scenario 15: mic resumed in same room');

    // --- Scenario 16: Headset disconnect pause -> no sentence 3 leak -> explicit resume skips sentence 1 ---
    await page.evaluate(() => {
      window.__test.sent.length = 0;
      emitAgentTranscript([
        ['SG_a6_0', '第一句已经播完。', true],
        ['SG_a6_1', '第二句正在播到一半。', false]
      ]);
      emitWorkerData('personal.v1.output',{type:'playback_sentence_end',turn:6,idx:0});
      // A truncated sentence can carry final=true; it is still the one that must replay.
      emitAgentTranscript([['SG_a6_1', '第二句正在播到一半。', true]]);
      Voice.onNativeAudioEvent({ type:'route', route:'wired', headsetConnected:true });
      Voice.onNativeAudioEvent({ type:'route', route:'speaker', headsetConnected:false });
      const playback=document.querySelector('audio');
      window.__test.quietBeforeNoisy = playback.paused && playback.muted && playback.volume===0;
      Voice.onNativeAudioEvent({ type: 'interrupted', reason: 'headset_disconnected' });
    });
    assert.equal(await page.evaluate(()=>window.__test.quietBeforeNoisy),true,'route loss pauses audio before the noisy broadcast arrives');
    assert.equal(await page.evaluate(()=>window.__test.sent.filter(x=>x.frame.type==='playback_pause').length),1,'duplicate unplug events pause once');
    await page.locator('#pause-banner').waitFor({ state: 'visible' });
    const pausedAudio = await page.evaluate(() => {
      const a = document.querySelector('audio');
      return { muted: a.muted, vol: a.volume, paused: a.paused };
    });
    assert.deepEqual(pausedAudio, { muted: true, vol: 0, paused: true }, 'Scenario 16/34: headset unplug immediately mutes & pauses, zero speaker blast');
    // Sentence 3 arrives while paused -> must NOT leak!
    await page.evaluate(() => emitAgentTranscript([['SG_a6_2', '第三句绝不能漏播。', false]]));
    assert.ok(!(await page.locator('#reply-text').textContent()).includes('第三句'), 'Scenario 16: sentence 3 suppressed while paused');
    // User explicitly taps Resume
    await page.locator('#btn-resume-call').click();
    assert.ok(await page.locator('#pause-banner').isVisible(), 'resume waits for the Worker');
    const resumeMsg = await page.evaluate(() => window.__test.sent.find(x => x.frame.type === 'playback_resume'));
    const pauseMsg = await page.evaluate(() => window.__test.sent.find(x => x.frame.type === 'playback_pause'));
    assert.equal(resumeMsg.frame.pause_id, pauseMsg.frame.id);
    assert.equal(resumeMsg.frame.last_confirmed_idx, 0, 'only the playout boundary confirmed sentence 1');
    assert.equal(resumeMsg.frame.resume_from_idx, 1);
    await page.evaluate(frame => {
      const ack = {type:'playback_status',state:'resumed',turn:6,id:frame.id,pause_id:frame.pause_id,resume_from_idx:1};
      window.emitWorkerData('personal.v1.output',{...ack,pause_id:'0'.repeat(32)});
      window.emitWorkerData('personal.v1.output',{...ack,turn:5});
      window.emitWorkerData('personal.v1.output',{...ack,id:'0'.repeat(32)});
      window.__test.replayStillMuted = document.querySelector('audio').muted && document.querySelector('audio').paused;
      window.emitWorkerData('personal.v1.output',ack);
    },resumeMsg.frame);
    assert.equal(await page.evaluate(()=>window.__test.replayStillMuted),true,'late and uncorrelated acknowledgements never open output');
    await page.waitForFunction(()=>document.getElementById('pause-banner').hidden);
    // Duplicate sentence 1 must be ignored; sentence 2 continues
    await page.evaluate(() => {
      emitAgentTranscript([['SG_a6_0', '重复的第一句不该再出现。', false]]);
      emitAgentTranscript([['SG_a6_1', '第二句从头接续播完。', true]]);
    });
    const afterResume = await page.locator('#reply-text').textContent();
    assert.ok(!afterResume.includes('重复的第一句'), 'Scenario 16: confirmed sentence 1 never repeats');
    assert.ok(afterResume.includes('第二句从头接续播完'), 'Scenario 16: sentence 2 resumes cleanly');

    // A legacy Worker which ignores the command must not leak delayed old audio.
    await page.evaluate(() => {
      emitWorkerData('state',{k:'speaking',speaking:true,turn:6});
      Voice.onNativeAudioEvent({type:'interrupted',reason:'incoming_call'});
    });
    await page.locator('#btn-resume-call').click();
    await page.waitForFunction(()=>document.getElementById('pause-hint').textContent.includes('无法接续'));
    assert.equal(await page.evaluate(()=>document.querySelector('audio').muted),true);
    await page.locator('#btn-resume-call').click();
    await page.waitForFunction(()=>document.getElementById('pause-banner').hidden);
    await page.evaluate(()=>emitWorkerData('state',{k:'speaking',speaking:true,turn:6}));
    await page.evaluate(()=>emitWorkerData('state',{k:'speaking',speaking:true}));
    assert.equal(await page.evaluate(()=>document.querySelector('audio').muted),true,'stale numbered or unnumbered voice after fallback stays silent');
    await page.evaluate(()=>emitAgentTranscript([['SG_a7_0','新一轮回答。',false]]));
    assert.equal(await page.evaluate(()=>document.querySelector('audio').muted),false,'a fresh turn can speak after fallback');

    // Scenario 16: Reconnect resends in-flight request with the EXACT SAME client_request_id
    await page.evaluate(() => { window.__test.sent.length = 0; });
    await page.locator('#text-input').fill('记住明天开会');
    await page.locator('#btn-text-send').click();
    const firstSend = await page.evaluate(() => window.__test.sent.find(x => x.frame.type === 'text'));
    await page.evaluate(() => {
      window.__room.emit(LivekitClient.RoomEvent.Reconnecting);
      window.__room.emit(LivekitClient.RoomEvent.Reconnected);
    });
    const textSends = await page.evaluate(() => window.__test.sent.filter(x => x.frame.type === 'text'));
    assert.equal(textSends.length, 2, 'Scenario 16: in-flight request resent after reconnect');
    assert.equal(textSends[0].frame.client_request_id, textSends[1].frame.client_request_id, 'Scenario 16: exact same client_request_id preserved for idempotency');
    await page.evaluate(id => {
      emitWorkerData('personal.v1.output', { type: 'text_result', id, text: '已记下。' });
      emitWorkerData('personal.v1.output', { type: 'text_result', id, text: '重复到达应忽略。' });
    }, firstSend.frame.id);
    assert.equal(await page.locator('#reply-text').textContent(), '已记下。', 'Scenario 16: duplicate completion ignored');

    // --- Scenario 26: Single-image preview -> cancel -> bind ONLY to 1 turn -> next turn clean ---
    await page.evaluate(() => { window.__test.sent.length = 0; });
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    await page.locator('#image-file-input').setInputFiles({ name: 'switch-left.png', mimeType: 'image/png', buffer: tinyPng });
    await page.locator('#image-preview').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.__test.sent.filter(x => x.frame.attachment).length), 0, 'Scenario 26: selecting image only previews, zero upload');
    // Cancel selection -> zero attachments sent
    await page.locator('#btn-image-clear').click();
    assert.ok(await page.locator('#image-preview').isHidden());
    // Re-select and send Turn 1
    await page.locator('#image-file-input').setInputFiles({ name: 'switch-right.png', mimeType: 'image/png', buffer: tinyPng });
    await page.locator('#image-preview').waitFor({ state: 'visible' });
    await page.locator('#text-input').fill('开关在哪边？');
    await page.locator('#btn-text-send').click();
    assert.ok(await page.locator('#image-preview').isHidden(), 'Scenario 26: preview cleared immediately after dispatch');
    const imgTurn1 = await page.evaluate(() => window.__test.sent.filter(x => x.frame.type === 'text').at(-1));
    assert.ok(imgTurn1.frame.attachment && imgTurn1.frame.attachment.kind === 'image', 'Scenario 26: turn 1 carries single image');
    assert.deepEqual(imgTurn1.frame.image_approval, {request_id:imgTurn1.frame.id, image_id:imgTurn1.frame.attachment.id});
    await page.evaluate(() => {
      window.__room.emit(LivekitClient.RoomEvent.Reconnecting);
      window.__room.emit(LivekitClient.RoomEvent.Reconnected);
    });
    assert.equal(await page.evaluate(id => window.__test.sent.filter(x=>x.frame.id===id && x.frame.type==='text').length,imgTurn1.frame.id),1,'reconnecting must not re-upload an approved image');

    await page.evaluate(id => emitWorkerData('personal.v1.output', { type: 'text_result', id, text: '开关在右侧。' }), imgTurn1.frame.id);
    // Turn 2 without image -> ZERO attachment
    await page.locator('#text-input').fill('那现在是什么状态？');
    await page.locator('#btn-text-send').click();
    const imgTurn2 = await page.evaluate(() => window.__test.sent.filter(x => x.frame.type === 'text').at(-1));
    assert.equal(imgTurn2.frame.attachment, undefined, 'Scenario 26: next turn sees zero previous image');
    assert.equal(imgTurn2.frame.image_approval, undefined);
    await page.evaluate(id => emitWorkerData('personal.v1.output', { type: 'text_result', id, text: '当前没有附带新画面。' }), imgTurn2.frame.id);

    // A realistic image exceeds a single reliable LiveKit packet.
    const png64=await page.evaluate(()=>{
      const c=document.createElement('canvas');c.width=220;c.height=130;
      const ctx=c.getContext('2d'),px=ctx.createImageData(c.width,c.height);
      let noise=1;
      for(let i=0;i<px.data.length;i+=4){
        noise=(Math.imul(1664525,noise)+1013904223)>>>0;
        px.data.set([noise>>>24,(noise>>>16)&255,(noise>>>8)&255,255],i);
      }
      ctx.putImageData(px,0,0);return c.toDataURL('image/png').split(',')[1];
    });
    await page.locator('#image-file-input').setInputFiles({name:'large.png',mimeType:'image/png',buffer:Buffer.from(png64,'base64')});
    await page.locator('#image-preview').waitFor({state:'visible'});
    await page.locator('#text-input').fill('读这张截图');await page.locator('#btn-text-send').click();
    await page.waitForFunction(()=>window.__test.sent.some(x=>x.frame.attachment_ref));
    const packets=await page.evaluate(()=>{
      const ref=window.__test.sent.filter(x=>x.frame.attachment_ref).at(-1).frame;
      return {ref,chunks:window.__test.sent.map(x=>x.frame).filter(f=>f.type==='image_chunk' && f.id===ref.id)};
    });
    assert.ok(packets.chunks.length>2);
    assert.equal(packets.ref.attachment_ref.total_chunks,packets.chunks.length);
    assert.deepEqual(packets.ref.image_approval,{request_id:packets.ref.id, image_id:packets.ref.attachment_ref.id});
    assert.ok(packets.chunks.every((f,i)=>f.index===i && f.attachment_id===packets.ref.attachment_ref.id && Buffer.byteLength(JSON.stringify(f))<14000));
    assert.equal(packets.chunks.map(f=>f.chunk).join(''),png64);
    await page.evaluate(id=>emitWorkerData('personal.v1.output',{type:'text_result',id,text:'已收到本轮图'}),packets.ref.id);

    // Cancel after the first large-image chunk goes out but before its text frame authorizes a read.
    await page.evaluate(() => {
      const local = __room.localParticipant, publish = local.publishData.bind(local);
      local.publishData = async (bytes, opts) => {
        const frame = JSON.parse(new TextDecoder().decode(bytes));
        await publish(bytes, opts);
        if (frame.type === 'image_chunk' && frame.index === 0) {
          window.chunkRequest = frame.id;
          await new Promise(resolve => { window.releaseChunk = resolve; });
        }
      };
    });
    await page.locator('#image-file-input').setInputFiles({name:'cancel.png',mimeType:'image/png',buffer:Buffer.from(png64,'base64')});
    await page.locator('#btn-text-send').filter({hasText:'发送图片'}).click();
    await page.waitForFunction(()=>!!window.releaseChunk);
    await page.locator('#btn-text-cancel').click();
    await page.evaluate(()=>window.releaseChunk());
    const stopped = await page.evaluate(()=>window.__test.sent.map(x=>x.frame).filter(f=>f.id===window.chunkRequest));
    assert.deepEqual(stopped.map(f=>f.type),['image_chunk','cancel']);
    assert.ok(stopped.every(f=>!f.image_approval));

    // --- Scenario 34: Night Whisper (>= 6 dB attenuation), per-route cap, confirmation chime vs failure ---
    const stdVol = await page.evaluate(() => document.querySelector('audio').volume);
    assert.equal(stdVol, 1, 'Scenario 34: standard volume is 1.0');
    await page.locator('#btn-night-mode').click();
    const nightVol = await page.evaluate(() => document.querySelector('audio').volume);
    const dbDrop = -20 * Math.log10(nightVol / stdVol);
    assert.ok(dbDrop >= 6.0, `Scenario 34: night mode attenuates >= 6 dB (got ${dbDrop.toFixed(2)} dB)`);
    const expectedConfig=await page.evaluate(()=>window.__test.sent.filter(x=>x.frame.type==='session_config').at(-1).frame);
    assert.equal(expectedConfig.night_whisper,true);
    await page.evaluate(()=>emitWorkerData('personal.v1.output',{type:'session_mode',id:'stale-config',night_whisper:false}));
    assert.equal(await page.locator('#app').getAttribute('data-night'),'true','late acknowledgement must not revert the selected mode');
    await page.evaluate(id=>emitWorkerData('personal.v1.output',{type:'session_mode',id,night_whisper:true}),expectedConfig.id);
    assert.equal(await page.locator('#app').getAttribute('data-night'),'true');
    await page.evaluate(()=>emitWorkerData('personal.v1.output',{type:'session_mode',night_whisper:false}));
    assert.equal(await page.locator('#app').getAttribute('data-night'),'false','voice restore updates handset');
    await page.evaluate(()=>emitWorkerData('personal.v1.output',{type:'session_mode',night_whisper:true}));
    assert.equal(await page.locator('#app').getAttribute('data-night'),'true','spoken command updates handset');
    // Per-route headset cap
    await page.evaluate(() => {
      Voice.setVolumeCap('headset', 0.6);
      Voice.onNativeAudioEvent({ type: 'route', route: 'bluetooth', headsetConnected: true });
    });
    const cappedNightVol = await page.evaluate(() => document.querySelector('audio').volume);
    assert.ok(Math.abs(cappedNightVol - 0.6 * 0.38) < 0.01, `Scenario 34: headset cap applied (${cappedNightVol})`);
    // Action receipts: success plays confirm chime ONCE; failure & needs_choice play ZERO chimes!
    await page.evaluate(() => { window.__test.confirmChimes = 0; });
    const savedNote='note-c13e109d-9845-4237-99f0-000000000001';
    await page.evaluate(id => {
      const frame={type:'voice_result',id:'340',metadata:{saved_note:id}};
      emitWorkerData('personal.v1.output',frame);
      emitWorkerData('personal.v1.output',frame);
    },savedNote);
    await page.waitForFunction(() => window.__test.confirmChimes === 1, null, { timeout: 2500 });
    assert.equal(await page.locator('#action-feedback').textContent(), '笔记已保存');
    await page.evaluate(() => emitWorkerData('personal.v1.output', { type: 'action_receipt', id: 'a2', ok: false, message: '保存失败：只读权限' }));
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => window.__test.confirmChimes), 1, 'Scenario 34: failure must NOT play success chime');
    assert.ok((await page.locator('#action-feedback').textContent()).includes('只读权限'));
    await page.evaluate(() => emitWorkerData('personal.v1.output', { type: 'action_receipt', id: 'a3', ok: true, needs_choice: true, message: '请选择目标清单' }));
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => window.__test.confirmChimes), 1, 'Scenario 34: needs_choice must NOT play success chime');
    await page.evaluate(()=>{
      const saved={type:'action_receipt',id:'a3',ok:true,message:'已确认选择并保存'};
      emitWorkerData('personal.v1.output',saved);
      emitWorkerData('personal.v1.output',saved);
      emitWorkerData('personal.v1.output',{type:'action_receipt',id:'a3',ok:false,message:'过期的失败'});
    });
    await page.waitForFunction(()=>window.__test.confirmChimes===2);
    assert.equal(await page.locator('#action-feedback').textContent(),'已确认选择并保存');
    console.log('PASS night confirmations: duplicate note receipt plays once, failures and pending choices stay quiet, completed choice plays once');
    // Turning off night mode restores standard level for current route cap
    await page.locator('#btn-night-mode').click();
    assert.ok(Math.abs((await page.evaluate(() => document.querySelector('audio').volume)) - 0.6) < 0.01, 'Scenario 34: restoring standard level respects headset cap');

    // --- Scenario 24: personal.calendar.v1 RPC conflict & update ---
    const calConflict = await page.evaluate(async () => {
      const handler = window.__room.rpcMethods.get('personal.calendar.v1');
      return JSON.parse(await handler({
        callerIdentity: 'agent-xiaoke',
        payload: JSON.stringify({ op: 'create', title: '冲突预约', startMs: 1797318000000, endMs: 1797319800000, timeZone: 'Asia/Shanghai' })
      }));
    });
    assert.equal(calConflict.ok, false);
    assert.equal(calConflict.code, 'conflict');
    assert.ok(calConflict.suggestions.length >= 1, 'Scenario 24: conflict returns alternative slot');

    const voiceCalendar=await page.evaluate(async()=>{
      const rpc=window.__room.rpcMethods.get('personal.calendar.voice.v1');
      return JSON.parse(await rpc({callerIdentity:window.__peer.identity,payload:JSON.stringify({text:'确认预约',id:'no-draft',turn:911})}));
    });
    assert.equal(voiceCalendar.handled,true);
    assert.match(voiceCalendar.text,/没有待确认/);
    const obsolete=await page.evaluate(async()=>{
      try{
        const rpc=window.__room.rpcMethods.get('personal.calendar.voice.v1');
        await rpc({callerIdentity:window.__peer.identity,payload:JSON.stringify({text:'确认预约',id:'late',turn:910})});
        return false;
      }catch(err){return String(err).includes('已经结束');}
    });
    assert.equal(obsolete,true);


    const reminderRpc = await page.evaluate(async()=>{
      const test=window.__test;
      const rpc=window.__room.rpcMethods.get('personal.reminder.voice.v1');
      const call=async(text,n)=>JSON.parse(await rpc({callerIdentity:window.__peer.identity,payload:JSON.stringify({text,turn:n,id:String(n).padStart(32,'0')})}));
      const start=test.reminders.length;
      test.exactAlarm=false;
      const first=await call('两分钟后提醒我喝水',913);
      await call('两分钟后提醒我喝水',913);
      const created=test.reminders.at(-1);
      test.exactAlarm=true;
      const delayed=await call('延后提醒喝水',914);
      const cancelled=await call('取消提醒喝水',915);
      return {first,delta:test.reminders.length-start,created,delayed,cancelled};
    });
    assert.match(reminderRpc.first.text,/已排入本机。精确闹钟未开启，系统可能延迟提醒/);
    assert.doesNotMatch(reminderRpc.delayed.text,/系统可能延迟/);
    assert.equal(reminderRpc.delta,1);
    assert.match(reminderRpc.delayed.text,/已延后五分钟/);
    assert.match(reminderRpc.cancelled.text,/已取消/);

    const deniedPoint=await page.evaluate(()=>window.Voice.findNearby('咖啡店'));
    assert.match(deniedPoint,/未取得大致位置/);
    assert.equal(await page.evaluate(()=>window.__test.sent.filter(x=>x.frame.map_point).length),0);
    const sentPoint=await page.evaluate(async()=>{
      window.__test.mapPoint={lat:39.894,lon:116.315};
      const message=await window.Voice.findNearby('咖啡店');
      const frame=window.__test.sent.find(x=>x.frame.map_point)?.frame;
      if(frame) emitWorkerData('personal.v1.output',{type:'text_result',id:frame.id,text:'地图标注未确认',metadata:{tool:'search',sources:[]}});
      return {message,frame};
    });
    assert.match(sentPoint.message,/已提交/);
    assert.equal(sentPoint.frame.store,false);
    assert.deepEqual(sentPoint.frame.map_point,{lat:39.894,lon:116.315,category:'咖啡店'});
    assert.ok(!sentPoint.frame.text.includes('39.894'));
    // --- Scenario 16: Lock-screen toggle propagates to native ---
    await page.locator('#btn-lock-call').click();
    assert.equal(await page.evaluate(() => window.__test.lockCallStates.at(-1)), true, 'Scenario 16: lock-screen call flag synced to native');

    // --- Scenario 15: 200% Large Text accessibility check ---
    await page.evaluate(() => Voice.setLargeText(true));
    for (const id of ['text-input', 'btn-text-send', 'btn-mic', 'btn-mute', 'btn-call']) {
      const box = await page.locator('#' + id).boundingBox();
      assert.ok(box && box.height >= 44 && box.y + box.height <= 861, `Scenario 15: #${id} remains operable in large-text mode`);
    }

    await page.locator('#btn-call').click(); // hangup
    assert.equal(await page.locator('#app').getAttribute('data-active'), 'false');
    assert.equal(await page.locator('#app').getAttribute('data-night'), 'false', 'Scenario 34: night mode resets at call end');
    assert.deepEqual(errors, [], 'no page errors in main test');
    await page.close();

    // =========================================================================
    // TEST 2: Zero-mic text-only start (mic denied) + vision_enabled=false + offline tools drawer
    // =========================================================================
    const t2 = await setupPage(browser, { micGranted: false, visionEnabled: false, notifGranted: false, online: false });
    // Offline badge & tools drawer (Scenario 23/33)
    assert.ok(await t2.page.locator('#net-badge').isVisible(), 'Scenario 33: offline badge visible');
    await t2.page.locator('#btn-tools').click();
    await t2.page.locator('#tools-panel').waitFor({ state: 'visible' });
    assert.ok((await t2.page.locator('#local-clock').textContent()).length > 8, 'Scenario 33: offline local clock readable');
    // Reminder scheduling when notification permission denied must immediately report denied
    await t2.page.locator('#reminder-title').fill('两分钟喝水');
    await t2.page.locator('#btn-reminder-add').click();
    assert.ok((await t2.page.locator('#reminder-perm-status').textContent()).includes('未开启系统通知权限'), 'Scenario 23: denied notification permission reported immediately');
    await t2.page.evaluate(() => {window.__test.notifGranted=true;});
    await t2.page.locator('#btn-reminder-add').click();
    const badge = t2.page.locator('#reminder-list .tools-badge');
    assert.equal(await badge.textContent(),'已排到本机');
    // The receiver changes local storage while this same open panel is behind the lock screen.
    await t2.page.evaluate(() => {
      Object.defineProperty(document,'hidden',{configurable:true,get:()=>window.__test.background===true});
      window.__test.background=true;
      document.dispatchEvent(new Event('visibilitychange'));
      window.__test.exactAlarm=false;
      window.__test.reminders[0].status='delivered';
      window.__test.reminders[0].triggerAtMs=Date.now()-90000;
    });
    const wakeState = await t2.page.evaluate(() => {
      window.__test.background=false;
      document.dispatchEvent(new Event('visibilitychange'));
      return [document.querySelector('#reminder-list .tools-badge')?.textContent,document.querySelector('#reminder-perm-status').textContent];
    });
    assert.equal(wakeState[0],'已投递','resuming the still-open panel reads the offline native delivery');
    assert.match(wakeState[1],/精确闹钟未开启，系统可能延迟提醒/);
    await t2.page.evaluate(() => {
      window.__test.exactAlarm=true;
      window.__test.reminders[0].status='scheduled_local';
    });
    await badge.filter({hasText:'已排到本机'}).waitFor({timeout:5000});
    assert.doesNotMatch(await t2.page.locator('#reminder-perm-status').textContent(),/系统可能延迟/);
    await t2.page.evaluate(() => {window.__test.reminders[0].status='delivered';});
    await badge.filter({hasText:'已投递'}).waitFor({timeout:5000});
    await t2.page.evaluate(() => {delete document.hidden;});
    await t2.page.locator('#tools-close').click();

    // Open both cloud entry points while truly offline. Neither should acquire
    // the microphone, request a ticket or begin an RTC room.
    await t2.page.locator('#btn-call').click();
    await t2.page.locator('#btn-text-start').click();
    assert.deepEqual(await t2.page.evaluate(() => [window.__test.micPermCalls,window.__test.tickets,window.Voice.debugState().active]),
      [0,0,false], 'offline controls must never start capture or ask for an online ticket');
    assert.match(await t2.page.locator('#status-text').textContent(), /离线.*(新闻|联网查询).*日程/);
    const changeNetwork = online => t2.page.evaluate(value => {
      window.__test.online=value;
      window.dispatchEvent(new Event(value ? 'online' : 'offline'));
    },online);
    await changeNetwork(true);
    assert.equal(await t2.page.locator('#net-badge').isVisible(), false);
    assert.equal(await t2.page.evaluate(() => window.__test.tickets),0,'restoring the network does not auto-start a call');

    // Zero-mic text entry (Scenario 15)
    await t2.page.locator('#btn-text-start').click();
    await t2.page.waitForFunction(() => document.getElementById('app').dataset.active === 'true' && !document.getElementById('btn-text-send').disabled);
    assert.equal(await t2.page.evaluate(() => window.__test.micPermCalls), 0, 'Scenario 15: text-only start never requests mic permission');
    assert.deepEqual(await t2.page.evaluate(() => window.__test.micChanges), [], 'Scenario 15: text-only start never enables mic');

    // Scenario 26 negative: vision_enabled === false -> ZERO attachments sent, text entry still works
    await t2.page.locator('#image-file-input').setInputFiles({ name: 'test.png', mimeType: 'image/png', buffer: tinyPng });
    await t2.page.locator('#image-preview').waitFor({ state: 'visible' });
    assert.ok((await t2.page.locator('#image-preview-note').textContent()).includes('未配置视觉能力'));
    await t2.page.locator('#text-input').fill('只用文字问天气');
    await t2.page.locator('#btn-text-send').click();
    const noVisionSend = await t2.page.evaluate(() => window.__test.sent.filter(x => x.frame.type === 'text').at(-1));
    assert.equal(noVisionSend.frame.attachment, undefined, 'Scenario 26: zero attachments sent when vision disabled');
    assert.equal(noVisionSend.frame.text, '只用文字问天气', 'Scenario 26: text question still sent');
    assert.equal(noVisionSend.frame.image_approval, undefined);
    await changeNetwork(false);
    assert.equal(await t2.page.evaluate(() => window.Voice.debugState().active),false,'full network loss ends the old room');
    await t2.page.evaluate(() => window.emitAgentTranscript([['SG_a99_0','过期回答',true]]));
    assert.doesNotMatch(await t2.page.locator('#app').innerText(),/过期回答/);
    await changeNetwork(true);
    assert.equal(await t2.page.evaluate(() => window.__test.tickets),1);
    await t2.page.locator('#btn-text-start').click();
    await t2.page.waitForFunction(() => !document.getElementById('btn-text-send').disabled);
    await t2.page.locator('#text-input').fill('重新查新闻');
    await t2.page.locator('#btn-text-send').click();
    assert.deepEqual(await t2.page.evaluate(() => window.__test.sent.filter(x => x.frame.type==='text').map(x=>x.frame.text)),
      ['只用文字问天气','重新查新闻'], 'restoration sends only the new query and never replays old actions');
    await t2.page.evaluate(id => emitWorkerData('personal.v1.output',{type:'text_result',id,text:'已保存',metadata:{saved_note:'note-c13e109d-9845-4237-99f0-000000000002'}}),await t2.page.evaluate(()=>window.__test.sent.filter(x=>x.frame.type==='text').at(-1).frame.id));
    assert.equal(await t2.page.locator('#action-feedback').textContent(),'笔记已保存');
    assert.equal(await t2.page.evaluate(()=>window.__test.confirmChimes),0,'text-only committed receipt remains silent');
    assert.deepEqual(t2.errors, [], 'no page errors in text-only / offline test');
    console.log('PASS offline WebView: local clock, zero microphone and ticket requests, late old transcript ignored after disconnect, explicit new session sends only the new text');
    await t2.page.close();

    const pdfTest=await setupPage(browser);
    const pdf=pdfTest.page;
    await pdf.locator('#btn-call').click();
    await pdf.waitForFunction(()=>window.Voice.documentReady());
    await pdf.locator('#btn-tools').click();
    await pdf.evaluate(()=>{
      window.__pdfPicks=[];
      window.NightPdf={choose(id){window.__pdfPicks.push(id);},
        clear(){},showPage(version,page){window.__pdfPage=[version,page];}};
    });
    await pdf.locator('#pdf-select').click();
    await pdf.evaluate(()=>NightDocuments.finish());
    await pdf.locator('#pdf-select').click();
    await pdf.evaluate(()=>{
      const [old,current]=window.__pdfPicks;
      if(!current || old===current)throw Error('the new picker needs a distinct request');
      const stale={name:'旧说明.pdf',version:'a'.repeat(64),pages:['旧文档']};
      NightDocuments.nativeEvent('cancelled',null,old);
      NightDocuments.nativeEvent('preview',stale,old);
    });
    assert.equal(await pdf.locator('#pdf-confirm').isVisible(),false);
    assert.equal(await pdf.locator('#pdf-select').isDisabled(),true);
    await pdf.evaluate(()=>{
      const current=window.__pdfPicks[1];
      NightDocuments.nativeEvent('preview',{name:'说明书.pdf',version:'b'.repeat(64),pages:['','','','','说明书标记：8 秒。'.repeat(650)]},current);
      NightDocuments.nativeEvent('error','旧文件读取失败',window.__pdfPicks[0]);
    });
    assert.doesNotMatch(await pdf.locator('#pdf-status').textContent(),/旧/);
    await pdf.locator('#pdf-confirm').waitFor({state:'visible'});
    assert.equal(await pdf.evaluate(()=>window.__test.sent.filter(x=>x.frame.type==='document_chunk').length),0);
    await pdf.locator('#pdf-confirm').click();
    await pdf.waitForFunction(()=>window.__test.sent.some(x=>x.frame.type==='document_commit'));
    const {id,body}=await pdf.evaluate(()=>{
      const frames=window.__test.sent.map(x=>x.frame);
      const id=frames.find(f=>f.type==='document_commit').id;
      const chunks=frames.filter(f=>f.id===id && f.type==='document_chunk');
      if(chunks.length<2 || chunks.some((f,i)=>f.index!==i || f.total!==chunks.length || new TextEncoder().encode(JSON.stringify(f)).length>14000))throw Error('invalid document chunks');
      return {id,body:JSON.parse(chunks.map(f=>f.chunk).join(''))};
    });
    assert.equal(body.pages.length,5);
    await pdf.evaluate(id=>window.emitWorkerData('personal.v1.output',{type:'document_result',id,ok:true,document:{version:'b'.repeat(64),pages:5}}),id);
    await pdf.waitForFunction(()=>document.getElementById('pdf-status').textContent.includes('已接入'));
    await pdf.locator('#tools-close').click();
    await pdf.evaluate(()=>NightView.render({sources:{document:{version:'b'.repeat(64),page:5,quote:'8 秒'}}}));
    await pdf.locator('#sources-list button').click();
    assert.deepEqual(await pdf.evaluate(()=>window.__pdfPage),['b'.repeat(64),5]);
    await pdf.evaluate(()=>NightView.render({sources:{document:{version:'a'.repeat(64),page:2,quote:'3 秒'}}}));
    assert.equal(await pdf.locator('#sources-list button').count(),0);
    await pdf.locator('#btn-tools').click();
    await pdf.locator('#pdf-clear').click();
    await pdf.waitForFunction(()=>window.__test.sent.some(x=>x.frame.type==='document_clear'));
    await pdf.evaluate(()=>{
      const id=window.__test.sent.find(x=>x.frame.type==='document_clear').frame.id;
      window.emitWorkerData('personal.v1.output',{type:'document_result',id,ok:true,document:{cleared:true}});
    });
    await pdf.locator('#pdf-clear').waitFor({state:'hidden'});
    assert.deepEqual(pdfTest.errors,[]);
    await pdf.close();

    const resumedPdf=await setupPage(browser), reconnectPdf=resumedPdf.page;
    await reconnectPdf.locator('#btn-text-start').click();
    await reconnectPdf.waitForFunction(()=>Voice.documentReady());
    await reconnectPdf.evaluate(()=>{
      window.NightPdf={choose(id){
        NightDocuments.nativeEvent('preview',{name:'同名.pdf',version:'c'.repeat(64),pages:['复位键 8 秒']},id);
      },clear(){}};
    });
    await reconnectPdf.locator('#btn-tools').click();
    await reconnectPdf.locator('#pdf-select').click();
    await reconnectPdf.locator('#pdf-confirm').waitFor({state:'visible'});
    await reconnectPdf.evaluate(()=>__room.emit(LivekitClient.RoomEvent.Reconnecting));
    await reconnectPdf.locator('#pdf-confirm').click();
    assert.equal(await reconnectPdf.evaluate(()=>__test.sent.filter(x=>x.frame.type.startsWith('document_')).length),0,
      'confirming while disconnected must send zero document frames');
    await reconnectPdf.evaluate(()=>__room.emit(LivekitClient.RoomEvent.Reconnected));
    await reconnectPdf.waitForFunction(()=>Voice.documentReady());
    assert.equal(await reconnectPdf.locator('#pdf-confirm').isVisible(),true,'same physical room keeps the local preview');
    await reconnectPdf.evaluate(()=>{
      __room.emit(LivekitClient.RoomEvent.Reconnecting);
      __room.testRoomSid='RM_recreated';
      __room.emit(LivekitClient.RoomEvent.Reconnected);
    });
    await reconnectPdf.waitForFunction(()=>!Voice.debugState().active,undefined,{timeout:3500});
    assert.match(await reconnectPdf.locator('#pdf-status').textContent(),/结束.*重新选择/);
    assert.equal(await reconnectPdf.locator('#pdf-confirm').isVisible(),false);
    assert.equal(await reconnectPdf.evaluate(()=>__test.sent.filter(x=>x.frame.type.startsWith('document_')).length),0);
    await reconnectPdf.locator('#tools-close').click();
    await reconnectPdf.locator('#btn-text-start').click();
    await reconnectPdf.waitForFunction(()=>Voice.documentReady());
    await reconnectPdf.locator('#btn-tools').click();
    assert.equal(await reconnectPdf.locator('#pdf-confirm').isVisible(),false,'a newly opened call requires fresh selection');
    assert.equal(await reconnectPdf.evaluate(()=>__test.tickets),2);
    assert.deepEqual(resumedPdf.errors,[]);
    await reconnectPdf.close();

    const replaced=await setupPage(browser), oldCall=replaced.page;
    await oldCall.locator('#btn-text-start').click();
    await oldCall.waitForFunction(()=>Voice.documentReady());
    await oldCall.locator('#text-input').fill('只发送给当前通话');
    await oldCall.locator('#btn-text-send').click();
    await oldCall.waitForFunction(()=>__test.sent.some(x=>x.frame.type==='text'));
    await oldCall.evaluate(()=>{
      __room.emit(LivekitClient.RoomEvent.Reconnecting);
      __room.testRoomSid='RM_new_with_same_name';
      __room.emit(LivekitClient.RoomEvent.Reconnected);
    });
    await oldCall.waitForFunction(()=>!Voice.debugState().active,undefined,{timeout:3500});
    assert.equal(await oldCall.evaluate(()=>__test.sent.filter(x=>x.frame.type==='text').length),1,'old text must not replay into a recreated room');
    assert.deepEqual(replaced.errors,[]);
    await oldCall.close();
    console.log('PASS same room keeps document preview; recreated room clears file and does not replay pending text');

    const {page:textPdf}=await setupPage(browser);
    await textPdf.locator('#btn-text-start').click();
    await textPdf.waitForFunction(()=>Voice.documentReady());
    await textPdf.evaluate(()=>{window.__remoteGain.value=0;});
    await textPdf.waitForFunction(()=>document.getElementById('status-text').textContent.includes('同房打字'));
    assert.equal(await textPdf.evaluate(()=>Voice.prepareDocumentPicker('pdf')),true);
    assert.equal(await textPdf.locator('#pause-banner').isVisible(),false);
    assert.deepEqual(await textPdf.evaluate(()=>window.__test.micChanges),[]);
    await textPdf.evaluate(()=>{window.__remoteGain.value=.5;});
    await textPdf.waitForFunction(()=>document.getElementById('status-text').textContent.includes('小可在说'));
    assert.equal(await textPdf.evaluate(()=>Voice.prepareDocumentPicker('pdf')),true);
    assert.equal(await textPdf.locator('#pause-banner').isVisible(),true);
    await textPdf.close();
    const takeover=await setupPage(browser,{callActive:true}),mobile=takeover.page;
    const redial = await mobile.evaluate(async () => {
      const requests = [];
      PersonalHandoff.ended();
      const reply = await PersonalHandoff.ticket(async (...args) => {
        requests.push(args);
        return requests.length === 1 ? {error:'call_active',generation:3} : {url:'wss://fixture.invalid',token:'test'};
      }, () => true, () => {});
      return {requests, token:reply.token};
    });
    assert.deepEqual(redial, {requests:[[],[]], token:'test'},'redial waits for release without requesting a takeover');
    console.log('PASS fast redial retries ordinary tickets only; no takeover claim');
    await mobile.locator('#btn-text-start').click();
    await mobile.getByRole('dialog').waitFor();
    assert.equal(await mobile.evaluate(()=>window.__test.callStates.includes(true)),false);
    await mobile.getByRole('button',{name:'留在原设备'}).click();
    await mobile.waitForFunction(()=>!window.Voice.debugState().active);
    assert.equal(await mobile.evaluate(()=>window.__test.handoffClaims.length),0);
    await mobile.locator('#btn-text-start').click();
    await mobile.getByRole('button',{name:'接到此设备',exact:true}).click();
    await mobile.waitForFunction(()=>window.__test.callStates.includes(true));
    const claims=await mobile.evaluate(()=>window.__test.handoffClaims);
    assert.equal(claims.length,2);assert.deepEqual(claims[0],claims[1]);
    assert.equal(claims[0][0],'7');assert.match(claims[0][1],/^[a-f0-9]{32}$/);
    assert.equal(await mobile.evaluate(()=>window.__test.micPermCalls),0);
    assert.deepEqual(takeover.errors,[]);await mobile.close();
    console.log('PASS Android WebView assets: cancelled move sends zero claims, explicit move polls one claim, text standby never opens microphone');
    console.log('PASS browser fixture interaction checks for 06/13/14/15/16/23/24/26/27/33/34; native playback and notifications require S24');
  } finally {
    await browser.close();
  }
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
