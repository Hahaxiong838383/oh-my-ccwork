(function (global) {
  'use strict';

  var STORAGE_KEY = 'xiaoke.night.accent.v1';
  var DEFAULT_COLOR = '#4F7DF3';
  var MAX_STATUS_LEN = 96;

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function normalizeHex(raw) {
    if (typeof raw !== 'string') return null;
    var s = raw.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toUpperCase();
    if (/^#[0-9a-fA-F]{3}$/.test(s)) {
      return (
        '#' +
        s[1] + s[1] +
        s[2] + s[2] +
        s[3] + s[3]
      ).toUpperCase();
    }
    return null;
  }

  function hexToRgb(hex) {
    var clean = normalizeHex(hex) || DEFAULT_COLOR;
    var n = parseInt(clean.slice(1), 16);
    return {
      r: (n >> 16) & 255,
      g: (n >> 8) & 255,
      b: n & 255
    };
  }

  function readSavedColor() {
    try {
      var stored = global.localStorage && global.localStorage.getItem(STORAGE_KEY);
      return normalizeHex(stored);
    } catch (_) {
      return null;
    }
  }

  function saveColor(hex) {
    try {
      if (global.localStorage) {
        global.localStorage.setItem(STORAGE_KEY, hex);
      }
    } catch (_) {
      // Ignore storage restrictions inside private/restricted WebViews.
    }
  }

  function formatBoundedStatus(raw) {
    if (raw === null || raw === undefined) return '';
    var text = String(raw).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
    if (!text) return '';
    if (text.length > MAX_STATUS_LEN) {
      return text.slice(0, MAX_STATUS_LEN - 1) + '…';
    }
    return text;
  }

  function isErrorState(phase, statusText) {
    if (/^(error|failed|fail|fatal|denied|auth_error|unauthorized)$/.test(phase)) {
      return true;
    }
    if (phase.indexOf('err') !== -1 || phase.indexOf('fail') !== -1) {
      return true;
    }
    if (statusText && /(失败|错误|无效|异常|拒绝|超时|断开|error|failed|denied|invalid)/i.test(statusText)) {
      return true;
    }
    return false;
  }

  function isLiveReplyPhase(phase) {
    return (
      phase === 'speaking' ||
      phase === 'replying' ||
      phase === 'duplex' ||
      phase === 'thinking'
    );
  }

  // ================= DOM BINDING & PUBLIC API =================

  var appEl = document.getElementById('app');
  var canvasEl = document.getElementById('orb-canvas');
  var avatarWrapEl = document.getElementById('avatar-wrap');
  var statusBannerEl = document.getElementById('status-banner');
  var statusTextEl = document.getElementById('status-text');
  var subtitlesEl = document.getElementById('subtitles');
  var mineWrapEl = document.getElementById('mine-wrap');
  var mineTextEl = document.getElementById('mine-text');
  var replyWrapEl = document.getElementById('reply-wrap');
  var replyTextEl = document.getElementById('reply-text');
  var replyCursorEl = document.getElementById('reply-cursor');
  var replySourcesEl = document.getElementById('reply-sources');
  var dictionaryGlyphEl = document.getElementById('dictionary-glyph');
  var dictionaryCharEl = document.getElementById('dictionary-char');
  var dictionaryPartsEl = document.getElementById('dictionary-parts');
  var sourcesHeadingEl = document.getElementById('sources-heading');
  var sourcesListEl = document.getElementById('sources-list');
  var actionFeedbackEl = document.getElementById('action-feedback');
  var pauseBannerEl = document.getElementById('pause-banner');
  var pauseReasonEl = document.getElementById('pause-reason');
  var pauseHintEl = document.getElementById('pause-hint');
  var btnResumeCallEl = document.getElementById('btn-resume-call');
  var netBadgeEl = document.getElementById('net-badge');

  var panelPairEl = document.getElementById('panel-pair');
  var panelActiveEl = document.getElementById('panel-active');

  var pairFormEl = document.getElementById('pair-form');
  var pairInputEl = document.getElementById('pair-key');
  var btnCallEl = document.getElementById('btn-call');
  var btnTextStartEl = document.getElementById('btn-text-start');
  var btnMicEl = document.getElementById('btn-mic');
  var btnMuteEl = document.getElementById('btn-mute');
  var btnForgetEl = document.getElementById('btn-forget');
  var modeStripEl = document.getElementById('mode-strip');
  var btnBargeModeEl = document.getElementById('btn-barge-mode');
  var btnInterruptEl = document.getElementById('btn-interrupt');
  var btnNightModeEl = document.getElementById('btn-night-mode');
  var btnLockCallEl = document.getElementById('btn-lock-call');
  var imagePreviewEl = document.getElementById('image-preview');
  var imagePreviewThumbEl = document.getElementById('image-preview-thumb');
  var imagePreviewMetaEl = document.getElementById('image-preview-meta');
  var imagePreviewNoteEl = document.getElementById('image-preview-note');
  var btnImageClearEl = document.getElementById('btn-image-clear');
  var textComposeEl = document.getElementById('text-compose');
  var btnPickImageEl = document.getElementById('btn-pick-image');
  var imageFileInputEl = document.getElementById('image-file-input');
  var textInputEl = document.getElementById('text-input');
  var btnTextSendEl = document.getElementById('btn-text-send');
  var btnTextCancelEl = document.getElementById('btn-text-cancel');

  var btnPaletteEl = document.getElementById('btn-palette');
  var colorPopoverEl = document.getElementById('color-popover');
  var colorHexEl = document.getElementById('color-hex');
  var swatchEls = Array.prototype.slice.call(document.querySelectorAll('.swatch-dot'));

  var TOOL_LABELS = {
    search: '查询',
    weather: '天气',
    clock: '时间',
    quote: '行情',
    news: '资讯',
    calendar: '日程',
    reminder: '提醒',
    vision: '识图',
    search_cancel: '已取消查询'
  };

  var currentState = {
    phase: 'idle',
    mine: '',
    reply: '',
    status: '',
    muted: false,
    micMuted: false,
    paired: false,
    active: false,
    sources: null,
    bargeMode: 'natural',
    nightMode: false,
    lockScreenCall: false,
    canInterrupt: false,
    textPending: false,
    textReady: false,
    visionEnabled: true,
    pendingImage: null,
    paused: null,
    actionFeedback: null,
    offline: false
  };
  var lastSourcesSig = '';

  var savedColor = readSavedColor();
  var committedColor = savedColor || DEFAULT_COLOR;
  var explicitColor = Boolean(savedColor);
  var orb = canvasEl ? new global.NightSphere(canvasEl, committedColor) : null;
  var appearance = orb && global.NightAvatars ? global.NightAvatars.attach(orb) : null;
  var wheel = global.NightColorWheel.attach({
    preview: hex => paintColor(hex, true, true),
    commit: hex => selectColor(hex, true, true),
    cancel: () => { paintColor(committedColor, explicitColor, false); wheel.sync(committedColor); }
  });

  function paintColor(hex, explicit, dragging) {
    var rgb = hexToRgb(hex);
    document.documentElement.style.setProperty('--accent', hex);
    document.documentElement.style.setProperty('--accent-rgb', rgb.r + ', ' + rgb.g + ', ' + rgb.b);

    global.NightStardust?.setColor(hex);
    if (colorHexEl) {
      colorHexEl.textContent = hex;
    }
    for (var i = 0; i < swatchEls.length; i++) {
      var dot = swatchEls[i];
      var dotColor = (dot.getAttribute('data-color') || '').toUpperCase();
      dot.classList.toggle('is-active', dotColor === hex);
    }

    if (orb) {
      orb.customColor = explicit;
      orb.previewColor = dragging;
      orb.setColor(hex);
    }
  }

  function selectColor(hex, local, fromWheel) {
    // A remote echo of the initial accent must not replace a skin's own palette.
    explicitColor = local || explicitColor || hex !== DEFAULT_COLOR;
    committedColor = hex;
    if (explicitColor) saveColor(hex);
    if (!local && wheel.editing()) return;
    paintColor(hex, explicitColor, false);
    if (!fromWheel) wheel.sync(hex);
    if (local) callVoice('onAccentPick', hex);
  }

  function setPopoverOpen(open) {
    if (!colorPopoverEl || !btnPaletteEl) return;
    if (!open) wheel.close();
    if (appearance) appearance.setOpen(open);
    colorPopoverEl.hidden = !open;
    btnPaletteEl.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function callVoice(method) {
    var voice = global.Voice;
    if (!voice || typeof voice[method] !== 'function') return;
    var args = Array.prototype.slice.call(arguments, 1);
    return voice[method].apply(voice, args);
  }

  function scrollSubtitlesToEnd() {
    if (!subtitlesEl) return;
    subtitlesEl.scrollTop = subtitlesEl.scrollHeight;
  }

  function setCaption(el, text) {
    if (window.NightLetters) window.NightLetters.caption(el, text);
    else el.textContent = text;
  }

  function sanitizeSourceUrl(raw) {
    if (typeof raw !== 'string') return null;
    try {
      var url = new URL(raw.trim());
      if (url.protocol !== 'https:' || url.username || url.password) return null;
      return url;
    } catch (_) {
      return null;
    }
  }

  // The voice worker sends dictionary citations alongside the caption, in either order.
  function dictionarySourceChar(source) {
    var url = sanitizeSourceUrl(source && source.url);
    if (!url || typeof source.title !== 'string') return '';
    var match = /^(汉典|萌典) · (词条)?「(\p{Script=Han}{1,8})」（已核实：(.+)）$/u.exec(source.title);
    if (!match) return '';
    var endpoint = match[1] === '汉典' ? 'https://zdic.net/hans/' : 'https://www.moedict.tw/uni/';
    if (url.href !== endpoint + encodeURIComponent(match[3])) return '';
    if (!match[2]) return Array.from(match[3]).length === 1 ? match[3] : '';
    var reading = /^「([^」]+)」中的「(\p{Script=Han})」读音 /u.exec(match[4]);
    return reading && reading[1] === match[3] && match[3].includes(reading[2]) ? reading[2] : '';
  }

  function renderDictionaryGlyph(reply, metadata) {
    if (!dictionaryGlyphEl) return;
    var char = '', parts = '';
    if (reply && metadata && !metadata.document && (!metadata.tool || metadata.tool === 'hanzi_dict') && Array.isArray(metadata.sources)) {
      var chars = new Set(metadata.sources.map(dictionarySourceChar).filter(Boolean));
      if (chars.size === 1) {
        var target = chars.values().next().value;
        var decomposition = new RegExp(target + '（([^（）]{1,32})）', 'u').exec(reply);
        if (decomposition && decomposition[1].includes('＋')) {
          char = target;
          parts = '（' + decomposition[1] + '）';
        } else if (new RegExp('「' + target + '」(?:字|读|共|的|，)', 'u').test(reply)) {
          char = target;
        }
      }
    }
    dictionaryCharEl.textContent = char;
    dictionaryPartsEl.textContent = parts;
    dictionaryGlyphEl.hidden = !char;
  }

  function renderSources(metadata) {
    if (!replySourcesEl || !sourcesListEl || !sourcesHeadingEl) return false;
    var sig = metadata ? JSON.stringify(metadata) : '';
    if (sig === lastSourcesSig) return !replySourcesEl.hidden;
    lastSourcesSig = sig;
    sourcesListEl.textContent = '';
    if (!metadata || typeof metadata !== 'object') {
      replySourcesEl.hidden = true;
      return false;
    }
    var label = Object.prototype.hasOwnProperty.call(TOOL_LABELS, metadata.tool) ? TOOL_LABELS[metadata.tool] : '';
    var seen = new Set();
    if (metadata.document && global.NightDocuments?.citation(metadata.document,sourcesListEl)) label='文件';
    var rawItems = Array.isArray(metadata.sources) ? metadata.sources.slice(0, 5) : [];
    for (var i = 0; i < rawItems.length; i++) {
      var src = rawItems[i];
      var parsed = sanitizeSourceUrl(src && src.url);
      if (!parsed || seen.has(parsed.href)) continue;
      seen.add(parsed.href);
      var li = document.createElement('li');
      li.className = 'source-card';
      var link = document.createElement('a');
      link.className = 'source-link';
      link.href = parsed.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = typeof src.title === 'string' && src.title.trim() ? src.title.trim() : parsed.hostname;
      (function (href, sourceItem) {
        link.addEventListener('click', function (ev) {
          if (global.NightDocuments && typeof global.NightDocuments.openSource === 'function' && global.NightDocuments.openSource(sourceItem)) {
            ev.preventDefault();
            return;
          }
          if (global.NightHost && typeof global.NightHost.openSourceUrl === 'function') {
            ev.preventDefault();
            global.NightHost.openSourceUrl(href);
          }
        });
      })(parsed.href, src);
      li.appendChild(link);
      var metaParts = [];
      if (typeof src.event_date === 'string' && src.event_date.trim()) metaParts.push('事件 ' + src.event_date.trim());
      if (typeof src.sampled_at === 'string' && src.sampled_at.trim()) metaParts.push('采样 ' + src.sampled_at.trim());
      else if (typeof src.published_at === 'string' && src.published_at.trim()) metaParts.push('发布 ' + src.published_at.trim());
      else if (typeof src.date === 'string' && src.date.trim()) metaParts.push(src.date.trim());
      if (metaParts.length) {
        var meta = document.createElement('small');
        meta.className = 'source-meta';
        meta.textContent = metaParts.join(' · ');
        li.appendChild(meta);
      }
      sourcesListEl.appendChild(li);
    }
    if (!sourcesListEl.children.length && !label) {
      replySourcesEl.hidden = true;
      return false;
    }
    sourcesHeadingEl.textContent = sourcesListEl.children.length
      ? (label ? label + '来源' : '来源')
      : label;
    replySourcesEl.hidden = false;
    return true;
  }

  function applyStateToDom(prevState) {
    var s = currentState;

    if (appEl) {
      appEl.dataset.phase = s.phase;
      appEl.dataset.paired = s.paired ? 'true' : 'false';
      appEl.dataset.active = s.active ? 'true' : 'false';
      appEl.dataset.muted = s.muted ? 'true' : 'false';
      appEl.dataset.micMuted = s.micMuted ? 'true' : 'false';
      appEl.dataset.night = s.nightMode ? 'true' : 'false';
      appEl.dataset.bargeMode = s.bargeMode;
    }

    if (netBadgeEl) {
      netBadgeEl.hidden = !s.offline;
    }

    // Pairing / Start / Active panels
    if (panelPairEl) panelPairEl.hidden = s.paired;
    if (panelActiveEl) panelActiveEl.hidden = !s.paired;
    if (btnForgetEl) btnForgetEl.hidden = !s.paired;

    if (!prevState.paired && s.paired && pairInputEl) {
      pairInputEl.value = '';
      pairInputEl.blur();
    }

    // Bounded status / error banner (never fabricates text when empty)
    var boundedStatus = formatBoundedStatus(s.status);
    if (statusBannerEl && statusTextEl) {
      if (boundedStatus) {
        statusTextEl.textContent = boundedStatus;
        statusBannerEl.classList.toggle('is-error', isErrorState(s.phase, boundedStatus));
        statusBannerEl.hidden = false;
      } else {
        statusTextEl.textContent = '';
        statusBannerEl.classList.remove('is-error');
        statusBannerEl.hidden = true;
      }
    }

    // Pause / resume banner (Scenario 16)
    if (pauseBannerEl && pauseReasonEl && pauseHintEl) {
      if (s.paused && s.active) {
        pauseReasonEl.textContent = s.paused.title || '通话已暂停';
        pauseHintEl.textContent = s.paused.hint || '点右侧按钮恢复通话';
        pauseBannerEl.hidden = false;
      } else {
        pauseBannerEl.hidden = true;
      }
    }

    // Subtitles under avatar (strictly textContent)
    var subtitleChanged = false;
    if (mineWrapEl && mineTextEl) {
      if (s.mine) {
        if (mineTextEl.textContent !== s.mine) {
          setCaption(mineTextEl, s.mine);
          subtitleChanged = true;
        }
        mineWrapEl.hidden = false;
      } else {
        if (mineTextEl.textContent) setCaption(mineTextEl, '');
        mineWrapEl.hidden = true;
      }
    }

    if (replyWrapEl && replyTextEl) {
      if (s.reply) {
        if (replyTextEl.textContent !== s.reply) {
          setCaption(replyTextEl, s.reply);
          subtitleChanged = true;
        }
        replyWrapEl.hidden = false;
      } else {
        if (replyTextEl.textContent) setCaption(replyTextEl, '');
        replyWrapEl.hidden = true;
      }
    }

    var hasSources = renderSources(s.sources);
    renderDictionaryGlyph(s.reply, s.sources);
    if (actionFeedbackEl) {
      if (s.actionFeedback && s.actionFeedback.text) {
        actionFeedbackEl.textContent = s.actionFeedback.text;
        actionFeedbackEl.classList.toggle('is-error', s.actionFeedback.ok === false);
        actionFeedbackEl.hidden = false;
      } else {
        actionFeedbackEl.textContent = '';
        actionFeedbackEl.classList.remove('is-error');
        actionFeedbackEl.hidden = true;
      }
    }

    if (replyCursorEl) {
      replyCursorEl.hidden = !(s.reply && s.active && isLiveReplyPhase(s.phase));
    }

    if (subtitlesEl) {
      subtitlesEl.hidden = !(s.mine || s.reply || hasSources || (s.actionFeedback && s.actionFeedback.text));
    }

    if (subtitleChanged || hasSources) {
      scrollSubtitlesToEnd();
    }

    // Mode strip, image preview, and same-room text composer
    if (modeStripEl) modeStripEl.hidden = !s.active;
    if (btnBargeModeEl) {
      var isTap = s.bargeMode === 'tap';
      btnBargeModeEl.textContent = isTap ? '点按打断' : '自然插话';
      btnBargeModeEl.setAttribute('aria-pressed', String(isTap));
      btnBargeModeEl.setAttribute('aria-label', isTap ? '当前点按才打断，点此切换自然插话' : '当前自然插话，点此切换点按打断');
    }
    if (btnInterruptEl) {
      btnInterruptEl.disabled = !s.active || !s.canInterrupt;
    }
    if (btnNightModeEl) {
      btnNightModeEl.setAttribute('aria-pressed', String(Boolean(s.nightMode)));
    }
    if (btnLockCallEl) {
      btnLockCallEl.setAttribute('aria-pressed', String(Boolean(s.lockScreenCall)));
    }

    if (imagePreviewEl && imagePreviewThumbEl && imagePreviewMetaEl && imagePreviewNoteEl) {
      if (s.active && s.pendingImage) {
        if (imagePreviewThumbEl.src !== s.pendingImage.dataUrl) {
          imagePreviewThumbEl.src = s.pendingImage.dataUrl || '';
        }
        imagePreviewMetaEl.textContent = s.pendingImage.label || '已选单张图片';
        imagePreviewEl.dataset.imageId = s.pendingImage.id;
        imagePreviewNoteEl.textContent = !s.visionEnabled ? '当前未配置视觉能力，可继续发送文字'
          : !imagePreviewThumbEl.complete ? '正在载入预览…'
          : imagePreviewThumbEl.naturalWidth ? '点「发送图片」后，仅本轮可读取'
          : '无法预览，请移除后重新选图';
        imagePreviewEl.hidden = false;
      } else {
        delete imagePreviewEl.dataset.imageId;
        imagePreviewEl.hidden = true;
        if (imagePreviewThumbEl.getAttribute('src')) imagePreviewThumbEl.removeAttribute('src');
      }
    }

    if (textComposeEl) {
      textComposeEl.hidden = !s.active;
    }
    if (btnPickImageEl) {
      btnPickImageEl.disabled = !s.active || s.textPending;
      btnPickImageEl.setAttribute('aria-label', s.visionEnabled ? '选择单张图片' : '当前未配置视觉能力，选图仅预览不上传');
    }
    if (btnTextSendEl) {
      var sendsImage = Boolean(s.visionEnabled && s.pendingImage);
      btnTextSendEl.textContent = sendsImage ? '发送图片' : '发送';
      btnTextSendEl.disabled = !s.active || !s.textReady || s.textPending
        || (sendsImage && !(imagePreviewThumbEl?.complete && imagePreviewThumbEl.naturalWidth));
    }
    if (btnTextCancelEl) {
      btnTextCancelEl.hidden = !s.active || !s.textPending;
    }

    if (btnTextStartEl) {
      btnTextStartEl.hidden = s.active;
      btnTextStartEl.disabled = s.active;
    }
    if (btnMicEl) {
      btnMicEl.hidden = !s.active;
      btnMicEl.disabled = !s.active;
      btnMicEl.setAttribute('aria-pressed', String(Boolean(s.micMuted)));
      btnMicEl.setAttribute('aria-label', s.micMuted ? '开启麦克风' : '关闭麦克风');
    }
    if (btnCallEl) btnCallEl.setAttribute('aria-label', s.active ? (s.phase === 'connecting' ? '取消连接' : '挂断通话') : '开始通话');
    if (btnMuteEl) {
      btnMuteEl.disabled = !s.active;
      btnMuteEl.setAttribute('aria-label', s.muted ? '恢复小可播报' : '静音小可播报');
      btnMuteEl.setAttribute('aria-pressed', String(s.muted));
    }

    if (orb) {
      var facePhase = s.phase;
      if (s.phase === 'connecting' && /重连/.test(s.status)) facePhase = 'reconnecting';
      else if (s.phase === 'connecting' && /等待小可接听/.test(s.status)) facePhase = 'waiting';
      else if (/需要麦克风权限|请检查权限|设备凭据无效/.test(s.status)) facePhase = 'blocked';
      else if (isErrorState(s.phase, s.status)) facePhase = 'error';
      if (s.active !== prevState.active) appearance?.clearTears();
      orb.setState(facePhase, s.active, false);
    }
  }

  function render(state) {
    if (!state || typeof state !== 'object') {
      return;
    }

    var prev = {
      paired: currentState.paired,
      active: currentState.active
    };

    if ('phase' in state) {
      currentState.phase = state.phase === null || state.phase === undefined
        ? 'idle'
        : String(state.phase).trim().toLowerCase() || 'idle';
    }
    if ('delivery' in state) {
      var delivery = state.delivery;
      if (orb) orb.speechMotion = delivery?.motion || 'normal';
      var pair = delivery?.bilingual;
      var panel = document.getElementById('translation-pair');
      if (panel) {
        panel.hidden = !pair;
        document.getElementById('translation-source').textContent = pair?.source || '';
        document.getElementById('translation-target').textContent = pair?.translated || '';
      }
    }
    if ('mine' in state) {
      currentState.mine = state.mine === null || state.mine === undefined ? '' : String(state.mine);
    }
    if ('reply' in state) {
      currentState.reply = state.reply === null || state.reply === undefined ? '' : String(state.reply);
    }
    if ('status' in state) {
      currentState.status = state.status === null || state.status === undefined ? '' : String(state.status);
    }
    if ('muted' in state) {
      currentState.muted = Boolean(state.muted);
    }
    if ('micMuted' in state) {
      currentState.micMuted = Boolean(state.micMuted);
    }
    if ('paired' in state) {
      currentState.paired = Boolean(state.paired);
    }
    if ('active' in state) {
      currentState.active = Boolean(state.active);
    }
    if ('sources' in state) {
      currentState.sources = state.sources || null;
    }
    if ('bargeMode' in state) {
      currentState.bargeMode = state.bargeMode === 'tap' ? 'tap' : 'natural';
    }
    if ('nightMode' in state) {
      currentState.nightMode = Boolean(state.nightMode);
    }
    if ('lockScreenCall' in state) {
      currentState.lockScreenCall = Boolean(state.lockScreenCall);
    }
    if ('canInterrupt' in state) {
      currentState.canInterrupt = Boolean(state.canInterrupt);
    }
    if ('textPending' in state) {
      currentState.textPending = Boolean(state.textPending);
    }
    if ('textReady' in state) {
      currentState.textReady = Boolean(state.textReady);
    }
    if ('visionEnabled' in state) {
      currentState.visionEnabled = Boolean(state.visionEnabled);
    }
    if ('pendingImage' in state) {
      currentState.pendingImage = state.pendingImage || null;
    }
    if ('paused' in state) {
      currentState.paused = state.paused || null;
    }
    if ('actionFeedback' in state) {
      currentState.actionFeedback = state.actionFeedback || null;
    }
    if ('offline' in state) {
      currentState.offline = Boolean(state.offline);
    }

    if ('level' in state && state.level !== undefined) {
      if (orb) orb.setLevel(state.level);
    } else if (!currentState.active && prev.active && orb) {
      orb.setLevel(0);
    }

    applyStateToDom(prev);
  }

  function level(value) {
    if (orb) {
      orb.setLevel(value);
    }
  }

  const closeAppearance = () => {
    const tools = document.getElementById('tools-panel');
    if (tools && !tools.hidden) {
      document.getElementById('tools-close')?.click();
      return true;
    }
    if (!colorPopoverEl || colorPopoverEl.hidden) return false;
    setPopoverOpen(false);
    btnPaletteEl.focus({preventScroll: true});
    return true;
  };
  document.getElementById('appearance-done')?.addEventListener('click', closeAppearance);
  document.getElementById('pair-key')?.addEventListener('focus', () => setPopoverOpen(false));
  global.NightCloseAppearance = closeAppearance;
  // Wire UI Events
  if (btnPaletteEl) {
    btnPaletteEl.addEventListener('click', function (e) {
      e.stopPropagation();
      const open = colorPopoverEl && colorPopoverEl.hidden;
      const service = document.getElementById('service-panel');
      const tools = document.getElementById('tools-panel');
      // The maintenance close button also bubbles to our outside-click handler.
      if (open && service && !service.hidden) document.getElementById('service-close').click();
      if (open && tools && !tools.hidden) document.getElementById('tools-close').click();
      setPopoverOpen(open);
    });
  }

  if (colorPopoverEl) {
    colorPopoverEl.addEventListener('click', function (e) {
      e.stopPropagation();
    });
  }

  for (var i = 0; i < swatchEls.length; i++) {
    swatchEls[i].addEventListener('click', function () {
      var hex = this.getAttribute('data-color');
      selectColor(hex, true, false);
    });
  }

  document.addEventListener('click', function () {
    setPopoverOpen(false);
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      closeAppearance();
    }
  });

  if (avatarWrapEl) {
    avatarWrapEl.addEventListener('click', function () {
      setPopoverOpen(false);
    });
  }

  if (pairFormEl) {
    pairFormEl.addEventListener('submit', function (e) {
      e.preventDefault();
      var key = pairInputEl ? pairInputEl.value.trim() : '';
      if (!key) {
        if (pairInputEl) pairInputEl.focus();
        return;
      }
      callVoice('pair', key);
    });
  }

  if (btnCallEl) {
    btnCallEl.addEventListener('click', function () {
      setPopoverOpen(false);
      callVoice(currentState.active ? 'stop' : 'start');
    });
  }
  if (btnTextStartEl) {
    btnTextStartEl.addEventListener('click', function (event) {
      event.stopPropagation();
      setPopoverOpen(false);
      callVoice('startText');
    });
  }
  if (btnMicEl) {
    btnMicEl.addEventListener('click', function (event) {
      event.stopPropagation();
      callVoice('toggleMic');
    });
  }
  if (btnMuteEl) {
    btnMuteEl.addEventListener('click', function (event) {
      event.stopPropagation();
      callVoice('mute');
    });
  }
  if (btnBargeModeEl) {
    btnBargeModeEl.addEventListener('click', function (event) {
      event.stopPropagation();
      callVoice('setBargeMode', currentState.bargeMode === 'tap' ? 'natural' : 'tap');
    });
  }
  if (btnInterruptEl) {
    btnInterruptEl.addEventListener('click', function (event) {
      event.stopPropagation();
      callVoice('interrupt', 'tap_interrupt');
    });
  }
  if (btnNightModeEl) {
    btnNightModeEl.addEventListener('click', function (event) {
      event.stopPropagation();
      callVoice('setNightMode', !currentState.nightMode);
    });
  }
  if (btnLockCallEl) {
    btnLockCallEl.addEventListener('click', function (event) {
      event.stopPropagation();
      callVoice('setLockScreenCall', !currentState.lockScreenCall);
    });
  }
  if (btnResumeCallEl) {
    btnResumeCallEl.addEventListener('click', function (event) {
      event.stopPropagation();
      callVoice('resumePaused');
    });
  }
  if (btnPickImageEl) {
    btnPickImageEl.addEventListener('click', function (event) {
      event.stopPropagation();
      callVoice('pickImage');
    });
  }
  if (imageFileInputEl) {
    imageFileInputEl.addEventListener('change', function () {
      var file = imageFileInputEl.files && imageFileInputEl.files[0];
      imageFileInputEl.value = '';
      if (file) callVoice('handlePickedFile', file);
    });
  }
  if (btnImageClearEl) {
    btnImageClearEl.addEventListener('click', function (event) {
      event.stopPropagation();
      callVoice('clearPendingImage');
    });
  }
  if (imagePreviewThumbEl) {
    var updatePreview = function () { if (currentState.pendingImage) applyStateToDom(currentState); };
    imagePreviewThumbEl.addEventListener('load', updatePreview);
    imagePreviewThumbEl.addEventListener('error', updatePreview);
  }
  if (textComposeEl) {
    textComposeEl.addEventListener('submit', function (event) {
      event.preventDefault();
      var text = textInputEl ? textInputEl.value.trim() : '';
      if (!text && !currentState.pendingImage) return;
      if (btnTextSendEl.disabled) return;
      var imageId = currentState.visionEnabled && imagePreviewEl && !imagePreviewEl.hidden
        ? imagePreviewEl.dataset.imageId : undefined;
      callVoice('sendText', text, { approvedImageId: imageId, store: !imageId });
    });
  }
  if (btnTextCancelEl) {
    btnTextCancelEl.addEventListener('click', function (event) {
      event.stopPropagation();
      callVoice('cancelText');
    });
  }

  if (btnForgetEl) {
    btnForgetEl.addEventListener('click', function () {
      setPopoverOpen(false);
      callVoice('forget');
    });
  }

  // Keep the tools and update panels below every row when enlarged system text wraps the header.
  var topbarEl = appEl.querySelector('.topbar');
  if (topbarEl && typeof global.ResizeObserver === 'function') {
    new global.ResizeObserver(function () {
      appEl.style.setProperty('--topbar-bottom', (topbarEl.offsetTop + topbarEl.offsetHeight + 4) + 'px');
    }).observe(topbarEl);
  }

  // Resize & visibility lifecycle
  function handleResize() {
    if (orb) orb.resize();
  }

  global.addEventListener('resize', handleResize, { passive: true });
  if (typeof global.ResizeObserver === 'function' && avatarWrapEl) {
    var ro = new global.ResizeObserver(handleResize);
    ro.observe(avatarWrapEl);
  }

  document.addEventListener('visibilitychange', function () {
    if (!orb) return;
    if (document.hidden) {
      orb.stop();
    } else {
      orb.resize();
      orb.start();
    }
  });

  if (orb && global.NightOrbInput) global.NightOrbInput.bind(canvasEl, orb);

  // Initialize color, clean initial DOM, and animation loop
  paintColor(committedColor, explicitColor, false);
  wheel.sync(committedColor);
  applyStateToDom({ paired: false, active: false });
  if (orb && !document.hidden) {
    orb.start();
  }

  global.NightView = {
    render: render,
    level: level,
    stardustLevel: function () {
      if (!orb || !orb.active) return 0;
      if (orb.phase === 'speaking' || orb.phase === 'streaming') return currentState.muted ? 0 : orb.playback;
      return orb.phase === 'listening' ? orb.micTarget * .2 : 0;
    },
    avatarRequest: request => appearance?.voiceRequest(request),
    // Normalized silhouette of the currently drawn sphere, including breathing and head tilt.
    sphereBounds: function () {
      if (!orb || orb.skin || !orb.geometry || !orb.width || !orb.height) return null;
      const {cx, cy, rx, ry, cos, sin} = orb.geometry;
      return {x: cx/orb.width, y: cy/orb.height,
        rx: Math.hypot(rx*cos, ry*sin)/orb.width, ry: Math.hypot(rx*sin, ry*cos)/orb.height};
    },
    accent: function () {
      return committedColor;
    },
    setAccent: function (rawHex, source) {
      var hex = normalizeHex(rawHex);
      if (!hex) return false;
      selectColor(hex, source === 'local', false);
      return true;
    },
    speech: function (patch) {
      if (orb && orb.setSpeech) orb.setSpeech(patch);
    },
    micLevel: function (value) {
      if (orb) orb.micTarget = clamp(Number(value) || 0, 0, 1);
    }
  };
})(window);
