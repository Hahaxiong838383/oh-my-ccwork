'use strict';
(function (global) {
  const host = () => global.NightHost;
  const LOCAL_REMINDERS_KEY = 'xiaoke.night.reminders.fallback.v1';
  const RECEIPT_LABELS = {
    saved: '已保存',
    scheduled_local: '已排到本机',
    delivered: '已投递',
    snoozed: '已延后',
    cancelled: '已取消',
    acknowledged: '已确认',
    permission_denied: '通知权限未开',
    deferred_dnd: '勿扰延后'
  };

  function safeJsonParse(raw, fallback) {
    if (typeof raw !== 'string' || !raw) return fallback;
    try { return JSON.parse(raw); } catch (_) { return fallback; }
  }

  function loadFallbackReminders() {
    try {
      return safeJsonParse(global.localStorage?.getItem(LOCAL_REMINDERS_KEY), []);
    } catch (_) {
      return [];
    }
  }

  function saveFallbackReminders(items) {
    try {
      global.localStorage?.setItem(LOCAL_REMINDERS_KEY, JSON.stringify(items));
    } catch (_) { /* ignore */ }
  }

  function formatLocalTime(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
      }).format(new Date(ms));
    } catch (_) {
      return new Date(ms).toLocaleString();
    }
  }

  function localTz() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    } catch (_) {
      return 'Asia/Shanghai';
    }
  }

  function notificationStatus() {
    const h = host();
    return typeof h?.notificationPermissionStatus === 'function' ? safeJsonParse(h.notificationPermissionStatus(), {}) : null;
  }

  function reminderTimingNotice(status = notificationStatus()) {
    return status?.exactAlarm === false ? '精确闹钟未开启，系统可能延迟提醒。' : '';
  }

  function getReminders() {
    const h = host();
    if (h && typeof h.reminderList === 'function') {
      const parsed = safeJsonParse(h.reminderList(), null);
      if (Array.isArray(parsed)) return parsed;
    }
    return loadFallbackReminders();
  }

  function scheduleReminder(spec) {
    const h = host();
    if (h && typeof h.reminderSchedule === 'function') {
      return safeJsonParse(h.reminderSchedule(JSON.stringify(spec)), { ok: false, status: 'error', message: '本机提醒服务不可用' });
    }
    const items = loadFallbackReminders();
    const id = spec.id || ('rem_' + Date.now() + '_' + Math.random().toString(16).slice(2, 8));
    const now = Date.now();
    const triggerAt = spec.kind === 'countdown'
      ? now + Math.max(1, Number(spec.minutes) || 2) * 60000
      : (spec.triggerAtMs || now + 60000);
    const entry = {
      id,
      title: String(spec.title || '提醒').trim(),
      kind: spec.kind || 'countdown',
      minutes: spec.minutes || 0,
      weekday: spec.weekday || 0,
      time: spec.time || '',
      timeZone: spec.timeZone || localTz(),
      triggerAtMs: triggerAt,
      status: 'scheduled_local',
      updatedAt: now
    };
    const next = items.filter(x => x.id !== id);
    next.unshift(entry);
    saveFallbackReminders(next);
    return { ok: true, id, status: 'scheduled_local', triggerAtMs: triggerAt, item: entry };
  }

  function snoozeReminder(id, minutes) {
    const h = host();
    if (h && typeof h.reminderSnooze === 'function') {
      return safeJsonParse(h.reminderSnooze(String(id), Number(minutes) || 5), { ok: false });
    }
    const items = loadFallbackReminders();
    const target = items.find(x => x.id === id);
    if (!target) return { ok: false, message: '未找到该提醒' };
    target.status = 'snoozed';
    target.triggerAtMs = Date.now() + (Number(minutes) || 5) * 60000;
    target.updatedAt = Date.now();
    saveFallbackReminders(items);
    return { ok: true, id, status: 'snoozed', triggerAtMs: target.triggerAtMs };
  }

  function cancelReminder(id) {
    const h = host();
    if (h && typeof h.reminderCancel === 'function') {
      return safeJsonParse(h.reminderCancel(String(id)), { ok: false });
    }
    const items = loadFallbackReminders();
    const target = items.find(x => x.id === id);
    if (!target) return { ok: false, message: '未找到该提醒' };
    target.status = 'cancelled';
    target.updatedAt = Date.now();
    saveFallbackReminders(items);
    return { ok: true, id, status: 'cancelled' };
  }

  function ackReminder(id) {
    const h = host();
    if (h && typeof h.reminderAck === 'function') {
      return safeJsonParse(h.reminderAck(String(id)), { ok: false });
    }
    const items = loadFallbackReminders();
    const target = items.find(x => x.id === id);
    if (!target) return { ok: false, message: '未找到该提醒' };
    target.status = 'acknowledged';
    target.updatedAt = Date.now();
    saveFallbackReminders(items);
    return { ok: true, id, status: 'acknowledged' };
  }

  function handleSubscription(payload) {
    const h = host();
    if (h && typeof h.subscriptionEvent === 'function') {
      return safeJsonParse(h.subscriptionEvent(JSON.stringify(payload)), { ok: false });
    }
    return { ok: false, status: 'unsupported', message: '浏览器预览环境未接入本机通知订阅' };
  }

  function calendarOp(op, payload) {
    const h = host();
    const body = JSON.stringify(payload || {});
    if (op === 'list' && h && typeof h.calendarList === 'function') {
      return safeJsonParse(h.calendarList(), { ok: false, code: 'error', message: '无法读取日历列表' });
    }
    if (op === 'select' && h && typeof h.calendarSelect === 'function') {
      return safeJsonParse(h.calendarSelect(String(payload?.calendarId || '')), { ok: false, code: 'error' });
    }
    if (op === 'query' && h && typeof h.calendarQuery === 'function') {
      return safeJsonParse(h.calendarQuery(body), { ok: false, code: 'error' });
    }
    if (op === 'create' && h && typeof h.calendarCreate === 'function') {
      return safeJsonParse(h.calendarCreate(body), { ok: false, code: 'error' });
    }
    if (op === 'update' && h && typeof h.calendarUpdate === 'function') {
      return safeJsonParse(h.calendarUpdate(body), { ok: false, code: 'error' });
    }
    if (op === 'delete' && h && typeof h.calendarDelete === 'function') {
      return safeJsonParse(h.calendarDelete(body), { ok: false, code: 'error' });
    }
    return { ok: false, code: 'unavailable', message: '当前环境未挂载系统日历接口' };
  }

  function setupToolsPanel() {
    const get = id => document.getElementById(id);
    const panel = get('tools-panel');
    const trigger = get('btn-tools');
    const closeBtn = get('tools-close');
    if (!panel || !trigger) return;

    let clockTimer = 0;
    let renderedReminders;
    const calFeedback = get('calendar-feedback');

    function setClock() {
      const el = get('local-clock');
      if (!el) return;
      const now = new Date();
      try {
        const str = new Intl.DateTimeFormat('zh-CN', {
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
        }).format(now);
        el.textContent = str + ' (' + localTz() + ')';
      } catch (_) {
        el.textContent = now.toLocaleString();
      }
      const net = get('net-status-text');
      if (net) {
        const online = global.Voice?.isOnline ? global.Voice.isOnline() : navigator.onLine !== false;
        net.textContent = online ? '网络在线' : '本机离线（时钟与已排提醒可用）';
      }
      const route = get('audio-route-text');
      if (route && global.Voice?.audioSummary) {
        route.textContent = global.Voice.audioSummary();
      }
    }

    function syncControls() {
      const cfg = global.Voice?.getConfig?.();
      if (!cfg) return;
      const setCheck = (id, v) => { const el = get(id); if (el) el.checked = Boolean(v); };
      setCheck('opt-barge-tap', cfg.bargeMode === 'tap');
      setCheck('opt-night-whisper', cfg.nightMode);
      setCheck('opt-lock-call', cfg.lockScreenCall);
      setCheck('opt-large-text', cfg.largeText);
      setCheck('opt-dnd-quiet', cfg.dndQuiet);
      const sp = get('cap-speaker'), spVal = get('cap-speaker-val');
      if (sp) sp.value = String(Math.round((cfg.volumeCaps?.speaker ?? 1) * 100));
      if (spVal) spVal.textContent = Math.round((cfg.volumeCaps?.speaker ?? 1) * 100) + '%';
      const hs = get('cap-headset'), hsVal = get('cap-headset-val');
      if (hs) hs.value = String(Math.round((cfg.volumeCaps?.headset ?? 1) * 100));
      if (hsVal) hsVal.textContent = Math.round((cfg.volumeCaps?.headset ?? 1) * 100) + '%';
    }

    function renderReminders(onlyIfChanged = false) {
      const items = getReminders();
      const st = notificationStatus();
      const snapshot = JSON.stringify([items, st]);
      if (onlyIfChanged && renderedReminders === snapshot) return;
      renderedReminders = snapshot;
      const list = get('reminder-list');
      const permEl = get('reminder-perm-status');
      if (permEl) {
        if (st) {
          if (get('watch-private-release')) get('watch-private-release').checked = !!st.watchRelease;
          const notifications = st.granted
            ? (st.dndActive ? '通知已开启（当前系统勿扰模式）' : '系统通知已开启，支持锁屏/离线触发')
            : '系统通知权限未开启，排入本机前请先允许通知';
          const timing = reminderTimingNotice(st);
          permEl.textContent = timing ? notifications + '。' + timing : notifications;
        } else {
          permEl.textContent = '浏览器预览模式（本机调度模拟）';
        }
      }
      if (!list) return;
      list.textContent = '';
      if (!items.length) {
        const empty = document.createElement('li');
        empty.className = 'tools-meta';
        empty.textContent = '暂无已排入本机的提醒';
        list.appendChild(empty);
        return;
      }
      for (const item of items) {
        const li = document.createElement('li');
        li.className = 'tools-item';
        const head = document.createElement('div');
        head.className = 'tools-item-head';
        const title = document.createElement('span');
        title.className = 'tools-item-title';
        title.textContent = item.title || '提醒';
        const badge = document.createElement('span');
        badge.className = 'tools-badge';
        badge.dataset.state = item.status || 'saved';
        badge.textContent = RECEIPT_LABELS[item.status] || item.status || '已保存';
        head.append(title, badge);
        li.appendChild(head);

        const meta = document.createElement('span');
        meta.className = 'tools-meta';
        const when = item.triggerAtMs ? '触发：' + formatLocalTime(item.triggerAtMs) : '';
        const repeat = item.kind === 'weekly' && item.weekday ? ' · 每周' + ['','一','二','三','四','五','六','日'][item.weekday] + ' ' + (item.time || '') : '';
        meta.textContent = (when + repeat).trim() || (item.timeZone || localTz());
        li.appendChild(meta);

        if (item.status !== 'cancelled' && item.status !== 'acknowledged') {
          const actions = document.createElement('div');
          actions.className = 'tools-item-actions';
          const btnSnooze = document.createElement('button');
          btnSnooze.type = 'button';
          btnSnooze.textContent = '延后 5 分';
          btnSnooze.onclick = () => { snoozeReminder(item.id, 5); renderReminders(); };
          const btnAck = document.createElement('button');
          btnAck.type = 'button';
          btnAck.textContent = '知道了';
          btnAck.onclick = () => { ackReminder(item.id); renderReminders(); };
          const btnCancel = document.createElement('button');
          btnCancel.type = 'button';
          btnCancel.textContent = '取消';
          btnCancel.onclick = () => { cancelReminder(item.id); renderReminders(); };
          actions.append(btnSnooze, btnAck, btnCancel);
          li.appendChild(actions);
        }
        list.appendChild(li);
      }
    }

    function showCalendarFeedback(text, isError, suggestions) {
      if (!calFeedback) return;
      calFeedback.textContent = '';
      calFeedback.classList.toggle('is-error', Boolean(isError));
      const p = document.createElement('div');
      p.textContent = text;
      calFeedback.appendChild(p);
      if (Array.isArray(suggestions) && suggestions.length) {
        const wrap = document.createElement('div');
        wrap.className = 'tools-slots';
        for (const slot of suggestions) {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = formatLocalTime(slot.startMs) + ' (' + (slot.durationMinutes || 30) + '分)';
          b.onclick = () => {
            const startInput = get('cal-start');
            if (startInput && slot.startMs) {
              const d = new Date(slot.startMs);
              const pad = n => String(n).padStart(2, '0');
              startInput.value = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
                + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
            }
          };
          wrap.appendChild(b);
        }
        calFeedback.appendChild(wrap);
      }
      calFeedback.hidden = false;
    }

    function refreshCalendars() {
      const sel = get('calendar-select');
      const statusEl = get('calendar-perm-status');
      const res = calendarOp('list', {});
      if (!sel || !statusEl) return;
      sel.textContent = '';
      if (!res.ok) {
        statusEl.textContent = res.message || '尚未授权日历访问';
        return;
      }
      const cals = Array.isArray(res.calendars) ? res.calendars : [];
      if (!cals.length) {
        statusEl.textContent = '系统暂无可用日历账户';
        return;
      }
      if (Number(res.selectedCalendarId)<0) {
        const placeholder=document.createElement('option');
        placeholder.value='';placeholder.textContent='请选择私人日历';placeholder.selected=true;
        sel.appendChild(placeholder);
      }
      for (const c of cals) {
        const opt = document.createElement('option');
        opt.value = String(c.id);
        opt.textContent = (c.displayName || '日历') + (c.writable ? '（可读写）' : '（只读）');
        if (String(c.id) === String(res.selectedCalendarId)) opt.selected = true;
        sel.appendChild(opt);
      }
      statusEl.textContent = res.hasWritePermission
        ? '已授权读写系统日历，写入前会自动检测时段冲突'
        : '当前仅有读取权限（只读），无法创建或修改日程';
    }

    function setOpen(open) {
      if (open) {
        global.NightCloseAppearance?.();
        const svc = get('service-panel');
        if (svc && !svc.hidden) get('service-close')?.click();
      }
      panel.hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
      if (open) {
        setClock();
        syncControls();
        renderReminders();
        refreshCalendars();
        clearInterval(clockTimer);
        clockTimer = setInterval(() => {
          if (document.hidden) return;
          setClock();
          renderReminders(true);
        }, 1000);
      } else {
        clearInterval(clockTimer);
        clockTimer = 0;
      }
    }

    trigger.addEventListener('click', ev => {
      ev.stopPropagation();
      setOpen(panel.hidden);
    });
    closeBtn?.addEventListener('click', () => {
      setOpen(false);
      trigger.focus({ preventScroll: true });
    });
    panel.addEventListener('click', ev => ev.stopPropagation());

    get('map-once')?.addEventListener('click', async e=>{
      const button=e.currentTarget;
      button.disabled=true;
      try{get('map-status').textContent=await global.Voice.findNearby(get('map-category').value);}
      finally{button.disabled=false;}
    });
    get('watch-private-release')?.addEventListener('change', e => global.NightHost?.watchPrivateRelease?.(e.target.checked));
    get('opt-barge-tap')?.addEventListener('change', e => global.Voice?.setBargeMode?.(e.target.checked ? 'tap' : 'natural'));
    get('opt-night-whisper')?.addEventListener('change', e => global.Voice?.setNightMode?.(e.target.checked));
    get('opt-lock-call')?.addEventListener('change', e => global.Voice?.setLockScreenCall?.(e.target.checked));
    get('opt-large-text')?.addEventListener('change', e => global.Voice?.setLargeText?.(e.target.checked));
    get('opt-dnd-quiet')?.addEventListener('change', e => global.Voice?.setDndQuiet?.(e.target.checked));
    get('cap-speaker')?.addEventListener('input', e => {
      const v = Number(e.target.value) / 100;
      const out = get('cap-speaker-val');
      if (out) out.textContent = e.target.value + '%';
      global.Voice?.setVolumeCap?.('speaker', v);
    });
    get('cap-headset')?.addEventListener('input', e => {
      const v = Number(e.target.value) / 100;
      const out = get('cap-headset-val');
      if (out) out.textContent = e.target.value + '%';
      global.Voice?.setVolumeCap?.('headset', v);
    });

    const kindSel = get('reminder-kind');
    kindSel?.addEventListener('change', () => {
      const weekly = kindSel.value === 'weekly';
      if (get('reminder-minutes')) get('reminder-minutes').hidden = weekly;
      if (get('reminder-weekday')) get('reminder-weekday').hidden = !weekly;
      if (get('reminder-time')) get('reminder-time').hidden = !weekly;
    });

    get('reminder-form')?.addEventListener('submit', ev => {
      ev.preventDefault();
      const title = (get('reminder-title')?.value || '').trim() || '小可提醒';
      const kind = kindSel?.value || 'countdown';
      const spec = {
        title,
        kind,
        timeZone: localTz(),
        minutes: Number(get('reminder-minutes')?.value || 2),
        weekday: Number(get('reminder-weekday')?.value || 5),
        time: get('reminder-time')?.value || '20:00'
      };
      const res = scheduleReminder(spec);
      if (res.ok && get('reminder-title')) get('reminder-title').value = '';
      renderReminders();
      if (!res.ok && get('reminder-perm-status')) {
        get('reminder-perm-status').textContent = res.message || '排入本机提醒失败';
      }
    });

    get('btn-calendar-perm')?.addEventListener('click', async () => {
      if (global.Voice?.requestCalendarPermission) {
        await global.Voice.requestCalendarPermission();
      }
      refreshCalendars();
    });

    get('calendar-select')?.addEventListener('change', e => {
      calendarOp('select', { calendarId: e.target.value });
      refreshCalendars();
    });

    get('calendar-form')?.addEventListener('submit', ev => {
      ev.preventDefault();
      const title = (get('cal-title')?.value || '').trim();
      const startStr = get('cal-start')?.value || '';
      const durationMinutes = Math.max(5, Number(get('cal-duration')?.value || 30));
      const eventId = (get('cal-event-id')?.value || '').trim();
      if (!title || !startStr) {
        showCalendarFeedback('请填写日程标题与开始时间', true);
        return;
      }
      const startMs = Date.parse(startStr);
      if (!Number.isFinite(startMs)) {
        showCalendarFeedback('开始时间格式无效', true);
        return;
      }
      const payload = {
        eventId: eventId || undefined,
        title,
        startMs,
        endMs: startMs + durationMinutes * 60000,
        timeZone: localTz()
      };
      const res = calendarOp(eventId ? 'update' : 'create', payload);
      if (res.ok) {
        if (get('cal-event-id')) get('cal-event-id').value = String(res.eventId || '');
        showCalendarFeedback(
          (eventId ? '已更新日程' : '已创建日程') + ' #' + res.eventId + ' · '
            + formatLocalTime(res.startMs) + '（' + (res.durationMinutes || durationMinutes) + ' 分钟，' + (res.timeZone || localTz()) + '）',
          false
        );
      } else if (res.code === 'conflict') {
        showCalendarFeedback('目标时段已有日程冲突，未新增事件。可点选下方空闲时段：', true, res.suggestions);
      } else {
        showCalendarFeedback(res.message || '日程操作失败（' + (res.code || 'error') + '）', true);
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !panel.hidden) renderReminders();
    });
    global.addEventListener('night-reminders-change', () => { if (!panel.hidden) renderReminders(); });
    global.addEventListener('night-config-change', () => { if (!panel.hidden) syncControls(); });
  }

  global.NightTools = {
    getReminders,
    reminderTimingNotice,
    scheduleReminder,
    snoozeReminder,
    cancelReminder,
    ackReminder,
    handleSubscription,
    calendarOp,
    RECEIPT_LABELS
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setupToolsPanel);
  else setupToolsPanel();
})(window);
