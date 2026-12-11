'use strict';
(() => {
  const host = window.NightHost;
  const E = LivekitClient.RoomEvent;
  const signalUrl = 'wss://pa.hahaxiong.cc:8666';
  const relayIdentity = 'personal-text-relay';
  const NIGHT_GAIN = 0.38; // ~ -8.4 dB relative to standard 1.0 (target >= 6 dB quieter)
  const MAX_INLINE_IMAGE_B64 = 7000;
  const IMAGE_CHUNK_SIZE = 7000;
  const STORAGE_KEYS = {
    bargeMode: 'xiaoke.night.bargeMode.v1',
    lockCall: 'xiaoke.night.lockCall.v1',
    largeText: 'xiaoke.night.largeText.v1',
    dndQuiet: 'xiaoke.night.dndQuiet.v1',
    volCaps: 'xiaoke.night.volCaps.v1'
  };
  const pendingNative = new Map();
  const outputHandlers = new Map();
  const encode = new TextEncoder(), decode = new TextDecoder();
  let session = null;

  function readStorage(key, fallback) {
    try {
      const v = window.localStorage?.getItem(key);
      return v === null || v === undefined ? fallback : v;
    } catch { return fallback; }
  }
  function writeStorage(key, value) {
    try { window.localStorage?.setItem(key, String(value)); } catch { /* ignore */ }
  }
  function clampCap(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0.2, Math.min(1, n)) : 1;
  }
  function loadVolumeCaps() {
    try {
      const parsed = JSON.parse(readStorage(STORAGE_KEYS.volCaps, '{}'));
      return { speaker: clampCap(parsed?.speaker ?? 1), headset: clampCap(parsed?.headset ?? 1) };
    } catch { return { speaker: 1, headset: 1 }; }
  }

  const prefs = {
    bargeMode: readStorage(STORAGE_KEYS.bargeMode, 'natural') === 'tap' ? 'tap' : 'natural',
    lockScreenCall: readStorage(STORAGE_KEYS.lockCall, 'false') === 'true',
    largeText: readStorage(STORAGE_KEYS.largeText, 'false') === 'true',
    dndQuiet: readStorage(STORAGE_KEYS.dndQuiet, 'false') === 'true',
    volumeCaps: loadVolumeCaps()
  };
  let audioRoute = { route: 'speaker', headsetConnected: false };
  function refreshNativeRoute() {
    if (typeof host?.audioRoute !== 'function') return;
    try {
      const parsed = JSON.parse(host.audioRoute());
      if (parsed && typeof parsed.route === 'string') {
        audioRoute = { route: parsed.route, headsetConnected: Boolean(parsed.headsetConnected) };
      }
    } catch { /* ignore */ }
  }
  refreshNativeRoute();

  function isDeviceOnline() {
    if (typeof host?.networkStatus === 'function') {
      try {
        const parsed = JSON.parse(host.networkStatus());
        if (parsed && typeof parsed.online === 'boolean') return parsed.online;
      } catch { /* ignore */ }
    }
    return navigator.onLine !== false;
  }

  const offlineStatus = '当前离线，语音和联网查询暂不可用。点「日程」可查看本机时间与提醒。';
  const initiallyOffline = !isDeviceOnline();
  const model = {
    phase: 'idle', status: initiallyOffline ? offlineStatus : '准备就绪', mine: '', reply: '',
    muted: false, micMuted: false, active: false, paired: !!host?.paired(), level: 0,
    sources: null, bargeMode: prefs.bargeMode, nightMode: false, lockScreenCall: prefs.lockScreenCall,
    canInterrupt: false, textPending: false, textReady: false, visionEnabled: false,
    pendingImage: null, paused: null, actionFeedback: null, offline: initiallyOffline
  };
  if (prefs.largeText) document.getElementById('app')?.classList.add('large-text');
  if (typeof host?.setLockScreenCall === 'function') {
    try { host.setLockScreenCall(prefs.lockScreenCall); } catch { /* ignore */ }
  }
  const SYNC_PHASES = new Set(['idle', 'listening', 'speaking', 'thinking', 'searching', 'muted', 'connecting', 'error']);
  const SYNC_HEX = /^#[0-9A-F]{6}$/;
  const lastSync = { initialized: false, phase: '', muted: false, accent: '' };
  function normalizeAccent(raw) {
    if (typeof raw !== 'string') return '#4F7DF3';
    const s = raw.trim().toUpperCase();
    return SYNC_HEX.test(s) ? s : '#4F7DF3';
  }
  function currentAccent() {
    return normalizeAccent(window.NightView?.accent?.());
  }
  function syncPhase() {
    const p = String(model.phase || 'idle').trim().toLowerCase();
    if (p === 'idle' && !model.active && /(失败|错误|无效|异常|拒绝|超时|断开|权限|error|failed|denied|invalid)/i.test(String(model.status || ''))) {
      return 'error';
    }
    return SYNC_PHASES.has(p) ? p : 'idle';
  }
  function pushSyncState(localAccentPick, forcedAccent, forceSend) {
    if (typeof host?.syncState !== 'function') return;
    const phase = syncPhase();
    const muted = Boolean(model.muted);
    const accent = forcedAccent ? normalizeAccent(forcedAccent) : currentAccent();
    if (!forceSend && !localAccentPick && lastSync.initialized
      && lastSync.phase === phase && lastSync.muted === muted) {
      return;
    }
    lastSync.initialized = true;
    lastSync.phase = phase;
    lastSync.muted = muted;
    lastSync.accent = accent;
    host.syncState(phase, muted, accent, Boolean(localAccentPick));
  }
  const show = patch => {
    Object.assign(model, patch);
    if (model.muted || (model.active && model.phase !== 'listening')) window.NightTouchSound?.stop();
    window.NightView?.render({...model}); pushSyncState(false);
  };
  const mark = name => host?.event?.(name);
  function countOnce(s, bucket, id, kind) {
    const last = s[bucket];
    if (last === id) return;
    s[bucket] = id; mark(kind);
  }
  const level = v => { model.level = v; if (window.NightView?.level) window.NightView.level(v); else show({level:v}); };
  const valid = s => session === s;
  // Local lexical estimate for the sentence that is actually being heard.
  // This is not a provider label and never changes the received transcript.
  function cueKind(text) {
    const t = String(text || '').trim();
    if (!t) return 'hush';
    if (/[?？]\s*$/.test(t)) return 'question';
    if (/(吗|呢|是不是|对不对|好不好|多少|几点|什么时候|为什么|怎么|哪里|哪个)\s*[?？]?\s*$/.test(t)) return 'question';
    if (/(失败|错误|不行|不能|危险|小心|抱歉|遗憾|担心|坏了|注意安全)/.test(t)) return 'concern';
    if (/(注意|千万|一定|真的|特别|非常|赶紧|马上|重要|太[好棒]|极了)/.test(t)) return 'emphasis';
    if (/(谢谢|太好|真好|当然|可以|没问题|欢迎|开心|喜欢|棒|好的)/.test(t)) return 'warm';
    return t.replace(/[。！？!?；;…\s]/g, '').length <= 3 ? 'hush' : 'explain';
  }
  function endSpeech(s) {
    s.speech.pending = null;
    s.speech.lastId = null;
    s.speech.lastKind = '';
    window.NightView?.speech?.(null);
  }
  function clearSpeech(s, clearVisible) {
    endSpeech(s);
    s.speech.index = -1;
    s.speechActive = false;
    if (clearVisible) show({delivery:null,...(model.reply?{reply:''}:{})});
  }
  function segmentCue(s, id, text) {
    if (!text.trim()) {
      if (s.speech.lastId === id) endSpeech(s);
      return;
    }
    const kind = cueKind(text);
    if (s.speech.lastId === id && s.speech.lastKind === kind) return;
    s.speech.lastId = id;
    s.speech.lastKind = kind;
    s.speech.pending = {kind, seq: ++s.speech.seq};
  }
  function advanceSpeech(s, now, strength, playing) {
    if (!model.active || !s.connected || s.cancel || s.paused) return;
    if (playing && strength > 0.025) {
      s.speechActive = true;
      s.lastVoiceAt = now;
      if (s.turnTiming) {
        if (s.inBridge && !s.turnTiming.bridgeAudioAt) s.turnTiming.bridgeAudioAt = now;
        else if (!s.inBridge && s.turnTiming.formalCaptionAt && !s.turnTiming.formalAudioAt) s.turnTiming.formalAudioAt = now;
      }
      const cue = s.speech.pending;
      if (cue) { s.speech.pending = null; window.NightView?.speech?.(cue); }
    } else if (s.speechActive && now - s.lastVoiceAt > (s.workerDone ? 1200 : 1800)) {
      s.speechActive = false;
      syncTapMicGate(s);
      refresh(s);
    }
  }
  const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2,'0')).join('');
  const worker = p => p?.isAgent && p.identity.startsWith('agent-') && p.attributes?.['lk.agent.name'] === 'personal-xiaoke';
  const isTextPeer = p => worker(p) || p?.identity === relayIdentity;
  function effectiveOutputVolume(s) {
    if (model.muted || s?.paused || s?.duckCancelled) return 0;
    const cap = audioRoute.route === 'speaker' ? prefs.volumeCaps.speaker : prefs.volumeCaps.headset;
    const gain = model.nightMode ? NIGHT_GAIN : 1;
    return Math.max(0, Math.min(1, Number((cap * gain).toFixed(4))));
  }
  function applyOutputVolume(s) {
    const audio = s?.output?.audio;
    if (!audio) return;
    const vol = effectiveOutputVolume(s);
    const shouldMute = model.muted || Boolean(s.paused) || Boolean(s.duckCancelled) || vol <= 0;
    audio.volume = shouldMute ? 0 : vol;
    audio.muted = shouldMute;
  }
  function ensureOutputPlaying(s, notifyNative = true) {
    if (!valid(s) || !s.connected) return;
    if (notifyNative && !s.paused && !model.muted) host?.observePlayback?.();
    if (s.paused || model.muted) return;
    if (s.ctx?.state === 'suspended') {
      void s.ctx.resume().catch(() => {});
    }
    const audio = s.output?.audio;
    if (!audio) return;
    applyOutputVolume(s);
    if (audio.paused && !s.retryPlayback) {
      audio.play().catch(() => {
        if (valid(s) && s.output?.audio === audio && audio.paused && !s.paused) {
          promptPlayback(s);
        }
      });
    }
  }
  function syncTapMicGate(s) {
    if (!valid(s) || !s.connected || !s.room?.localParticipant) return;
    const afterReopen = () => {
      if (valid(s) && s.connected && !s.paused && !s.userMicMuted) {
        host?.captureStarted?.(false);
        ensureOutputPlaying(s, false);
      }
    };
    if (prefs.bargeMode !== 'tap' || s.userMicMuted || s.paused) {
      if (s.tapGatedMic && !s.userMicMuted && !s.paused) {
        s.tapGatedMic = false;
        void s.room.localParticipant.setMicrophoneEnabled(true).then(afterReopen).catch(() => {});
      }
      return;
    }
    const xiaokePlaying = Boolean(s.speaking || s.audible || s.speechActive);
    if (xiaokePlaying && !s.tapGatedMic) {
      s.tapGatedMic = true;
      void s.room.localParticipant.setMicrophoneEnabled(false).catch(() => {});
    } else if (!xiaokePlaying && s.tapGatedMic) {
      s.tapGatedMic = false;
      void s.room.localParticipant.setMicrophoneEnabled(true).then(afterReopen).catch(() => {});
    }
  }
  function hasValidSources(metadata) {
    if (!metadata || typeof metadata !== 'object') return false;
    const hasList = Array.isArray(metadata.sources) && metadata.sources.some(src => typeof src?.url === 'string' && src.url.trim().startsWith('https://'));
    const hasTool = typeof metadata.tool === 'string' && metadata.tool.trim().length > 0;
    return hasList || hasTool || Boolean(metadata.document);
  }
  function nativeRequest(s, method, ...args) {
    return new Promise((resolve,reject) => {
      const id = uid();
      const timer = setTimeout(() => { pendingNative.delete(id); reject(Error('请求超时，请重试')); }, ['ticket','handoffTicket'].includes(method) ? 18000 : 90000);
      pendingNative.set(id, {s, resolve, reject, timer});
      try { host[method](id, ...args); } catch { settleNative(id, {error:'手机服务不可用'}); }
    });
  }
  function settleNative(id, value) {
    const p = pendingNative.get(id);
    if (!p) return;
    pendingNative.delete(id); clearTimeout(p.timer);
    if (['call_active','handoff_in_progress','call_changed'].includes(value?.error)) {
      p.resolve(value);
    } else if (value?.error) {
      const code = String(value.error);
      p.reject(Error(code==='http-401'?'设备凭据无效，请重新配对':code==='http-429'?'签票过于频繁，请稍后重试':'签票失败，请检查网络后重试'));
    } else p.resolve(value);
  }
  // Tap the tracks already owned by LiveKit. The silent sink keeps Android's audio
  // graph pulling frames without playing the microphone or doubling the reply.
  function meter(ctx, track) {
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = ctx.createAnalyser(), silent = ctx.createGain();
    analyser.fftSize = 1024; silent.gain.value = 0;
    source.connect(analyser); analyser.connect(silent); silent.connect(ctx.destination);
    const data = new Float32Array(analyser.fftSize);
    return {
      read() {
        analyser.getFloatTimeDomainData(data);
        let power = 0;
        for (const x of data) power += x * x;
        return Math.sqrt(power / data.length);
      },
      close() { source.disconnect(); analyser.disconnect(); silent.disconnect(); }
    };
  }
  function stopMicMeter(s) {
    if (s.micMeter) {
      cancelAnimationFrame(s.micMeter.frame);
      s.micMeter.meter?.close(); s.micMeter = null;
    }
    window.NightView?.micLevel?.(0);
  }
  function startMicMeter(s) {
    stopMicMeter(s);
    const local = s.room.localParticipant;
    const input = s.micMeter = { frame: 0, track: null, meter: null };
    function measure() {
      if (!valid(s) || s.micMeter !== input) return;
      const pub = local.getTrackPublication(LivekitClient.Track.Source.Microphone);
      const track = pub?.track?.mediaStreamTrack;
      if (track !== input.track) {
        input.meter?.close(); input.meter = null; input.track = track;
        if (track) {
          try { input.meter = meter(s.ctx, track); } catch { /* RTC levels remain available. */ }
        }
      }
      const energy = input.meter ? input.meter.read() : local.audioLevel || 0;
      const listening = track?.enabled && !pub.isMuted;
      input.voiceActive = Boolean(listening && energy > .025);
      if (input.voiceActive) {
        const now = performance.now();
        if (now - s.letterVoiceAt > 380) s.letterOverlap = Boolean(s.audible || s.speaking);
        s.letterVoiceAt = now;
      }
      window.NightView?.micLevel?.(listening ? Math.min(1, Math.max(0, (energy - .007) * 10)) : 0);
      input.frame = requestAnimationFrame(measure);
    }
    measure();
  }
  function clearPlaybackPrompt(s) {
    s.retryPlayback?.remove(); s.retryPlayback = null;
  }
  function promptPlayback(s) {
    if (!valid(s) || model.muted || s.retryPlayback) return;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'top-pill'; button.textContent = '恢复声音';
    s.retryPlayback = button;
    document.getElementById('status-banner').append(button);
    button.onclick = () => {
      const output = s.output;
      // Both calls start within the actual user gesture. startAudio plays the
      // LiveKit-owned elements, while our analyser uses its own AudioContext.
      void s.ctx.resume().catch(() => {});
      void s.room.startAudio().then(() => {
        if (valid(s) && s.output === output && !output?.audio.paused) {
          clearPlaybackPrompt(s); refresh(s);
        }
      }).catch(() => {});
    };
    refresh(s);
  }
  function detach(s) {
    const output = s.output;
    if (!output) return;
    s.output = null; s.audible = false; s.speechActive = false; s.lastVoiceAt = 0;
    cancelAnimationFrame(output.frame);
    output.meter?.close();
    output.audio.onplaying = output.audio.onpause = null;
    output.track.detach(output.audio); output.audio.pause(); output.audio.remove();
    clearPlaybackPrompt(s); level(0);
  }
  function attach(s, track, peer) {
    if (s.output?.track === track && s.output.sid === peer.sid && s.output.audio.isConnected) return;
    detach(s);
    const element = document.createElement('audio');
    const vol = effectiveOutputVolume(s);
    const mutedNow = model.muted || Boolean(s.paused) || Boolean(s.duckCancelled) || vol <= 0;
    element.volume = mutedNow ? 0 : vol;
    const audio = track.attach(element);
    audio.muted = mutedNow;
    audio.autoplay = !s.paused; audio.hidden = true;
    document.body.appendChild(audio);
    let playbackMeter;
    try { playbackMeter = meter(s.ctx, track.mediaStreamTrack); } catch { /* Use LiveKit's speaker level. */ }
    const output = s.output = {track, sid:peer.sid, audio, meter:playbackMeter, frame:0};
    const current = () => valid(s) && s.output === output;
    audio.onplaying = () => { if (current()) { clearPlaybackPrompt(s); refresh(s); } };
    audio.onpause = () => { if (current() && audio.paused && !s.paused) promptPlayback(s); };
    let env = 0, audibleAt = 0, lastPcmAt = -Infinity, stallSince = 0, lastAudioTime = -1;
    function measure() {
      if (!valid(s) || s.output !== output) return;
      const now = performance.now();
      const pcm = playbackMeter?.read() || 0;
      if (pcm > .002) lastPcmAt = now;
      // Some Android WebViews play the track while the Web Audio tap stays flat.
      // Preserve short pauses in a working tap before using the remote speaker level.
      const rtcLevel = peer.isSpeaking ? peer.audioLevel || 0 : 0;
      const strength = now - lastPcmAt < 180 ? Math.max(0, pcm - .002) * 8 : rtcLevel * 2;
      const playing = !model.muted && !s.paused && !s.duckCancelled && !audio.paused && !audio.muted && audio.readyState >= 2 && !track.isMuted;
      const curTime = Number(audio.currentTime) || 0;
      if (!playing || now - lastPcmAt < 180 || curTime !== lastAudioTime) {
        lastAudioTime = curTime;
        stallSince = 0;
      } else if (s.speaking || peer.isSpeaking) {
        if (!stallSince) stallSince = now;
        else if (now - stallSince >= 950 && !s.reboundTrackIds?.has(track.sid || 'default')) {
          (s.reboundTrackIds || (s.reboundTrackIds = new Set())).add(track.sid || 'default');
          host?.observePlayback?.();
          detach(s);
          attach(s, track, peer);
          void s.room.startAudio?.().catch(() => {});
          return;
        }
      } else {
        stallSince = 0;
      }
      const target = playing ? Math.min(1, strength) : 0;
      env+=(target-env)*(target>env?.62:.24);
      level(env<.001?0:env);
      const mediaAdvancing = now - lastPcmAt < 180 || curTime > 0;
      if (target > .025 && mediaAdvancing && !s.hadAudio) { mark('rx_audio'); s.hadAudio=true; }
      if (target>.025) { audibleAt=now; if(!s.audible){s.audible=true;syncTapMicGate(s);refresh(s);} }
      else if(s.audible && now-audibleAt>320){s.audible=false;syncTapMicGate(s);refresh(s);}
      advanceSpeech(s, now, target, playing);
      output.frame=requestAnimationFrame(measure);
    }
    if (!s.paused) {
      audio.play().catch(() => { if (current() && audio.paused && !s.paused) promptPlayback(s); });
    } else {
      audio.pause();
    }
    measure(); refresh(s);
  }
  function refresh(s) {
    if (!valid(s) || !s.connected) return;
    let phase, status;
    const textPeerAlive = Boolean(s.textPeer && s.room.remoteParticipants.get(s.textPeer.identity)?.sid === s.textPeer.sid);
    const hasInterruptible = Boolean(s.peer && !s.reconnecting && (s.speaking || s.audible || s.speechActive || s.thinking || s.searching || s.inBridge || s.textPending));
    if (s.reconnecting) {phase='connecting';status='网络中断，正在重连';}
    else if (s.paused) {phase='listening';status=s.paused.title || '通话已暂停';}
    else if (s.retryPlayback) {phase='listening';status='播放已暂停';}
    else if (!s.ready && !textPeerAlive) {phase='connecting';status='等待小可接听';}
    else if (s.cancel) {phase='listening';status='正在打断';}
    else if (s.textPending) {phase='thinking';status=s.textPending.cancelling ? '正在停止…' : '小可正在回复…';}
    else if (model.muted) {phase='listening';status=s.userMicMuted ? '已静音且关麦，可文字对话' : '小可已静音，仍在听';}
    else if (s.audible || s.speaking || (s.speechActive && performance.now()-s.lastVoiceAt < 1800)) {phase='speaking';status=model.nightMode ? '小可轻声播报中' : '小可在说';}
    else if (s.searching || s.inBridge) {phase='searching';status='小可正在查询';}
    else if (s.thinking) {phase='thinking';status='小可正在思考';}
    else if (s.userMicMuted) {phase='listening';status='麦克风已关闭，可同房打字';}
    else {phase='listening';status='小可在听';}
    if (phase !== model.phase || status !== model.status || model.textReady !== textPeerAlive
      || model.canInterrupt !== hasInterruptible || model.micMuted !== Boolean(s.userMicMuted)
      || model.textPending !== Boolean(s.textPending)) {
      show({
        phase, status,
        textReady: textPeerAlive,
        canInterrupt: hasInterruptible,
        micMuted: Boolean(s.userMicMuted),
        textPending: Boolean(s.textPending)
      });
    }
  }
  function syncOutput(s, peers, removed) {
    if (!valid(s) || !s.connected) return;
    if (!s.playbackArmed) {
      if (s.output) detach(s);
      return;
    }
    const peer = peers.find(p => p.sid === s.peer?.sid) || peers[0];
    // The SDK fires Unsubscribed before replacing publication.track. Skip the
    // removed object explicitly if it is still visible during that callback.
    const tracks = [...(peer?.audioTrackPublications.values() || [])]
      .map(publication => publication.track)
      .filter(track => track && track !== removed && track.mediaStreamTrack.readyState !== 'ended');
    const track = tracks.includes(s.output?.track) ? s.output.track : tracks[0];
    if (track) attach(s, track, peer); else detach(s);
  }
  function workers(s) { return [...s.room.remoteParticipants.values()].filter(worker); }
  function textPeers(s) { return [...s.room.remoteParticipants.values()].filter(isTextPeer); }
  function sendSessionConfig(s, peer) {
    if (!valid(s) || !s.connected || !peer) return;
    const id = uid();
    if (worker(peer)) s.configRequestId = id;
    send(s, peer, 'personal.v1.input', {
      type: 'session_config', id,
      recipient: peer.identity,
      barge_mode: prefs.bargeMode,
      night_whisper: model.nightMode,
      tts_style: model.nightMode ? 'whisper' : 'normal',
      gain_db: model.nightMode ? -8.4 : 0,
      audio_route: audioRoute.route,
      dnd_quiet: prefs.dndQuiet
    }).catch(() => {});
  }
  function syncPeers(s) {
    if (!valid(s) || !s.connected || s.reconnecting) return;
    const wPeers = workers(s);
    const tPeers = textPeers(s);
    syncOutput(s, wPeers);
    const ready = wPeers.some(p => s.peer?.sid === p.sid);
    if (!ready) {
      if (s.peer) {
        clearSpeech(s, true);
        s.parts.clear(); s.turn = null; s.segments.clear(); s.pendingSources.clear(); s.pendingDelivery.clear(); show({delivery:null});
        s.thinking = false; s.speaking = false; s.audible = false; s.speechActive = false; s.lastVoiceAt = 0;
        s.searching = false; s.inBridge = false;
        show({ mine: '', reply: '', sources: null });
      }
      s.peer = null;
      if (!s.textOnlyStart) s.ready = false;
    }
    if (s.textPeer && !tPeers.some(p => p.sid === s.textPeer.sid)) {
      if (s.textPending && s.textPending.peer?.sid === s.textPeer.sid) {
        clearTimeout(s.textPending.timer);
        s.textPending = null;
        show({ status: '文字服务已断开，本轮结束', sources: null });
      }
      s.textPeer = null;
      if (s.textOnlyStart) s.ready = false;
    }
    for (const p of tPeers) {
      const alreadyPrimary = (s.peer?.sid === p.sid) || (!worker(p) && s.textPeer?.sid === p.sid);
      if (alreadyPrimary) continue;
      let id = s.hellos.get(p.sid);
      if (!id) { id = uid(); s.hellos.set(p.sid, id); }
      send(s, p, 'personal.v1.input', {
        type: 'hello',
        id,
        recipient: p.identity,
        text_only: Boolean(s.textOnlyStart),
        barge_mode: prefs.bargeMode,
        night_whisper: model.nightMode,
        capabilities: ['text', 'sources', 'vision', 'calendar', 'reminders', 'night_whisper', 'tap_interrupt']
      }).catch(() => {});
    }
    refresh(s);
  }
  function documentPeer(s) {
    const peer=s?.textPeer || s?.peer;
    if (!peer || s.reconnecting || s.room.state!==LivekitClient.ConnectionState.Connected) return null;
    return s.room.remoteParticipants.get(peer.identity)?.sid===peer.sid ? peer : null;
  }
  function send(s,p,topic,body) {
    return s.room.localParticipant.publishData(encode.encode(JSON.stringify(body)),{reliable:true,topic,destinationIdentities:[p.identity]});
  }
  function markCompletedRequest(s, reqId) {
    if (!reqId) return;
    s.completedRequestIds.add(reqId);
    if (s.completedRequestIds.size > 128) {
      s.completedRequestIds.delete(s.completedRequestIds.values().next().value);
    }
  }
  function rememberTurnTiming(s) {
    if (!s.turnTiming || s.turnTiming.turn === null) return;
    s.timingHistory.push({ ...s.turnTiming });
    if (s.timingHistory.length > 10) s.timingHistory.shift();
  }
  function cancelActiveTurns(s, extraTurn) {
    if (s.turn !== null) s.cancelledTurns.add(s.turn);
    if (s.pendingTurn !== null) s.cancelledTurns.add(s.pendingTurn);
    if (Number.isInteger(extraTurn)) s.cancelledTurns.add(extraTurn);
    s.cancelWatermarkTurn = Math.max(
      s.cancelWatermarkTurn,
      s.turn !== null ? s.turn : -1,
      s.pendingTurn !== null ? s.pendingTurn : -1,
      Number.isInteger(extraTurn) ? extraTurn : -1
    );
    for (const t of s.cancelledTurns) s.pendingSources.delete(t);
    muteCancelledOutput(s);
  }
  function muteCancelledOutput(s) {
    s.inBridge = false;
    s.searching = false;
    s.pendingTurn = null;
    s.audible = false;
    s.duckCancelled = true;
    applyOutputVolume(s);
  }
  function handleActionReceipt(s, f, audible = true) {
    if (typeof f.id !== 'string' || !/^[A-Za-z0-9._-]{1,96}$/.test(f.id) ||
        typeof f.ok !== 'boolean' || s.confirmedActions.has(f.id)) return;
    const ok = f.ok && !f.needs_choice;
    if (ok) s.confirmedActions.add(f.id);
    const text = typeof f.message === 'string' && f.message.trim()
      ? f.message.trim()
      : (ok ? '已完成操作' : '操作未成功，请重试');
    s.lastActionReceipt = { id: f.id || '', ok, needsChoice: Boolean(f.needs_choice), text, at: Date.now() };
    show({ actionFeedback: { ok, text } });
    // Scenario 34: play short confirmation chime ONCE ONLY on ok && !needs_choice; NEVER on failure.
    const gain = effectiveOutputVolume(s);
    if (audible && !s.textOnlyStart && ok && gain > 0 && f.confirm_sound !== false) {
      void window.NightTouchSound?.playConfirm?.(s.ctx, gain);
    }
  }
  function showSavedNote(s, metadata, audible) {
    const id = metadata?.saved_note;
    if (typeof id === 'string' && /^note-[0-9a-f-]{36}$/.test(id)) {
      handleActionReceipt(s, {id, ok:true, message:'笔记已保存'}, audible);
    }
  }
  function handleReminderDirective(s, p, f) {
    const tools = window.NightTools;
    let receipt = { ok: false, status: 'unsupported', id: f.id || '' };
    if (f.type === 'reminder_sync' && tools) {
      receipt = tools.scheduleReminder(f.reminder || f);
    } else if (f.type === 'reminder_snooze' && tools) {
      receipt = tools.snoozeReminder(f.reminder_id || f.id, f.minutes || 5);
    } else if (f.type === 'reminder_cancel' && tools) {
      receipt = tools.cancelReminder(f.reminder_id || f.id);
    } else if (f.type === 'reminder_ack' && tools) {
      receipt = tools.ackReminder(f.reminder_id || f.id);
    } else if (f.type === 'subscription_update' && tools) {
      receipt = tools.handleSubscription(f);
    }
    window.dispatchEvent(new Event('night-reminders-change'));
    send(s, p, 'personal.v1.input', {
      type: 'reminder_receipt',
      id: f.id || uid(),
      recipient: p.identity,
      reminder_id: receipt.id || f.reminder_id || '',
      ok: Boolean(receipt.ok),
      status: receipt.status || 'error',
      message: receipt.message || ''
    }).catch(() => {});
  }
  function receive(s, data, p, kind, topic) {
    if (!valid(s) || !isTextPeer(p) || s.room.remoteParticipants.get(p.identity)?.sid !== p.sid) return;
    const fromWorker = worker(p);
    let f; try { f = JSON.parse(decode.decode(data)); } catch { return; }
    if (!f || typeof f !== 'object') return;
    if (topic === 'personal.v1.output' && f.type === 'ready' && s.hellos.get(p.sid) === f.id) {
      const previous = s.peer;
      if (fromWorker && f.voice === true) {
        if (!s.ready) mark('connected');
        if (previous && previous.sid !== p.sid) { clearSpeech(s, true); s.parts.clear(); s.turn = null; s.pendingSources.clear(); s.pendingDelivery.clear(); show({delivery:null}); }
        s.peer = p;
        s.ready = true;
      } else if (s.textOnlyStart || !s.peer) {
        if (!s.ready) mark('connected');
        s.ready = true;
      }
      if (!s.textPeer || fromWorker) s.textPeer = p;
      if (s.textPeer?.sid === p.sid) { s.deviceLocation=f.device_location===true;show({ visionEnabled: f.vision_enabled === true }); }
      if (typeof f.hotword_version === 'string' || typeof f.hotword_version === 'number') {
        s.hotwordVersion = String(f.hotword_version);
      }
      s.hellos.delete(p.sid);
      sendSessionConfig(s, p);
      if (fromWorker) syncOutput(s, workers(s));
      refresh(s);
    } else if (topic==='personal.v1.output' && fromWorker && f.type==='voice_delivery') {
      if(!Number.isSafeInteger(f.turn)||f.turn<=s.cancelWatermarkTurn||s.cancelledTurns.has(f.turn) ||
        (s.turn!==null && f.turn<s.turn) || !['subtle','normal','expressive'].includes(f.profile?.motion))return;
      const pair=f.profile.bilingual;
      const bilingual=pair && [pair.source,pair.translated].every(v=>typeof v==='string' && v.length>0 && v.length<=1400)
        ? {source:pair.source,translated:pair.translated}:null;
      const profile={motion:f.profile.motion,bilingual};
      if(f.turn===s.turn)show({delivery:profile});
      else{
        if(s.pendingDelivery.size>=4)s.pendingDelivery.delete(s.pendingDelivery.keys().next().value);
        s.pendingDelivery.set(f.turn,profile);
      }
    } else if (topic === 'personal.v1.output' && f.type === 'voice_result' && fromWorker && typeof f.id === 'string' && /^\d+$/.test(f.id)) {
      const turn = Number(f.id);
      if (s.cancelledTurns.has(turn) || turn <= s.cancelWatermarkTurn) return;
      if (s.turn !== null && turn < s.turn) return;
      showSavedNote(s, f.metadata, model.nightMode);
      const meta = hasValidSources(f.metadata) ? f.metadata : null;
      if (s.turn === turn) {
        show({ sources: meta });
      } else {
        s.pendingSources.set(turn, meta);
        if (s.pendingSources.size > 16) s.pendingSources.delete(s.pendingSources.keys().next().value);
      }
    } else if (topic === 'personal.v1.output' && (f.type === 'text_result' || f.type === 'cancelled' || f.type === 'busy' || f.type === 'error')) {
      const pending = s.textPending;
      if (!pending || pending.id !== f.id || pending.peer?.sid !== p.sid) return;
      clearTimeout(pending.timer);
      s.textPending = null;
      if (f.type === 'text_result') {
        if (pending.cancelling || s.completedRequestIds.has(f.id)) { refresh(s); return; }
        markCompletedRequest(s, f.id);
        const text = typeof f.text === 'string' ? f.text.trim() : '';
        const meta = hasValidSources(f.metadata) ? f.metadata : null;
        show({ reply: text, sources: meta, textPending: false });
        showSavedNote(s, f.metadata, false);
      } else if (f.type === 'cancelled') {
        markCompletedRequest(s, f.id);
        show({ sources: null, textPending: false, status: '已停止本次回复' });
      } else if (f.type === 'busy') {
        show({ sources: null, textPending: false, status: '小可正忙，请稍后再发' });
      } else {
        show({ sources: null, textPending: false, status: typeof f.message === 'string' && f.message.trim() ? f.message.trim() : '这次没有收到完整回复，请重试' });
      }
      refresh(s);
    } else if (topic === 'personal.v1.output' && f.type === 'bridge' && fromWorker) {
      if (s.peer?.sid !== p.sid) return;
      const turn = Number.isSafeInteger(f.turn) ? f.turn : null;
      if (s.waitAfterBridgeCancel && turn === null) return;
      if (turn !== null && (s.cancelledTurns.has(turn) || turn <= s.cancelWatermarkTurn ||
          (s.turn !== null && turn <= s.turn) || (s.pendingTurn !== null && turn < s.pendingTurn))) return;
      if (s.inBridge && turn !== null && s.pendingTurn === turn) return;
      if (s.waitAfterBridgeCancel && turn !== null) {
        s.waitAfterBridgeCancel = false;
        s.duckCancelled = false;
        applyOutputVolume(s);
      }
      s.inBridge = true;
      s.searching = true;
      if (turn !== null) s.pendingTurn = turn;
      if (!s.turnTiming || (turn !== null && s.turnTiming.turn !== null && turn !== s.turnTiming.turn)) {
        rememberTurnTiming(s);
        s.turnTiming = { turn, userEndAt: 0, bridgeCaptionAt: 0, bridgeAudioAt: 0, formalCaptionAt: 0, formalAudioAt: 0 };
      }
      if (turn !== null) s.turnTiming.turn = turn;
      if (!s.turnTiming.bridgeCaptionAt) s.turnTiming.bridgeCaptionAt = performance.now();
      if (typeof f.text === 'string' && f.text.trim()) {
        show({ reply: f.text.trim(), sources: null });
      }
      refresh(s);
    } else if (topic === 'personal.v1.output' && f.type === 'turn_cancelled' && fromWorker) {
      if (s.peer?.sid !== p.sid) return;
      const cancelled = [f.turn, ...(Array.isArray(f.cancelled_turns) ? f.cancelled_turns : [])].filter(Number.isSafeInteger);
      for (const turn of cancelled) {
        s.cancelledTurns.add(turn);
        s.pendingSources.delete(turn);
      }
      if (s.duckCancelled && !s.turnTiming?.formalCaptionAt && cancelled.includes(s.turnTiming?.turn)) {
        s.waitAfterBridgeCancel = true;
      }
      if (s.inBridge && cancelled.includes(s.pendingTurn)) {
        s.waitAfterBridgeCancel = true;
        s.cancelWatermarkTurn = Math.max(s.cancelWatermarkTurn, s.pendingTurn);
        s.speaking = false;
        s.thinking = false;
        muteCancelledOutput(s);
        syncTapMicGate(s);
        clearSpeech(s, true);
        show({ sources: null });
      } else if (!s.inBridge && s.turn !== null && cancelled.includes(s.turn)) {
        clearSpeech(s, true);
        show({ reply: '', sources: null });
      }
      refresh(s);
    } else if (topic === 'personal.v1.output' && f.type === 'hotwords_updated' && fromWorker) {
      if (f.version !== undefined) s.hotwordVersion = String(f.version);
      if (Number.isInteger(f.count)) s.hotwordCount = f.count;
    } else if (topic === 'personal.v1.output' && f.type === 'session_mode' && fromWorker) {
      if ((s.peer || s.textPeer)?.sid !== p.sid) return;
      if (f.id !== undefined && f.id !== s.configRequestId) return;
      s.configRequestId = null;
      if (typeof f.night_whisper === 'boolean') setNightMode(f.night_whisper, false);
      if (typeof f.barge_mode === 'string' && (f.barge_mode === 'tap' || f.barge_mode === 'natural')) {
        setBargeMode(f.barge_mode, false);
      }
    } else if (topic === 'personal.v1.output' && fromWorker && s.peer?.sid === p.sid && f.type === 'playback_sentence_end') {
      if (!s.paused && f.turn === s.turn && !s.cancelledTurns.has(f.turn) && f.turn > s.cancelWatermarkTurn &&
          Number.isSafeInteger(f.idx) && f.idx >= 0 && f.idx <= 10000) {
        s.lastConfirmedIdx = Math.max(s.lastConfirmedIdx, f.idx);
      }
    } else if (topic === 'personal.v1.output' && fromWorker && s.peer?.sid === p.sid && f.type === 'playback_status') {
      handlePlaybackStatus(s, p, f);
    } else if (topic === 'personal.v1.output' && f.type === 'action_receipt' && fromWorker) {
      handleActionReceipt(s, f);
    } else if (topic === 'personal.v1.output' && fromWorker && ['reminder_sync', 'reminder_snooze', 'reminder_cancel', 'reminder_ack', 'subscription_update'].includes(f.type)) {
      handleReminderDirective(s, p, f);
    } else if (topic === 'personal.v1.output' && typeof f.type === 'string' && outputHandlers.has(f.type)) {
      try { outputHandlers.get(f.type)(f, p); } catch { /* ignore extension error */ }
    } else if (topic === 'personal.v1.output' && f.type === 'turn_stopped' && fromWorker && s.peer?.sid === p.sid
      && typeof f.segment === 'string' && /^SG_[a-f0-9]{12}$/.test(f.segment)) {
      s.stoppedSegment = f.segment;
      if (s.lastUserCaption === f.segment) {
        s.thinking = false; refresh(s);
      }
    } else if (topic === 'control' && fromWorker && f.type === 'cancel.ack' && f.src === 'worker' && s.cancel && s.cancel.seq === f.seq && s.trace === f.trace_id) {
      mark('cancel_ack');
      clearTimeout(s.cancel.timer);
      if (Number.isInteger(f.cancelled_turn)) s.cancelledTurns.add(f.cancelled_turn);
      if (Array.isArray(f.cancelled_turns)) {
        for (const t of f.cancelled_turns) if (Number.isInteger(t)) s.cancelledTurns.add(t);
      }
      s.cancel = null; s.thinking = false; s.speaking = false; s.audible = false; s.speechActive = false; s.searching = false; s.inBridge = false;
      endSpeech(s);
      syncTapMicGate(s);
      refresh(s);
    } else if (topic === 'state' && fromWorker && f.k === 'searching' && typeof f.searching === 'boolean') {
      if (Number.isInteger(f.turn) && (s.cancelledTurns.has(f.turn) || f.turn <= s.cancelWatermarkTurn)) return;
      s.searching = f.searching;
      if (f.searching && Number.isInteger(f.turn)) s.pendingTurn = f.turn;
      refresh(s);
    } else if (topic === 'state' && fromWorker && f.k === 'speaking' && typeof f.speaking === 'boolean') {
      if (Number.isInteger(f.turn) && (s.cancelledTurns.has(f.turn) || f.turn <= s.cancelWatermarkTurn)) return;
      if (f.speaking && s.paused) return;
      if (f.speaking && s.duckCancelled && s.waitAfterBridgeCancel && !Number.isSafeInteger(f.turn)) return;
      if (f.speaking && s.duckCancelled && (!s.awaitFreshTurn || Number.isSafeInteger(f.turn))) {
        s.awaitFreshTurn = false;
        s.duckCancelled = false;
        applyOutputVolume(s);
      }
      if (!f.speaking && s.bargeCandidate && performance.now() - s.bargeCandidate < 3500 && !s.cancel) {
        s.bargeCandidate = 0; s.stoppedWhileTalking = performance.now();
      }
      s.speaking = f.speaking; s.workerDone = !f.speaking; s.thinking = false;
      syncTapMicGate(s);
      refresh(s);
    }
  }
  // ASR can deliver its first partial after the worker has already yielded the floor.
  // Classify on confirmed input, retaining whether this utterance started over playback.
  function userLetterSegment(s, id) {
    if (s.letterSegment === id) return;
    const overlapping = s.letterOverlap && performance.now() - s.letterVoiceAt < 3500;
    const interrupted = s.letterManual || overlapping || s.audible || s.speaking || s.inBridge || s.searching;
    if (s.letterHasUser && interrupted) {
      if (!s.letterManual) window.NightLetters?.interrupt();
      cancelActiveTurns(s);
    } else if (s.letterHasUser && s.letterHasReply) {
      window.NightLetters?.nextRound();
    }
    s.letterHasUser = true;
    s.letterHasReply = false;
    s.letterManual = false;
    s.letterSegment = id;
    if (model.reply || model.sources || model.actionFeedback) show({ reply: '', sources: null, actionFeedback: null });
  }
  function transcript(s, items, p) {
    if (!valid(s)) return;
    const agent = worker(p);
    if (!agent && (!p || p.identity !== s.room.localParticipant.identity)) return;
    for (const it of items) {
      if (typeof it.text !== 'string' || !it.id) continue;
      if (!agent) {
        // Scenario 14: In tap-to-interrupt mode, drop unconfirmed voice candidates while XiaoKe is speaking.
        if (prefs.bargeMode === 'tap' && (s.speaking || s.audible || s.speechActive) && !s.cancel && !s.paused) {
          s.suppressedBargeCount = (s.suppressedBargeCount || 0) + 1;
          continue;
        }
        if (s.segments.has(it.id)) continue;
        if (it.text.trim()) userLetterSegment(s, it.id);
        if (it.text.trim() && (s.audible || s.speaking) && !s.cancel && s.bargeSeg !== it.id) { s.bargeCandidate = performance.now(); s.bargeSeg = it.id; }
        if (it.text.trim()) countOnce(s, 'lastUserCaption', it.id, 'tx_caption');
        if (it.final && it.text.trim() && s.stoppedWhileTalking && performance.now() - s.stoppedWhileTalking < 4500) {
          s.stoppedWhileTalking = 0; mark('spoken_interrupt');
        }
        if (it.final) {
          s.segments.add(it.id);
          if (s.segments.size > 128) s.segments.delete(s.segments.values().next().value);
          if (it.text.trim()) {
            rememberTurnTiming(s);
            s.turnTiming = { turn: null, userEndAt: performance.now(), bridgeCaptionAt: 0, bridgeAudioAt: 0, formalCaptionAt: 0, formalAudioAt: 0 };
          }
        }
        show({ mine: it.text });
        if (it.final && it.text.trim()) { s.thinking = it.id !== s.stoppedSegment; refresh(s); }
        continue;
      }
      if (s.paused) continue;
      if (it.text.trim()) countOnce(s, 'lastReplyCaption', it.id, 'rx_caption');
      const m = /^SG_a(\d+)_(\d+)$/.exec(it.id);
      if (m) {
        const turn = Number(m[1]), idx = Number(m[2]);
        if (s.cancelledTurns.has(turn) || turn <= s.cancelWatermarkTurn) continue;
        if (s.turn !== null && turn < s.turn) continue;
        if (s.resumeFilter && s.resumeFilter.turn === turn && idx < s.resumeFilter.minIdx) continue;
        if (s.turn !== turn) {
          if (s.turn !== null) clearSpeech(s, true);
          s.turn = turn;
          s.parts.clear();
          if (s.pendingTurn !== null && s.pendingTurn <= turn) s.pendingTurn = null;
          s.waitAfterBridgeCancel = false;
          s.lastConfirmedIdx = -1;
          s.workerDone = false;
          s.inBridge = false;
          s.searching = false;
          s.awaitFreshTurn = false;
          s.duckCancelled = false;
          applyOutputVolume(s);
          ensureOutputPlaying(s);
          if (!s.turnTiming || s.turnTiming.formalCaptionAt || (s.turnTiming.turn !== null && s.turnTiming.turn !== turn)) {
            rememberTurnTiming(s);
            s.turnTiming = { turn, userEndAt: 0, bridgeCaptionAt: 0, bridgeAudioAt: 0, formalCaptionAt: performance.now(), formalAudioAt: 0 };
          } else {
            s.turnTiming.turn = turn;
            s.turnTiming.formalCaptionAt = performance.now();
          }
          const pendingMeta = s.pendingSources.has(turn) ? s.pendingSources.get(turn) : null;
          s.pendingSources.delete(turn);
          show({ sources: pendingMeta, actionFeedback: null, delivery:s.pendingDelivery.get(turn)||null });
          s.pendingDelivery.delete(turn);
        }
        if (it.text.trim()) s.letterHasReply = true;
        const prior = s.parts.get(idx);
        if (prior?.final && !it.final) continue;
        s.parts.set(idx, { text: it.text, final: it.final });
        // An interrupted prefix can also be marked final. Only a playout-boundary event advances the bookmark.
        const ordered = [...s.parts.keys()].sort((a, b) => a - b);
        // The worker emits SG_a<turn>_<index> at the played-sample boundary,
        // then sends final or retracts the same segment. Show its text immediately.
        show({ reply: ordered.map(i => s.parts.get(i).text).join('') });
        if (idx >= s.speech.index) {
          s.speech.index = idx;
          segmentCue(s, it.id, it.text);
        }
      } else {
        if (it.text.trim()) s.letterHasReply = true;
        show({ reply: it.text });
        segmentCue(s, it.id, it.text);
      }
      s.thinking = false; refresh(s);
    }
  }
  function finish(s,status='通话已结束') {
    if(valid(s)) window.NightDocuments?.finish(status);
    if(!valid(s))return;
    window.NightTouchSound?.stop();
    window.NightLetters?.endCall();
    clearSpeech(s,true);session=null;mark('call_end');
    clearTimeout(s.paused?.timer);
    clearInterval(s.poll);clearTimeout(s.deadline);clearTimeout(s.cancel?.timer);clearTimeout(s.textPending?.timer);
    for(const [id,req] of pendingNative)if(req.s===s)settleNative(id,{error:'已结束'});
    detach(s); clearPlaybackPrompt(s); stopMicMeter(s); void s.ctx?.close().catch(()=>{});
    void s.room.disconnect().catch(()=>{});
    host?.setCall(false);
    // Night whisper is session-scoped (Scenario 34): reset on session end.
    show({
      phase:'idle', active:false, muted:false, micMuted:false, level:0, status,
      delivery:null, sources:null, nightMode:false, canInterrupt:false, textPending:false, textReady:false,
      pendingImage:null, paused:null, actionFeedback:null
    });
    window.dispatchEvent(new Event('night-config-change'));
  }
  function connectionHint(e) {
    const msg=String(e?.message||'');
    if(/(peer|pc |ice|transport)/i.test(msg))return '，媒体网络不可达';
    if(/websocket|signal|server.*reach/i.test(msg))return '，信令未接通';
    if(/time.?out/i.test(msg))return '，连接超时';
    if(/permission|denied|notallowed/i.test(msg))return '，请检查权限';
    if(/is not a function|not defined|supported|undefined/i.test(msg))return '，请更新系统 WebView';
    return '，请重试';
  }
  async function start(opts = {}) {
    if(session||!model.paired)return;
    if (!updateOnlineState()) return;
    const textOnly = Boolean(opts && opts.textOnly);
    const room=new LivekitClient.Room({stopMicTrackOnMute:true,audioCaptureDefaults:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
    window.NightLetters?.beginCall();
    mark('call_start');
    const s=session={
      room, reconnectAttempt:0, ctx:new AudioContext(), hellos:new Map(), parts:new Map(), segments:new Set(),
      pendingSources:new Map(), pendingDelivery:new Map(), cancelledTurns:new Set(), completedRequestIds:new Set(),
      cancelWatermarkTurn:-1, turn:null, pendingTurn:null, lastConfirmedIdx:-1, resumeFilter:null,
      seq:0, trace:uid(), speech:{index:-1,seq:0,pending:null,lastId:null,lastKind:''},
      workerDone:false, speechActive:false, lastVoiceAt:0, searching:false, inBridge:false,
      duckCancelled:false, awaitFreshTurn:false, tapGatedMic:false, suppressedBargeCount:0,
      textOnlyStart:textOnly, playbackArmed:textOnly, userMicMuted:textOnly, micEnabled:false, textPeer:null, textPending:null,
      pendingImage:null, paused:null, turnTiming:null, timingHistory:[], hotwordVersion:'', hotwordCount:0,
      lastInterruptAudit:null, lastActionReceipt:null, confirmedActions:new Set(),
      letterVoiceAt:-Infinity, letterOverlap:false, letterHasUser:false, letterHasReply:false, letterSegment:null, letterManual:false
    };
    room.registerRpcMethod('personal.avatar.v1', async ({callerIdentity,payload}) => {
      const peer = s.peer;
      if (!valid(s) || !s.ready || s.reconnecting || !worker(peer) || callerIdentity !== peer.identity ||
          room.remoteParticipants.get(callerIdentity)?.sid !== peer.sid) throw Error('未知语音会话');
      if (typeof payload !== 'string' || payload.length > 800) throw Error('无效表情请求');
      const request = JSON.parse(payload);
      if (!request || !['inspect','express'].includes(request.op)) throw Error('无效表情操作');
      const result = await window.NightView?.avatarRequest?.(request);
      return JSON.stringify(result || {ok:false,avatar:null});
    });
    const calendarVoice=window.NightCalendarVoice?.create((op,req)=>window.NightTools?.calendarOp(op,req));
    room.registerRpcMethod('personal.calendar.voice.v1',async ({callerIdentity,payload})=>{
      const peer=s.peer||s.textPeer;
      if(!valid(s)||!s.ready||s.reconnecting||!worker(peer)||callerIdentity!==peer.identity ||
        room.remoteParticipants.get(callerIdentity)?.sid!==peer.sid || typeof payload!=='string' || payload.length>1500)
        throw Error('无效私人日历会话');
      const req=JSON.parse(payload);
      if(typeof req.text!=='string'||req.text.length>400||typeof req.id!=='string'||req.id.length>128)throw Error('无效日历请求');
      if(!Number.isSafeInteger(req.turn)||req.turn<=0)throw Error('无效日程轮次');
      if(s.lastCalendarPeer===peer.sid && req.turn<s.lastCalendarTurn)
        throw Error('这条日程操作属于已经结束的轮次');
      if(s.lastCalendarPeer && (s.lastCalendarPeer!==peer.sid || req.turn>s.lastCalendarTurn+1))calendarVoice?.clear();
      s.lastCalendarPeer=peer.sid;s.lastCalendarTurn=req.turn;
      return JSON.stringify(calendarVoice?.handle(req.text,req.id)||{handled:true,text:'手机日历入口暂不可用。',active:false});
    });
    s.calendarVoice=calendarVoice;
    room.registerRpcMethod('personal.reminder.voice.v1',async ({callerIdentity,payload})=>{
      const peer=s.peer||s.textPeer;
      if(!valid(s)||!s.ready||s.reconnecting||!worker(peer)||callerIdentity!==peer.identity ||
        room.remoteParticipants.get(callerIdentity)?.sid!==peer.sid || typeof payload!=='string' || payload.length>1500)
        throw Error('无效私人提醒会话');
      const req=JSON.parse(payload);
      if(typeof req.text!=='string'||req.text.length>400||!/^[a-f0-9]{32}$/.test(req.id) ||
        !Number.isSafeInteger(req.turn)||req.turn<=0)throw Error('无效提醒请求');
      if(s.reminderPeer===peer.sid && req.turn<=s.reminderTurn){
        if(req.turn===s.reminderTurn && req.id===s.reminderId)return s.reminderReply;
        throw Error('这条提醒操作属于已经结束的轮次');
      }
      const response=window.NightReminderVoice.handle(req.text,req.id,window.NightTools,audioRoute.headsetConnected);
      s.reminderPeer=peer.sid;s.reminderTurn=req.turn;s.reminderId=req.id;s.reminderReply=JSON.stringify(response);
      if(response.handled)window.dispatchEvent(new Event('night-reminders-change'));
      return s.reminderReply;
    });
    room.registerRpcMethod('personal.calendar.v1', async ({callerIdentity,payload}) => {
      const peer = s.peer || s.textPeer;
      if (!valid(s) || !s.ready || s.reconnecting || !worker(peer) || callerIdentity !== peer.identity ||
          room.remoteParticipants.get(callerIdentity)?.sid !== peer.sid) throw Error('未知语音会话');
      if (typeof payload !== 'string' || payload.length > 4096) throw Error('无效日历请求');
      const request = JSON.parse(payload);
      if (!request || !['list','query','create','update','delete'].includes(request.op)) throw Error('无效日历操作');
      const result = window.NightTools?.calendarOp?.(request.op, request) || {ok:false,code:'unavailable'};
      return JSON.stringify(result);
    });
    show({
      delivery:null, phase:'connecting', status:textOnly ? '正在建立文字会话' : '正在连接',
      active:true, muted:false, micMuted:textOnly, mine:'', reply:'',
      sources:null, paused:null, pendingImage:null, actionFeedback:null, textReady:false, textPending:false, visionEnabled:false
    });
    try{
      await s.ctx.resume(); if(!valid(s))return;
      if (!textOnly) {
        if(!(await nativeRequest(s,'micPermission')))throw Error('需要麦克风权限才能语音通话，也可点左下角「仅用文字」对话');
        if(!valid(s))return;
      }
      const ticket=await window.PersonalHandoff.ticket((generation,claim)=>generation
        ? nativeRequest(s,'handoffTicket',String(generation),claim) : nativeRequest(s,'ticket'),
        ()=>valid(s),status=>show({status}));
      if(!valid(s))return;
      host?.setCall?.(true);
      s.stage='连接语音房间';show({status:'正在连接北京语音房间'});
      if(new URL(ticket.url).origin!==signalUrl || !ticket.token)throw Error('签票地址无效');
      room.on(E.TrackSubscribed,()=>syncOutput(s,workers(s)));
      room.on(E.TrackUnsubscribed,t=>{syncOutput(s,workers(s),t);refresh(s);});
      room.on(E.ParticipantAttributesChanged,()=>syncPeers(s));
      room.on(E.DataReceived,(...args)=>receive(s,...args));
      room.on(E.TranscriptionReceived,(items,p)=>transcript(s,items,p));
      room.on(E.ParticipantConnected,()=>syncPeers(s));
      room.on(E.ParticipantDisconnected,p=>{s.hellos.delete(p.sid);syncPeers(s);});
      room.on(E.Reconnecting,()=>{
        if (!valid(s)) return;
        ++s.reconnectAttempt;
        s.reconnecting=true;
        if(s.textPending?.privatePoint || s.textPending?.singleTurnImage){
          const image = s.textPending.singleTurnImage;
          clearTimeout(s.textPending.timer);markCompletedRequest(s,s.textPending.id);s.textPending=null;
          show({textPending:false,status:image ? '通话重连，请重新确认要发送的图片。' : '通话重连，本次位置已丢弃。'});
        }
        refresh(s);
      });
      room.on(E.Reconnected,async()=>{
        if (!valid(s) || !s.joined) return;
        const attempt=++s.reconnectAttempt;
        s.reconnecting=true;
        // A late restart can reuse the ticket's room name after the server deleted the room.
        // Verify the server-assigned room ID before retrying pending work.
        const [original,current]=await Promise.all([s.originalRoomSid,room.getSid().catch(()=>'')]);
        if (!valid(s) || s.reconnectAttempt!==attempt) return;
        if (!original || original!==current) {finish(s,'原通话已结束，请重新开启通话。');return;}
        s.reconnecting=false;
        syncPeers(s);
        // Scenario 16: resend in-flight text/write request with the EXACT SAME client_request_id.
        if (s.textPending?.frame && !s.textPending.cancelling && !s.completedRequestIds.has(s.textPending.id)) {
          const targetPeer = s.textPeer || s.peer;
          if (targetPeer) {
            s.textPending.peer = targetPeer;
            send(s, targetPeer, 'personal.v1.input', { ...s.textPending.frame, recipient: targetPeer.identity }).catch(() => {});
          }
        }
        refresh(s);
      });
      room.on(E.Disconnected,()=>{if(valid(s)&&s.joined){mark('transport_error');finish(s,'房间已断开，可以重新连接');}});
      try {
        await room.connect(ticket.url,ticket.token);
      } catch (e) {
        if (!valid(s) || !/peer|pc connection|ice|transport/i.test(String(e?.message))) throw e;
        show({status:'直连未接通，正在尝试北京中继'});
        await room.connect(ticket.url,ticket.token,{rtcConfig:{iceTransportPolicy:'relay'},peerConnectionTimeout:21000});
      }
      if(!valid(s)){await room.disconnect();return;}
      s.originalRoomSid=room.getSid().catch(()=>'');
      s.joined=true;s.connected=true;
      if (!textOnly) {
        s.stage='开启麦克风';show({status:'正在开启麦克风'});
        await room.localParticipant.setMicrophoneEnabled(true);
        if(!valid(s))return;
        host?.captureStarted?.(false);
        s.micEnabled=true; s.userMicMuted=false;
        startMicMeter(s);mark('mic_on');
      }
      s.playbackArmed=true;
      s.stage='打开回放';show({status:'已入房，正在打开回放'});
      await s.ctx.resume().catch(()=>{});
      if(!valid(s))return;
      syncPeers(s);
      if (!textOnly) {
        await room.startAudio?.().catch(()=>promptPlayback(s));
        if(!valid(s))return;
        ensureOutputPlaying(s, false);
      }
      s.poll=setInterval(()=>syncPeers(s),1200);
      s.deadline=setTimeout(()=>{if(valid(s)&&!s.ready&&!s.textPeer)finish(s,'小可接听超时，请重试');},22000);
    }catch(e){
      if(!valid(s))return;
      if(e?.message==='通话留在原设备'){finish(s,e.message);return;}
      mark('transport_error');finish(s, e?.message?.includes('凭据')?'设备凭据无效，请重新配对':/权限|超时|签票|已结束|交接|通话状态已变化/.test(e?.message||'')?e.message:(s.stage||'建立通话')+'失败'+connectionHint(e));}
  }
  async function suspendUserMic(s) {
    const publication = await s.room.localParticipant.setMicrophoneEnabled(false);
    // Muting the capture track alone can leave Opus transmitting silence.
    if (publication?.track) await publication.track.pauseUpstream();
  }
  async function enableUserMic(s) {
    const allowed = () => valid(s) && !s.paused && !s.userMicMuted;
    const publication = await s.room.localParticipant.setMicrophoneEnabled(true);
    if (allowed() && publication?.track?.isUpstreamPaused) await publication.track.resumeUpstream();
    if (allowed()) return true;
    if (valid(s)) await suspendUserMic(s);
    return false;
  }
  async function toggleMic() {
    const s = session;
    if (!s?.connected || s.changingMic) return;
    s.changingMic = true;
    try { await changeMic(s); } finally { s.changingMic = false; }
  }
  async function changeMic(s) {
    if (!s.userMicMuted) {
      s.userMicMuted = true;
      s.micEnabled = false;
      s.tapGatedMic = false;
      stopMicMeter(s);
      try {
        await suspendUserMic(s);
      } catch {
        if (valid(s)) finish(s, '未能关闭麦克风，通话已结束');
        return;
      }
      if (!valid(s)) return;
      mark('mic_off');
      show({ micMuted: true });
      refresh(s);
      return;
    }
    try {
      if (typeof host?.micPermission === 'function') {
        const granted = await nativeRequest(s, 'micPermission');
        if (!valid(s) || !granted) {
          show({ status: '未获得麦克风权限，可继续用文字对话' });
          return;
        }
      }
      s.userMicMuted = false;
      if (!s.paused) {
        if (!await enableUserMic(s)) return;
        host?.captureStarted?.(false);
        s.micEnabled = true;
        startMicMeter(s);
        mark('mic_on');
        ensureOutputPlaying(s, false);
      }
      show({ micMuted: false });
      refresh(s);
    } catch {
      if (valid(s)) {
        s.userMicMuted = true;
        try { await suspendUserMic(s); } catch { finish(s, '未能恢复麦克风，通话已结束'); return; }
        if (valid(s)) show({ micMuted: true, status: '麦克风开启失败，可继续用文字对话' });
      }
    }
  }
  function mute() {
    const s = session;
    if (!s) return;
    const muted = !model.muted;
    model.muted = muted;
    applyOutputVolume(s);
    const audio = s.output?.audio;
    if (muted) {
      clearPlaybackPrompt(s);
      s.audible = false;
      endSpeech(s);
      level(0);
    } else if (audio?.paused && !s.paused) {
      audio.play().catch(() => { if (s.output?.audio === audio) promptPlayback(s); });
    }
    show({muted});
    refresh(s);
  }
  async function interrupt(reason = 'user_barge'){
    const s=session;
    if(!s || s.reconnecting) return;
    if ((s.textPending?.frame || s.textPending?.singleTurnImage) && !s.textPending.cancelling) {
      await cancelText();
    }
    if(!s.peer || s.cancel) return;
    const seq=++s.seq;
    const cancelledList = [];
    if (s.turn !== null) cancelledList.push(s.turn);
    if (s.pendingTurn !== null && s.pendingTurn !== s.turn) cancelledList.push(s.pendingTurn);
    s.lastInterruptAudit = {
      mode: prefs.bargeMode,
      reason,
      at: Date.now(),
      turn: s.turn,
      segmentId: s.speech.lastId || '',
      captionText: model.reply || '',
      audioTimeSec: s.output?.audio?.currentTime || 0,
      createdUserTurn: false
    };
    const frame={
      type:'cancel', src:'android', lane:'L2', trace_id:s.trace, seq, ts_ms:Date.now(),
      payload:{ reason, barge_mode: prefs.bargeMode, confirmed: true, turn: s.turn, cancel_turn_ids: cancelledList }
    };
    // The user takes the turn now: stop unspoken captions, sources and the speech
    // expression immediately, before the worker acknowledgement arrives.
    s.letterManual=true; window.NightLetters?.interrupt();
    cancelActiveTurns(s);
    endSpeech(s); s.speaking=false; s.workerDone=false; s.speechActive=false; s.thinking=false;
    if (s.tapGatedMic && !s.userMicMuted && !s.paused) {
      s.tapGatedMic = false;
      void s.room.localParticipant.setMicrophoneEnabled(true).then(() => {
        if (valid(s) && s.connected && !s.paused && !s.userMicMuted) {
          host?.captureStarted?.(false);
          ensureOutputPlaying(s, false);
        }
      }).catch(() => {});
    }
    show({ sources: null });
    s.cancel={seq,timer:setTimeout(()=>{if(valid(s)&&s.cancel?.seq===seq){s.cancel=null;refresh(s);show({status:'打断未获确认，可以继续说话'});}},3500)};
    refresh(s);
    try{await send(s,s.peer,'control',frame);}catch{if(valid(s)&&s.cancel?.seq===seq){clearTimeout(s.cancel.timer);s.cancel=null;refresh(s);show({status:'打断发送失败'});}}
  }
  async function sendText(rawText, opts = {}) {
    const s = session;
    const peer = s?.textPeer || s?.peer;
    if (!s || !updateOnlineState() || !peer || s.textPending || s.reconnecting) return false;
    if (opts.approvedImageId && opts.approvedImageId !== s.pendingImage?.id) {
      show({ actionFeedback: { ok: false, text: '预览图片已更换，请确认后再发送' } });
      return false;
    }
    const text = String(rawText || '').trim();
    if(!s.pendingImage && window.NightReminderVoice && window.NightTools) {
      const response=window.NightReminderVoice.handle(text,opts.requestId||uid(),window.NightTools,false);
      if(response.handled){
        s.imageSelection = null;
        s.calendarVoice?.clear();
        show({mine:text,reply:response.text,sources:null,textPending:false});
        const input=document.getElementById('text-input');if(input)input.value='';
        window.dispatchEvent(new Event('night-reminders-change'));
        return true;
      }
    }
    if(!s.pendingImage && s.calendarVoice){
      const calendar=s.calendarVoice.handle(text,opts.requestId||uid());
      if(calendar.handled){
        s.imageSelection = null;
        show({mine:text,reply:calendar.text,sources:null,textPending:false});
        const input=document.getElementById('text-input');if(input)input.value='';
        return true;
      }
      s.calendarVoice.clear();
    }
    const pendingImg = s.pendingImage;
    // Immediately clear single-turn image so the NEXT turn can NEVER see it (Scenario 26).
    if (pendingImg) {
      s.pendingImage = null;
      show({ pendingImage: null });
    }
    let attachImg = pendingImg && opts.approvedImageId === pendingImg.id ? pendingImg : null;
    if (attachImg && (!['image/png','image/jpeg'].includes(attachImg.mime) || attachImg.base64.length > 560000)) {
      show({ actionFeedback: { ok: false, text: '请选择较小的 PNG 或 JPEG 截图' } });
      return false;
    }
    if (attachImg && !model.visionEnabled) {
      attachImg = null;
      show({ actionFeedback: { ok: false, text: '未配置视觉能力，已拦截图片上传（发送附件数为 0）' } });
      if (!text) return false;
    }
    const extraAttachment = !opts.mapPoint && typeof window.NightDocuments?.consumePendingAttachment === 'function'
      ? window.NightDocuments.consumePendingAttachment() : null;
    if (!text && !attachImg && !extraAttachment) return false;
    if (encode.encode(text).length > 4096) {
      show({ status: '这条消息太长，请缩短后发送' });
      return false;
    }
    const reqId = (typeof opts.requestId === 'string' && /^[a-f0-9]{16,64}$/i.test(opts.requestId)) ? opts.requestId : uid();
    if (s.completedRequestIds.has(reqId)) return false;
    const store = Boolean(opts.store);
    const frame = {
      type: 'text',
      id: reqId,
      client_request_id: reqId,
      recipient: peer.identity,
      text: text || '请描述这张图片的内容和位置',
      store,
      reply_audio: false
    };
    if(opts.mapPoint)frame.map_point=opts.mapPoint;
    if (extraAttachment && typeof extraAttachment === 'object') {
      frame.document_attachment = extraAttachment;
    }
    // An in-flight picker belongs to the draft that just left this device.
    s.imageSelection = null;
    const pending = s.textPending = {
      id: reqId, peer, text: frame.text, frame:opts.mapPoint || attachImg ? null : frame, privatePoint:!!opts.mapPoint, singleTurnImage:!!attachImg, cancelling: false,
      timer: setTimeout(() => {
        if (!valid(s) || s.textPending !== pending) return;
        send(s, peer, 'personal.v1.input', { type: 'cancel', id: reqId, recipient: peer.identity }).catch(() => {});
        s.textPending = null;
        show({ sources: null, textPending: false, status: '等待回复超时，请重试' });
        refresh(s);
      }, 35000)
    };
    // Clear previous turn reply & sources immediately (Scenario 06).
    show({ delivery:null, mine: frame.text, reply: '', sources: null, actionFeedback: null, textPending: true });
    const inputEl = document.getElementById('text-input');
    if (inputEl) inputEl.value = '';
    refresh(s);
    try {
      if (attachImg) {
        if (attachImg.base64.length <= MAX_INLINE_IMAGE_B64) {
          frame.attachment = {
            kind: 'image', id: attachImg.id, mime: attachImg.mime,
            width: attachImg.width || 0, height: attachImg.height || 0,
            data_base64: attachImg.base64
          };
        } else {
          const total = Math.ceil(attachImg.base64.length / IMAGE_CHUNK_SIZE);
          for (let i = 0; i < total; i++) {
            if (!valid(s) || s.textPending !== pending || pending.cancelling) return false;
            await send(s, peer, 'personal.v1.input', {
              type: 'image_chunk', id: reqId, recipient: peer.identity,
              attachment_id: attachImg.id, index: i, total,
              mime: attachImg.mime, width: attachImg.width || 0, height: attachImg.height || 0,
              chunk: attachImg.base64.slice(i * IMAGE_CHUNK_SIZE, (i + 1) * IMAGE_CHUNK_SIZE)
            });
          }
          frame.attachment_ref = {
            kind: 'image', id: attachImg.id, mime: attachImg.mime,
            width: attachImg.width || 0, height: attachImg.height || 0,
            total_chunks: total
          };
        }
        if (!valid(s) || s.textPending !== pending || pending.cancelling) return false;
        frame.image_approval = { request_id: reqId, image_id: attachImg.id };
      }
      await send(s, peer, 'personal.v1.input', frame);
      return true;
    } catch {
      if (valid(s) && s.textPending === pending) {
        clearTimeout(pending.timer);
        s.textPending = null;
        show({ textPending: false, sources: null, status: '消息发送失败，请重试' });
        refresh(s);
      }
      return false;
    }
  }
  async function cancelText() {
    const s = session;
    const req = s?.textPending;
    if (!req || req.cancelling) return;
    req.cancelling = true;
    refresh(s);
    try {
      await send(s, req.peer, 'personal.v1.input', { type: 'cancel', id: req.id, recipient: req.peer.identity });
    } catch { /* ignore */ }
    if (valid(s) && s.textPending === req) {
      clearTimeout(req.timer);
      s.textPending = null;
      markCompletedRequest(s, req.id);
      show({ textPending: false, sources: null, status: '已停止等待本次回复' });
      refresh(s);
    }
  }
  function setPendingImage(info) {
    const s = session;
    if (!s) return;
    if (!info || !info.dataUrl || !info.base64) {
      s.imageSelection = null;
      s.pendingImage = null;
      show({ pendingImage: null });
      return;
    }
    s.pendingImage = {
      id: info.id || uid(),
      mime: info.mime || 'image/jpeg',
      width: info.width || 0,
      height: info.height || 0,
      bytes: info.bytes || 0,
      dataUrl: info.dataUrl,
      base64: info.base64,
      label: info.label || (info.name ? info.name : '已选图片')
    };
    show({ pendingImage: s.pendingImage });
  }
  async function pickImage() {
    const s = session;
    if (!s) return;
    const selection = s.imageSelection = {};
    if (typeof host?.pickImage === 'function') {
      if (!await window.Voice.prepareDocumentPicker() || s.imageSelection !== selection) return;
      s.imagePickerOpen = selection;
      nativeRequest(s, 'pickImage').finally(() => {
        if (s.imagePickerOpen === selection) s.imagePickerOpen = null;
      }).then(res => {
        if (!valid(s) || s.imageSelection !== selection || !res || res.cancelled) return;
        if (res.error) {
          show({ actionFeedback: { ok: false, text: res.message || '图片选择失败，可继续文字提问' } });
          return;
        }
        const dataUrl = String(res.dataUrl || '');
        const comma = dataUrl.indexOf(',');
        const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : (res.base64 || '');
        setPendingImage({
          id: res.id || uid(),
          mime: res.mime || 'image/jpeg',
          width: res.width || 0,
          height: res.height || 0,
          bytes: res.bytes || base64.length,
          dataUrl,
          base64,
          label: (res.width && res.height) ? ('单张图 ' + res.width + '×' + res.height) : '已选单张图'
        });
      }).catch(() => {});
      return;
    }
    document.getElementById('image-file-input')?.click();
  }
  function handlePickedFile(file) {
    const s = session;
    if (!s || !file) return;
    const selection = s.imageSelection = {};
    const reader = new FileReader();
    reader.onload = () => {
      if (!valid(s) || s.imageSelection !== selection) return;
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const comma = dataUrl.indexOf(',');
      if (comma < 0) return;
      setPendingImage({
        id: uid(),
        name: file.name || '已选图片',
        mime: file.type || 'image/jpeg',
        bytes: file.size || 0,
        dataUrl,
        base64: dataUrl.slice(comma + 1),
        label: (file.name || '已选图片') + (file.size ? ' (' + Math.max(1, Math.round(file.size / 1024)) + ' KB)' : '')
      });
    };
    reader.readAsDataURL(file);
  }
  function pauseCallForAudioInterrupt(s, reason) {
    if (!valid(s) || !s.connected || (s.paused && !s.paused.resumeId)) return;
    const previous = s.paused;
    clearTimeout(previous?.timer);
    const turn = previous ? previous.turn : (s.speaking || s.speechActive || s.audible || !s.workerDone ? s.turn : null);
    const lastIdx = previous ? previous.lastConfirmedIdx : s.lastConfirmedIdx;
    const titles = {
      incoming_call: '来电中断，已停麦停播',
      headset_disconnected: '耳机已断开，已停麦停播',
      audio_focus_lost: '音频焦点被占用，已停麦停播',
      file_picker: '选择文件期间已暂停通话声音'
    };
    const pause = s.paused = {
      id: uid(), peerSid: s.peer?.sid, reason, turn, lastConfirmedIdx:lastIdx, resumeFromIdx:lastIdx+1,
      title: titles[reason] || '通话已暂停',
      hint: turn !== null ? '点恢复，从未播完的句子接着听' : '点恢复继续通话'
    };
    window.NightTouchSound?.stop();
    const audio = s.output?.audio;
    if (audio) {
      audio.muted = true;
      audio.volume = 0;
      audio.pause();
    }
    s.audible = false;
    s.speaking = false;
    s.speechActive = false;
    endSpeech(s);
    level(0);
    if (!s.userMicMuted && s.micEnabled) {
      s.micEnabled = false;
      stopMicMeter(s);
      s.pauseMic = suspendUserMic(s).catch(() => {
        if (valid(s)) finish(s, '中断时未能关闭麦克风，通话已结束');
      });
    }
    if (s.peer && turn !== null) {
      send(s, s.peer, 'personal.v1.input', {
        type:'playback_pause', id:pause.id, pause_id:pause.id, recipient:s.peer.identity,
        reason, turn, last_confirmed_idx:lastIdx, resume_from_idx:pause.resumeFromIdx
      }).catch(() => playbackUnavailable(s, pause));
    }
    show({ paused:pause });
    refresh(s);
  }
  function playbackUnavailable(s, pause) {
    if (!valid(s) || s.paused !== pause) return;
    clearTimeout(pause.timer);
    pause.unavailable = true;
    pause.resumeId = null;
    pause.hint = '这段回答无法接续。点恢复继续对话。';
    show({paused:pause});
  }
  function handlePlaybackStatus(s, peer, frame) {
    const pause = s.paused;
    if (!pause || peer.sid !== pause.peerSid || frame.pause_id !== pause.id || frame.turn !== pause.turn) return;
    if (frame.state === 'unavailable' && (frame.id === pause.id || frame.id === pause.resumeId)) {
      playbackUnavailable(s, pause);
      return;
    }
    if (frame.state !== 'resumed' || !pause.resumeId || frame.id !== pause.resumeId || pause.unavailable) return;
    if (!Number.isSafeInteger(frame.resume_from_idx) || frame.resume_from_idx < 0 || frame.resume_from_idx > pause.resumeFromIdx) {
      playbackUnavailable(s, pause);
      return;
    }
    s.resumeFilter = {turn:pause.turn, minIdx:frame.resume_from_idx};
    // Replay may resend a partial caption as a full sentence with the same segment id.
    for (const idx of s.parts.keys()) if (idx >= frame.resume_from_idx) s.parts.delete(idx);
    s.lastConfirmedIdx = frame.resume_from_idx - 1;
    void leaveAudioPause(s, pause);
  }
  async function leaveAudioPause(s, pause) {
    if (!valid(s) || s.paused !== pause) return;
    clearTimeout(pause.timer);
    s.paused = null;
    applyOutputVolume(s);
    const audio = s.output?.audio;
    if (audio && !model.muted) audio.play().catch(() => { if (s.output?.audio === audio && !s.paused) promptPlayback(s); });
    show({paused:null});
    refresh(s);
    await s.pauseMic;
    if (!valid(s) || s.paused || s.userMicMuted || !s.connected) return;
    try {
      if (await enableUserMic(s)) {
        host?.captureStarted?.(true);
        s.micEnabled = true;
        startMicMeter(s);
        syncTapMicGate(s);
        ensureOutputPlaying(s, false);
      }
    } catch {
      if (valid(s)) finish(s, '麦克风恢复失败，通话已结束');
    }
  }
  function resumePaused() {
    const s = session;
    const pause = s?.paused;
    if (!pause || pause.resumeId) return;
    void s.ctx.resume().catch(() => {});
    if (pause.turn === null || pause.unavailable || !s.peer || s.peer.sid !== pause.peerSid) {
      if (pause.turn !== null) {
        s.awaitFreshTurn = true;
        cancelActiveTurns(s, pause.turn);
      }
      void leaveAudioPause(s, pause);
      return;
    }
    pause.resumeId = uid();
    pause.hint = '正在恢复本轮播报…';
    show({paused:pause});
    pause.timer = setTimeout(() => playbackUnavailable(s, pause), 4000);
    send(s, s.peer, 'personal.v1.input', {
      type:'playback_resume', id:pause.resumeId, pause_id:pause.id, recipient:s.peer.identity,
      turn:pause.turn, last_confirmed_idx:pause.lastConfirmedIdx, resume_from_idx:pause.resumeFromIdx
    }).catch(() => playbackUnavailable(s, pause));
  }
  function onNativeAudioEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'route' && typeof ev.route === 'string') {
      const prevRoute = audioRoute.route;
      const lostHeadset = audioRoute.headsetConnected && ev.headsetConnected === false;
      audioRoute = { route: ev.route, headsetConnected: Boolean(ev.headsetConnected) };
      if (session && lostHeadset && (!session.paused || session.paused.resumeId)) {
        pauseCallForAudioInterrupt(session, 'headset_disconnected');
      } else if (session) {
        applyOutputVolume(session);
        if ((prevRoute === 'earpiece' || prevRoute === 'unknown') && ev.route === 'speaker') {
          ensureOutputPlaying(session, false);
        }
      }
      window.dispatchEvent(new Event('night-config-change'));
      return;
    }
    if (ev.type === 'interrupted' && session) {
      pauseCallForAudioInterrupt(session, String(ev.reason || 'audio_focus_lost'));
    }
  }
  function setBargeMode(mode, notifyWorker = true) {
    const next = mode === 'tap' ? 'tap' : 'natural';
    prefs.bargeMode = next;
    writeStorage(STORAGE_KEYS.bargeMode, next);
    show({ bargeMode: next });
    if (session) {
      syncTapMicGate(session);
      if (notifyWorker && session.peer) sendSessionConfig(session, session.peer);
    }
    window.dispatchEvent(new Event('night-config-change'));
  }
  function setNightMode(enabled, notifyWorker = true) {
    const next = Boolean(enabled);
    model.nightMode = next;
    show({ nightMode: next });
    if (session) {
      applyOutputVolume(session);
      if (notifyWorker && session.peer) sendSessionConfig(session, session.peer);
      refresh(session);
    }
    window.dispatchEvent(new Event('night-config-change'));
  }
  function setLockScreenCall(enabled) {
    const next = Boolean(enabled);
    prefs.lockScreenCall = next;
    writeStorage(STORAGE_KEYS.lockCall, next);
    if (typeof host?.setLockScreenCall === 'function') {
      try { host.setLockScreenCall(next); } catch { /* ignore */ }
    }
    show({ lockScreenCall: next });
    window.dispatchEvent(new Event('night-config-change'));
  }
  function setLargeText(enabled) {
    const next = Boolean(enabled);
    prefs.largeText = next;
    writeStorage(STORAGE_KEYS.largeText, next);
    document.getElementById('app')?.classList.toggle('large-text', next);
    window.dispatchEvent(new Event('night-config-change'));
  }
  function setDndQuiet(enabled) {
    const next = Boolean(enabled);
    prefs.dndQuiet = next;
    writeStorage(STORAGE_KEYS.dndQuiet, next);
    if (typeof host?.setDndQuiet === 'function') {
      try { host.setDndQuiet(next); } catch { /* ignore */ }
    }
    if (session?.peer) sendSessionConfig(session, session.peer);
    window.dispatchEvent(new Event('night-config-change'));
  }
  function setVolumeCap(routeKey, value) {
    if (routeKey !== 'speaker' && routeKey !== 'headset') return;
    prefs.volumeCaps[routeKey] = clampCap(value);
    writeStorage(STORAGE_KEYS.volCaps, JSON.stringify(prefs.volumeCaps));
    if (session) applyOutputVolume(session);
    window.dispatchEvent(new Event('night-config-change'));
  }
  function requestCalendarPermission() {
    if (typeof host?.calendarPermission !== 'function') return Promise.resolve(false);
    return nativeRequest(session || {}, 'calendarPermission').catch(() => false);
  }
  function updateOnlineState() {
    const online = isDeviceOnline();
    if (!online) {
      if (session) {
        mark('transport_error');
        finish(session, offlineStatus);
      }
      show({ offline: true, status: offlineStatus });
    } else if (model.offline) {
      show({ offline: false, status: '网络已恢复，可以开始通话或文字会话' });
    }
    return online;
  }
  window.addEventListener('online', updateOnlineState);
  window.addEventListener('offline', updateOnlineState);

  window.Voice={
    start,
    startText: () => start({ textOnly: true }),
    stop:()=>{
      if (!session) return;
      if (session.joined) window.PersonalHandoff.ended();
      finish(session);
    },
    mute,
    toggleMic,
    interrupt,
    sendText,
    cancelText,
    pickImage,
    handlePickedFile,
    clearPendingImage: () => setPendingImage(null),
    resumePaused,
    setBargeMode,
    setNightMode,
    setLockScreenCall,
    setLargeText,
    setDndQuiet,
    setVolumeCap,
    requestCalendarPermission,
    documentReady:()=>Boolean(documentPeer(session)),
    async prepareDocumentPicker(kind){
      const s=session;if(!s)return false;
      // A text-only session has no user microphone to resume. Keep the file
      // and its citations usable even when the Worker has published a silent track.
      if(kind==='pdf' && s.textOnlyStart && s.userMicMuted && !s.micEnabled && !s.audible && !s.speaking && !s.speechActive && !s.thinking && !s.textPending)return valid(s);
      try {
        if(!s.userMicMuted && s.micEnabled){await s.room.localParticipant.setMicrophoneEnabled(false);s.micEnabled=false;}
        if(s.output?.audio){s.output.audio.muted=true;s.output.audio.pause();}
        pauseCallForAudioInterrupt(s,'file_picker');show({micMuted:true});refresh(s);return valid(s);
      }catch{return false;}
    },
    registerOutputHandler(type, fn) {
      if (typeof type === 'string' && typeof fn === 'function') outputHandlers.set(type, fn);
    },
    sendInputFrame(body) {
      const s = session;
      const peer = documentPeer(s);
      if (!peer || !body || typeof body !== 'object') return Promise.resolve(false);
      return send(s, peer, 'personal.v1.input', { ...body, id: body.id || uid(), recipient: peer.identity }).then(() => true, () => false);
    },
    isOnline: isDeviceOnline,
    getConfig: () => ({
      bargeMode: prefs.bargeMode,
      nightMode: model.nightMode,
      lockScreenCall: prefs.lockScreenCall,
      largeText: prefs.largeText,
      dndQuiet: prefs.dndQuiet,
      volumeCaps: { ...prefs.volumeCaps },
      audioRoute: { ...audioRoute }
    }),
    audioSummary: () => {
      const routeNames = { speaker: '扬声器', wired: '有线耳机', bluetooth: '蓝牙耳机', earpiece: '听筒', unknown: '系统尚未确认' };
      const cap = audioRoute.route === 'speaker' ? prefs.volumeCaps.speaker : prefs.volumeCaps.headset;
      return '当前路由：' + (routeNames[audioRoute.route] || audioRoute.route)
        + ' · 上限 ' + Math.round(cap * 100) + '%'
        + (model.nightMode ? ' · 夜间低语 (-8.4 dB)' : ' · 标准声级');
    },
    debugState: () => ({
      active: Boolean(session),
      turn: session?.turn ?? null,
      lastConfirmedIdx: session?.lastConfirmedIdx ?? -1,
      cancelledTurns: session ? [...session.cancelledTurns] : [],
      cancelWatermarkTurn: session?.cancelWatermarkTurn ?? -1,
      turnTiming: session?.turnTiming ? { ...session.turnTiming } : null,
      timingHistory: session ? session.timingHistory.slice() : [],
      hotwordVersion: session?.hotwordVersion || '',
      suppressedBargeCount: session?.suppressedBargeCount || 0,
      lastInterruptAudit: session?.lastInterruptAudit || null,
      lastActionReceipt: session?.lastActionReceipt || null,
      effectiveVolume: session ? effectiveOutputVolume(session) : (model.nightMode ? NIGHT_GAIN : 1),
      paused: session?.paused || null,
      pendingImage: Boolean(session?.pendingImage),
      visionEnabled: model.visionEnabled
    }),
    pet(family) {
      const s = session;
      if (model.muted || (s && (!s.ready || model.phase !== 'listening' || s.retryPlayback || s.cancel || s.paused || s.micMeter?.voiceActive))) return;
      void window.NightTouchSound?.play(family,s?.ctx);
    },
    pair(key){
      if(session)return;
      const ok=!!host?.pair(String(key).trim());
      if(ok)mark('paired');
      show({paired:ok||!!host?.paired(),status:ok?'设备已配对':'凭据格式无效'});
      if(ok)pushSyncState(false,currentAccent(),true);
      return ok;
    },
    forget(){if(session)return;host?.forget();show({paired:!!host?.paired(),mine:'',reply:'',sources:null,status:'已解除本机配对'});},
    onTicket:settleNative,
    onPermission:settleNative,
    onCalendarPermission:settleNative,
    onImagePicked:settleNative,
    onApproxLocation:settleNative,
    async findNearby(category) {
      const s=session;
      if(!s||!s.deviceLocation)return '本通未启用私人定位地图，可口述公共地标。';
      if(s.textPending||s.pendingImage||!['咖啡店','药店','餐厅'].includes(category))return '请先完成当前操作。';
      try{
        const point=await nativeRequest(s,'approxLocation');
        if(!valid(s)||s.reconnecting||!s.deviceLocation||s.textPending)return '通话已变更，本次位置已丢弃。';
        if(!point||!Number.isFinite(point.lat)||!Number.isFinite(point.lon))return '未取得大致位置，可口述公共地标。';
        const ok=await sendText('附近还开门的'+category,{mapPoint:{lat:point.lat,lon:point.lon,category},store:false});
        return ok?'已提交本轮地图查询。':'未提交本轮位置。';
      }catch{return '未取得大致位置，可口述公共地标。';}
    },
    onNativeAudioEvent,
    onReminderUpdate(){ window.dispatchEvent(new Event('night-reminders-change')); },
    onAccentPick(hex){
      if(typeof hex!=='string')return;
      const norm=hex.trim().toUpperCase();
      if(!SYNC_HEX.test(norm))return;
      pushSyncState(true,norm,true);
    },
    onSyncAccent(hex){
      if(typeof hex!=='string')return;
      const norm=hex.trim().toUpperCase();
      if(!SYNC_HEX.test(norm))return;
      lastSync.accent=norm;
      window.NightView?.setAccent?.(norm,'remote');
    }
  };
  document.addEventListener('visibilitychange',()=>{if(document.hidden && session && !prefs.lockScreenCall && !window.NightDocuments?.isPicking() && !session.imagePickerOpen) finish(session);});
  window.addEventListener('pagehide',()=>{if(session) finish(session);});
  function setupService() {
    const get = id => document.getElementById(id);
    const app = get('app'), panel = get('service-panel'), home = get('ota-home'), maintenance = get('btn-service');
    const install = get('ota-install'), check = get('ota-check');
    const card = get('ota-card'), cardPrimary = get('ota-card-primary'), cardSecondary = get('ota-card-secondary');
    const cardSteps = get('ota-card-steps');
    const ACK_KEY = 'xiaoke.night.ota.ack.v1';
    const phases = {
      idle: '等待检查更新', checking: '正在检查更新', check_unavailable: '暂时无法检查更新', current: '已是最新版本', available: '发现新版本',
      downloading: '正在下载', verifying: '正在校验安装包', ready: '新版已就绪', wait_permission: '等待安装授权',
      preparing_install: '正在准备安装', pending_confirmation: '等待系统确认', installing: '系统正在安装',
      success: '升级成功', cancelled: '已取消安装', error: '更新未完成'
    };
    const DISMISSABLE = new Set(['available', 'ready', 'success', 'cancelled', 'error']);
    const QUIET = new Set(['idle', 'current', 'checking', 'check_unavailable']);
    const IN_FLIGHT_BUSY = new Set(['checking', 'verifying', 'preparing_install', 'pending_confirmation', 'installing']);
    const RETURN_GUIDE = '确认安装后，小可会短暂退出。完成后点桌面「小可 · 暗夜剧场」或通知栏「小可更新完成」回来。';
    let snapshot, timer, opener, pending = null, dismissed = '';
    let primaryAction = '', secondaryAction = '';

    function readAck() {
      try { return window.localStorage?.getItem(ACK_KEY) || ''; } catch { return ''; }
    }
    function writeAck(value) {
      try { window.localStorage?.setItem(ACK_KEY, value); } catch { /* Ignore restricted storage. */ }
    }
    function snapshotFromHost() {
      if (!host?.updateSnapshot) return null;
      try {
        const state = JSON.parse(host.updateSnapshot());
        return state && Object.prototype.hasOwnProperty.call(phases, state.state) ? state : null;
      } catch { return null; }
    }
    function setText(element, value) {
      if (element && element.textContent !== value) element.textContent = value;
    }
    function bytes(n) {
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KiB';
      return (n / 1048576).toFixed(1) + ' MiB';
    }
    const inCall = () => Boolean(session) || app.dataset.active === 'true';
    const hasAmount = value => Number.isSafeInteger(value) && value >= 0;
    function successKey(s) {
      return String(s.installedVersionCode || 0) + ':' + String(s.installedVersionName || '');
    }
    function dismissKey(s) {
      return [s.state, s.versionCode || 0, s.installedVersionCode || 0, s.updatedAt || 0].join(':');
    }
    function clearPending() {
      if (!pending) return;
      clearTimeout(pending.timer);
      pending = null;
    }
    function startPending(kind, mode, s) {
      clearPending();
      pending = {
        kind, mode,
        fromState: s?.state || '',
        fromUpdatedAt: s?.updatedAt || 0,
        timer: setTimeout(() => { pending = null; refresh(); }, 4500)
      };
    }
    function setBar(bar, determinatePercent) {
      if (!bar) return;
      if (determinatePercent === null) bar.removeAttribute('value');
      else bar.value = determinatePercent;
    }
    function renderSteps(stepMap) {
      if (!cardSteps) return;
      cardSteps.hidden = !stepMap;
      if (!stepMap) return;
      for (const item of cardSteps.children) {
        const key = item.getAttribute('data-step');
        const status = stepMap[key] || 'pending';
        item.dataset.status = status;
        if (status === 'active') item.setAttribute('aria-current', 'step');
        else item.removeAttribute('aria-current');
      }
    }
    function installNote(kind, call, canInstall, installPending) {
      const systemInstall = ['ready', 'wait_permission', 'preparing_install', 'pending_confirmation', 'installing'].includes(kind);
      if (call) {
        return canInstall || systemInstall || ['available', 'downloading', 'verifying', 'cancelled'].includes(kind)
          ? {tone: 'info', text: '通话中不会自动安装，挂断后可继续。'} : null;
      }
      if (!installPending && !systemInstall && !(canInstall && ['cancelled', 'error'].includes(kind))) return null;
      return {tone: ['wait_permission', 'pending_confirmation', 'cancelled'].includes(kind) ? 'warn' : 'info', text: RETURN_GUIDE};
    }
    function activityHint(kind, pendingState) {
      if (pendingState?.kind === 'install') {
        return pendingState.mode === 'permission' ? '正在打开系统授权设置，请稍候…' : '正在提交给系统安装器，请稍候，无需重复点击…';
      }
      if (pendingState?.kind === 'check') return '正在连接更新服务，请稍候…';
      if (kind === 'checking') return '正在检查服务器上的最新版本…';
      if (kind === 'verifying') return '正在核对文件完整性与官方签名…';
      if (kind === 'preparing_install') return '正在复核安装包并写入系统安装器…';
      if (kind === 'pending_confirmation') return '等待你在系统安装弹窗中确认…';
      if (kind === 'installing') return '系统正在替换安装包，请稍候…';
      return '';
    }
    function draw() {
      snapshot = snapshotFromHost();
      if (!panel.hidden) setText(get('diag-summary'), host?.diagnostics?.() || '暂无诊断记录');
      home.hidden = !snapshot;
      if (!snapshot) {
        clearPending();
        if (card) card.hidden = true;
        app.classList.remove('ota-card-visible');
        get('ota-transfer').hidden = true;
        get('ota-activity').hidden = true;
        get('ota-panel-spinner').hidden = true;
        get('ota-install-note').hidden = true;
        install.hidden = true;
        setText(get('ota-phase'), ''); setText(get('ota-version'), '');
        setText(get('ota-status'), host?.updateStatus?.() || '更新状态暂不可用');
        check.disabled = !host?.checkUpdate;
        return;
      }
      const s = snapshot, kind = s.state, call = inCall();
      if (pending && (call || s.state !== pending.fromState || (s.updatedAt || 0) !== pending.fromUpdatedAt)) {
        clearPending();
      }
      const installPending = pending?.kind === 'install' && !call;
      const checkPending = pending?.kind === 'check' && !call;
      const transferring = kind === 'downloading';
      const written = hasAmount(s.downloadedBytes) ? s.downloadedBytes : null;
      const total = hasAmount(s.totalBytes) && s.totalBytes > 0 ? s.totalBytes : null;
      // Only downloading may compute or display a percentage; install/verify stages never invent one.
      const percent = !transferring ? null
        : written !== null && total !== null ? Math.min(100, Math.floor(written * 100 / total))
        : Number.isInteger(s.percent) && s.percent >= 0 && s.percent <= 100 ? s.percent : null;
      const label = installPending ? (pending.mode === 'permission' ? '正在打开授权' : '正在准备安装') : phases[kind];
      const homeLabel = transferring && percent !== null ? '正在下载 ' + percent + '%'
        : transferring && written !== null ? '已下载 ' + bytes(written) : label;
      const busyVisual = transferring || IN_FLIGHT_BUSY.has(kind) || installPending || checkPending;

      setText(get('ota-home-text'), homeLabel);
      home.setAttribute('aria-label', '应用更新，' + homeLabel);
      home.dataset.busy = String(busyVisual);
      home.dataset.tone = installPending || checkPending ? 'active'
        : ['error', 'cancelled'].includes(kind) ? 'error'
        : ['wait_permission', 'pending_confirmation'].includes(kind) ? 'warn'
        : ['available', 'ready', 'success'].includes(kind) ? 'action'
        : ['idle', 'current'].includes(kind) ? 'quiet' : 'active';
      get('ota-home-progress').hidden = !transferring;
      get('ota-transfer').hidden = !transferring;
      if (transferring) {
        setBar(get('ota-home-progress'), percent);
        setBar(get('ota-progress'), percent);
        const amount = written !== null ? bytes(written) + (total ? ' / ' + bytes(total) : '') : '';
        setText(get('ota-bytes'), [percent === null ? '' : percent + '%', amount].filter(Boolean).join(' · '));
      }

      const panelBusy = !transferring && (IN_FLIGHT_BUSY.has(kind) || installPending || checkPending);
      get('ota-panel-spinner').hidden = !busyVisual;
      get('ota-activity').hidden = !panelBusy;
      if (panelBusy) {
        setBar(get('ota-activity-progress'), null);
        setText(get('ota-activity-text'), activityHint(kind, pending));
      }

      setText(get('ota-phase'), label);
      const detail = call && ['ready', 'wait_permission'].includes(kind) ? '通话结束后可继续安装。'
        : installPending ? activityHint(kind, pending)
        : String(s.message || '');
      setText(get('ota-status'), detail === label ? '' : detail);
      const installed = s.installedVersionName || (s.installedVersionCode > 0 ? String(s.installedVersionCode) : '');
      const target = s.versionName || (s.versionCode > 0 ? String(s.versionCode) : '');
      const versions = [];
      if (installed) versions.push('当前 ' + installed);
      if (target && s.versionCode > s.installedVersionCode) versions.push('新版 ' + target);
      const versionLine = versions.join('  →  ');
      setText(get('ota-version'), versionLine);

      const note = installNote(kind, call, Boolean(s.canInstall), installPending);
      const panelNote = get('ota-install-note');
      panelNote.hidden = !note;
      if (note) {
        panelNote.dataset.tone = note.tone;
        setText(panelNote, note.text);
      }

      const waiting = kind === 'wait_permission', retryInstall = ['cancelled', 'error'].includes(kind);
      install.hidden = !installPending && !s.canInstall && !(call && ['ready', 'wait_permission'].includes(kind));
      install.disabled = call || installPending || !s.canInstall;
      setText(install, installPending ? (pending.mode === 'permission' ? '正在打开授权…' : '正在准备安装…')
        : waiting ? '继续授权安装' : retryInstall ? '重试安装' : '安装新版');
      check.disabled = !host?.checkUpdate || !!s.busy || installPending || checkPending
        || (kind === 'error' && !s.canRetry)
        || ['pending_confirmation', 'installing', 'preparing_install'].includes(kind);
      setText(check, checkPending ? '正在连接…' : kind === 'available' ? '立即下载' : kind === 'error' && s.canRetry ? '重试更新' : '检查更新');

      // Home screen prominent Material-style update card (never steals calls, appearance picker, or service panel).
      const cardAllowed = Boolean(card) && !call && panel.hidden && !app.classList.contains('appearance-open')
        && (!QUIET.has(kind) || installPending)
        && !(DISMISSABLE.has(kind) && !installPending && dismissed === dismissKey(s))
        && !(kind === 'success' && readAck() === successKey(s));

      if (card) {
        card.hidden = !cardAllowed;
        app.classList.toggle('ota-card-visible', cardAllowed);
        if (cardAllowed) {
          let tone = 'active', title = label, body = String(s.message || '');
          let showProgress = false, progressValue = null, meta = '';
          let steps = null;
          let pText = '', pDisabled = false, sText = '';
          primaryAction = ''; secondaryAction = '';

          if (installPending) {
            tone = 'active';
            title = pending.mode === 'permission' ? '正在打开安装授权' : '正在启动安装';
            body = pending.mode === 'permission' ? '正在跳转系统设置，请稍候。' : '正在复核安装包并交由系统处理，请稍候，无需重复点击。';
            showProgress = true; progressValue = null; meta = '正在等待系统响应';
            steps = { download: 'done', verify: 'done', confirm: 'active', install: 'pending' };
            pText = pending.mode === 'permission' ? '正在打开授权…' : '正在准备安装…';
            pDisabled = true;
            sText = '查看详情'; secondaryAction = 'panel';
          } else if (kind === 'available') {
            tone = 'action'; title = '发现新版本';
            body = String(s.message || '新版本已发布，可先下载安装包，下载期间不影响使用。');
            pText = checkPending ? '正在连接…' : '立即下载';
            pDisabled = check.disabled;
            primaryAction = 'check';
            sText = '稍后'; secondaryAction = 'dismiss';
            if (checkPending) { showProgress = true; progressValue = null; meta = '正在连接更新服务'; }
          } else if (kind === 'downloading') {
            tone = 'active'; title = '正在下载更新';
            body = '下载完成后会请你确认安装，通话中不会自动中断。';
            showProgress = true; progressValue = percent;
            const amount = written !== null ? bytes(written) + (total ? ' / ' + bytes(total) : '') : '';
            meta = [percent === null ? '' : percent + '%', amount].filter(Boolean).join(' · ') || '正在获取安装包';
            steps = { download: 'active', verify: 'pending', confirm: 'pending', install: 'pending' };
            sText = '查看详情'; secondaryAction = 'panel';
          } else if (kind === 'verifying') {
            tone = 'active'; title = '正在校验安装包';
            body = String(s.message || '正在核对文件完整性与版本签名，请稍候。');
            showProgress = true; progressValue = null; meta = '正在核对签名与完整性';
            steps = { download: 'done', verify: 'active', confirm: 'pending', install: 'pending' };
            sText = '查看详情'; secondaryAction = 'panel';
          } else if (kind === 'ready') {
            tone = 'action'; title = '新版本已就绪';
            body = '';
            steps = { download: 'done', verify: 'done', confirm: 'pending', install: 'pending' };
            if (s.canInstall) { pText = '安装新版'; primaryAction = 'install'; }
            sText = '稍后'; secondaryAction = 'dismiss';
          } else if (kind === 'wait_permission') {
            tone = 'warn'; title = '等待安装授权';
            body = String(s.message || '请允许「小可 · 暗夜剧场」安装未知应用，返回后将继续安装。');
            steps = { download: 'done', verify: 'done', confirm: 'active', install: 'pending' };
            if (s.canInstall) { pText = '继续授权安装'; primaryAction = 'install'; }
            sText = '查看详情'; secondaryAction = 'panel';
          } else if (kind === 'preparing_install') {
            tone = 'active'; title = '正在准备安装';
            body = String(s.message || '正在复核安装包并写入系统安装器，请稍候，无需重复点击。');
            showProgress = true; progressValue = null; meta = '正在向系统安装器提交安装包';
            steps = { download: 'done', verify: 'done', confirm: 'active', install: 'pending' };
            pText = '准备中…'; pDisabled = true;
            sText = '查看详情'; secondaryAction = 'panel';
          } else if (kind === 'pending_confirmation') {
            tone = 'warn'; title = '等待系统确认';
            body = String(s.message || '请在系统弹出的安装窗口中点击「更新」或「安装」。');
            showProgress = true; progressValue = null; meta = '等待你在系统安装弹窗确认';
            steps = { download: 'done', verify: 'done', confirm: 'active', install: 'pending' };
            sText = '查看详情'; secondaryAction = 'panel';
          } else if (kind === 'installing') {
            tone = 'active'; title = '系统正在安装';
            body = String(s.message || '系统正在替换新版应用，这可能需要几秒钟。');
            showProgress = true; progressValue = null; meta = '系统正在完成安装';
            steps = { download: 'done', verify: 'done', confirm: 'done', install: 'active' };
            sText = '查看详情'; secondaryAction = 'panel';
          } else if (kind === 'success') {
            tone = 'success'; title = '升级成功';
            body = '小可已更新至 ' + (installed || '最新版本') + '。';
            pText = '知道了'; primaryAction = 'ack';
            sText = '查看详情'; secondaryAction = 'panel';
          } else if (kind === 'cancelled') {
            tone = 'warn'; title = '已取消安装';
            body = String(s.message || '安装包已保留在本地，无需重新下载，随时可再次安装。');
            if (s.canInstall) { pText = '重试安装'; primaryAction = 'install'; }
            sText = '收起'; secondaryAction = 'dismiss';
          } else if (kind === 'error') {
            tone = 'error'; title = '更新未完成';
            body = String(s.message || '更新过程遇到问题，可稍后重试。');
            if (s.canInstall) { pText = '重试安装'; primaryAction = 'install'; }
            else if (s.canRetry && host?.checkUpdate) { pText = checkPending ? '正在连接…' : '重试更新'; pDisabled = check.disabled; primaryAction = 'check'; }
            sText = '收起'; secondaryAction = 'dismiss';
            if (checkPending) { showProgress = true; progressValue = null; meta = '正在重新检查更新'; }
          }

          card.dataset.tone = tone;
          card.dataset.state = installPending ? 'preparing_install' : kind;
          card.setAttribute('aria-busy', String(busyVisual));
          setText(get('ota-card-version'), versionLine);
          get('ota-card-spinner').hidden = !busyVisual;
          setText(get('ota-card-title'), title);
          setText(get('ota-card-body'), body === title ? '' : body);

          get('ota-card-progress-wrap').hidden = !showProgress;
          if (showProgress) {
            setBar(get('ota-card-progress'), progressValue);
            setText(get('ota-card-meta'), meta);
          }
          renderSteps(steps);

          const cardNote = get('ota-card-note');
          cardNote.hidden = !note;
          if (note) setText(cardNote, note.text);

          cardPrimary.hidden = !pText;
          cardPrimary.disabled = pDisabled;
          if (pText) setText(cardPrimary, pText);
          cardSecondary.hidden = !sText;
          if (sText) setText(cardSecondary, sText);
          get('ota-card-actions').hidden = !pText && !sText;
        }
      }
    }
    function refresh() {
      clearTimeout(timer);
      if (document.hidden) return;
      draw();
      const fast = Boolean(pending) || ['checking', 'downloading', 'verifying', 'preparing_install', 'pending_confirmation', 'installing'].includes(snapshot?.state);
      timer = setTimeout(refresh, pending ? 200 : fast ? 350 : panel.hidden ? 2500 : 1100);
    }
    function openPanel(open, trigger) {
      if (open && panel.hidden) opener = trigger || maintenance;
      panel.hidden = !open;
      app.classList.toggle('service-open', open);
      for (const button of [home, maintenance]) button.setAttribute('aria-expanded', String(open));
      refresh();
    }
    function triggerCheck() {
      if (check.disabled || !host?.checkUpdate) return;
      const current = snapshotFromHost();
      startPending('check', current?.state === 'available' ? 'download' : 'check', current);
      host.checkUpdate();
      refresh();
    }
    function triggerInstall() {
      const current = snapshotFromHost();
      if (inCall() || !current?.canInstall || pending?.kind === 'install') {
        refresh();
        return;
      }
      const mode = current.state === 'wait_permission' || current.installPermission === false ? 'permission' : 'install';
      startPending('install', mode, current);
      refresh();
      host?.installUpdate?.();
    }
    home.onclick = () => openPanel(true, home);
    maintenance.onclick = () => openPanel(panel.hidden, maintenance);
    function close() {
      if (!panel.hidden) { openPanel(false); opener?.focus(); }
    }
    get('service-close').onclick = close;
    document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
    get('diag-send').onclick = () => { host?.syncDiagnostics?.(); refresh(); };
    check.onclick = triggerCheck;
    install.onclick = triggerInstall;
    if (cardPrimary) {
      cardPrimary.onclick = () => {
        if (primaryAction === 'install') triggerInstall();
        else if (primaryAction === 'check') triggerCheck();
        else if (primaryAction === 'ack' && snapshot) {
          dismissed = dismissKey(snapshot);
          writeAck(successKey(snapshot));
          draw();
          home.focus({ preventScroll: true });
        }
      };
    }
    if (cardSecondary) {
      cardSecondary.onclick = () => {
        if (secondaryAction === 'dismiss' && snapshot) {
          dismissed = dismissKey(snapshot);
          draw();
          home.focus({ preventScroll: true });
        } else if (secondaryAction === 'panel') {
          openPanel(true, home);
        }
      };
    }
    window.addEventListener('night-open-update', () => { if (!inCall()) openPanel(true); else refresh(); });
    window.addEventListener('night-ota-change', refresh);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) clearPending(); refresh(); });
    window.addEventListener('pageshow', () => { clearPending(); refresh(); });
    window.addEventListener('pagehide', () => clearTimeout(timer));
    let lastCall = inCall(), lastAppearance = app.classList.contains('appearance-open');
    new MutationObserver(() => {
      const nextCall = inCall(), nextAppearance = app.classList.contains('appearance-open');
      if (nextCall !== lastCall || nextAppearance !== lastAppearance) {
        lastCall = nextCall; lastAppearance = nextAppearance;
        if (nextCall) clearPending();
        refresh();
      }
    }).observe(app, { attributes: true, attributeFilter: ['data-active', 'class'] });
    refresh();
  }
  setupService();
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',()=>show({})); else show({});
})();
