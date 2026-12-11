/* Background letters detach from the deep rear field and surge forward in 3D perspective into foreground subtitle strokes. */
'use strict';
(() => {
  const canvas = document.getElementById('letter-field');
  const ctx = canvas ? canvas.getContext('2d') : null;
  if (!ctx) return;
  const frontCanvas = document.getElementById('letter-front');
  const frontCtx = frontCanvas ? frontCanvas.getContext('2d') : null;
  const app = document.getElementById('app');
  const face = document.getElementById('avatar-wrap');
  const skinMount = document.getElementById('avatar-engine');
  const subtitles = document.getElementById('subtitles');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const themes = [
    { name: 'orbit', light: [108, 221, 187], dark: [7, 24, 23] },
    { name: 'loom', light: [242, 179, 100], dark: [33, 23, 15] },
    { name: 'glass', light: [189, 161, 248], dark: [24, 20, 36] }
  ];
  const DEPTH = 1.18, SPLIT_Z = 0.42, P0 = 1 / (1 + DEPTH);
  const persp = z => 1 / (1 + DEPTH * (1 - z));
  const alphabet = 'abcdefghijklmnopqrstuvwxyz', columns = 20, rows = 36;
  const codes = '01' + alphabet;
  const pool = Array.from({ length: columns * rows }, (_, id) => ({
    id, col: Math.floor(id / rows), row: id % rows, returning: null,
    glyph: codes[(11 * (id % rows) + 9 * Math.floor(id / rows)) % codes.length], job: null
  }));
  const gatherers = pool.filter(p => p.id % 87 === 0 && alphabet.includes(p.glyph));
  gatherers.forEach((p, i) => { p.gatherIndex = i; });
  let gathering = 0;
  const jobs = new Set(), captions = new Map(), masks = new Map(), bag = [];
  let style = 0, previous = 0, turn = 0, active = false, changedAt = -1000;
  let frame = 0, lastFrame = 0, width = 1, height = 1, frontDirty = false;
  let flown = 0, touches = 0, cuts = 0;
  let frontFrames = 0, grownSamples = 0, shrunkSamples = 0, backConeSamples = 0;

  const mix = (a, b, t) => a + (b - a) * t;
  const clamp = n => Math.min(1, Math.max(0, n));
  const clampRange = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  const ease = n => { const t = clamp(n); return t * t * (3 - 2 * t); };
  const rgb = (a, b, t) => a.map((n, i) => Math.round(mix(n, b[i], t))).join(',');
  const rect = (el, origin) => {
    const r = el.getBoundingClientRect();
    return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
  };
  function parseRgb(color) {
    const m = typeof color === 'string' && color.match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    return m ? [+m[1], +m[2], +m[3]] : [244, 246, 250];
  }

  function drawStyle() {
    if (!bag.length) {
      bag.push(0, 1, 2);
      for (let i = 2; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [bag[i], bag[j]] = [bag[j], bag[i]]; }
      if (bag[0] === style && turn) { const j = 1 + Math.floor(Math.random() * 2); [bag[0], bag[j]] = [bag[j], bag[0]]; }
    }
    previous = style; style = bag.shift(); changedAt = performance.now(); turn++;
    app.dataset.letterStyle = themes[style].name;
  }

  function clearFront() {
    if (frontCtx && frontCanvas && frontDirty) {
      frontCtx.save();
      frontCtx.setTransform(1, 0, 0, 1, 0, 0);
      frontCtx.clearRect(0, 0, frontCanvas.width, frontCanvas.height);
      frontCtx.restore();
      frontDirty = false;
    }
  }

  function release(job, allowReturn) {
    const now = performance.now();
    for (const donor of job.donors) {
      donor.p.job = null;
      if (allowReturn && donor.last && (donor.lead || donor.p.id % 3 === 1)) {
        donor.p.returning = { from: donor.last, size: Math.min(12.5, Math.max(10, donor.peakSize * 0.76)), at: now };
      } else {
        donor.p.returning = null;
      }
    }
    jobs.delete(job);
  }

  function showImmediately() {
    for (const job of jobs) { job.el.classList.remove('letter-pending'); release(job, false); }
    for (const p of pool) p.returning = null;
    clearFront();
  }

  function beginCall() {
    if (active) return;
    active = true; turn = 0; bag.length = 0;
    frontFrames = 0; grownSamples = 0; shrunkSamples = 0; backConeSamples = 0;
    drawStyle(); wake();
  }
  function nextRound() { if (!active) return; showImmediately(); drawStyle(); wake(); }
  function interrupt() { if (active) { showImmediately(); cuts++; wake(); } }
  function endCall() { active = false; showImmediately(); wake(); }

  function slot(p, t) {
    const period = height + 22, speed = (p.col % 2 ? 1 : -1) * (12 + (p.col * 7) % 10);
    const y = ((p.row / rows * period + (p.col * 13) % 21 + t * .001 * speed) % period + period) % period;
    return { x: (p.col + .5) * width / columns, y: y - 11 };
  }

  // Sample only the skin's alpha. Its canvas can have a large transparent margin
  // (and a CSS transform), so its DOM rectangle is not the visible head.
  const probe = document.createElement('canvas');
  probe.width = probe.height = 56;
  const probeCtx = probe.getContext('2d', { willReadFrequently: true });
  let sampledSkin, ink, sampledAt = -Infinity;
  function skinInk(layer, t) {
    if (!probeCtx || (sampledSkin === layer && t - sampledAt < 250)) return ink;
    sampledSkin = layer; sampledAt = t; ink = null;
    const n = probe.width;
    probeCtx.clearRect(0, 0, n, n);
    probeCtx.drawImage(layer, 0, 0, n, n);
    const pixels = probeCtx.getImageData(0, 0, n, n).data;
    let left = n, top = n, right = -1, bottom = -1;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      if (pixels[(y * n + x) * 4 + 3] < 48) continue;
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    if (right >= left) ink = {
      x: (left + right + 1) / (2 * n) - .5, y: (top + bottom + 1) / (2 * n) - .5,
      rx: (right - left + 1) / (2 * n), ry: (bottom - top + 1) / (2 * n)
    };
    return ink;
  }

  function headBounds(orb, t) {
    const sphere = window.NightView?.sphereBounds();
    if (sphere) return { x: sphere.x * orb.w, y: sphere.y * orb.h, rx: sphere.rx * orb.w, ry: sphere.ry * orb.h };
    const origin = face.getBoundingClientRect();
    const boop = skinMount.querySelector('boop-face')?.shadowRoot;
    const shell = boop?.querySelector('.view-3d')?.shadowRoot?.querySelector('.wall > path') || boop?.querySelector('#head');
    const layer = skinMount.querySelector('canvas');
    if (layer && layer.width && layer.height && layer.clientWidth && layer.clientHeight) {
      const bounds = skinInk(layer, t);
      if (bounds) {
        const box = rect(layer, origin), css = getComputedStyle(layer).transform;
        const m = new DOMMatrix(css === 'none' ? undefined : css);
        const w = layer.clientWidth, h = layer.clientHeight;
        return {
          x: box.x + box.w / 2 + m.a * w * bounds.x + m.c * h * bounds.y,
          y: box.y + box.h / 2 + m.b * w * bounds.x + m.d * h * bounds.y,
          rx: Math.abs(m.a) * w * bounds.rx + Math.abs(m.c) * h * bounds.ry,
          ry: Math.abs(m.b) * w * bounds.rx + Math.abs(m.d) * h * bounds.ry
        };
      }
    }
    const box = rect(shell || skinMount, origin);
    return { x: box.x + box.w / 2, y: box.y + box.h / 2, rx: box.w / 2, ry: box.h / 2 };
  }

  function skinChanged() { sampledAt = -Infinity; wake(); }

  // Thinking still borrows characters from the scrolling field. They dissolve
  // into fine points on the silhouette, then return to their own column slots.
  function gatherTarget(index, head, box, clock) {
    const angle = (index + .37) * Math.PI * 2 / gatherers.length + clock * .00031;
    const radius = Math.min(box.w * .47, box.h * .44, Math.max(head.rx, head.ry) * 1.21);
    return { x: head.x + Math.cos(angle) * radius, y: head.y + Math.sin(angle) * radius * .92 };
  }

  function vanishPoint(orb, clip, targetY) {
    const vx = width * 0.5;
    const stageFloor = orb.w > 0 ? orb.y + orb.h + 10 : height * 0.44;
    const anchorY = typeof targetY === 'number' ? targetY - 24 : clip.y + Math.min(24, clip.h * 0.25);
    const vy = clampRange(Math.max(stageFloor, anchorY), height * 0.22, height * 0.88);
    return { x: vx, y: vy };
  }

  // Project a 3D back-to-front trajectory (z: 0 at rear matrix -> 1 at foreground subtitle plane).
  function project3D(donor, end, k, which, vanish) {
    const wx0 = (donor.start.x - vanish.x) / P0, wy0 = (donor.start.y - vanish.y) / P0;
    const wx1 = end.x - vanish.x, wy1 = end.y - vanish.y;
    let z, wx, wy;
    if (which === 1) {
      // Loom: lock onto perspective warp ray early in depth, then shoot straight forward along Z.
      z = 1 - Math.pow(1 - clamp(k), 2.15);
      wx = mix(wx0, wx1, ease(clamp(k / 0.62)));
      wy = mix(wy0, wy1, ease(clamp(k / 0.78)));
    } else if (which === 2) {
      // Glass: converge from deep field through a mid-depth focal waist, then bloom onto the foreground stroke.
      z = ease(k);
      const waist = Math.sin(z * Math.PI);
      const fx = (wx0 * 0.25 + wx1 * 0.75) * 0.76, fy = mix(wy0, wy1, 0.54) - 4;
      wx = mix(mix(wx0, wx1, z), fx, waist * 0.38);
      wy = mix(mix(wy0, wy1, z), fy, waist * 0.30);
    } else {
      // Orbit: helical 3D arc sweeping forward from the rear curtain into the foreground stroke.
      z = ease(k);
      const swirl = Math.sin(z * Math.PI) * 14;
      const theta = donor.angle + z * 1.95;
      wx = mix(wx0, wx1, z) + Math.cos(theta) * swirl;
      wy = mix(wy0, wy1, z) + Math.sin(theta) * swirl * 0.58;
    }
    const scale = persp(z);
    return {
      x: vanish.x + wx * scale,
      y: vanish.y + wy * scale,
      z,
      scale,
      prox: (scale - P0) / (1 - P0)
    };
  }

  function strokeSamples(ch) {
    if (masks.has(ch)) return masks.get(ch);
    const surface = document.createElement('canvas'); surface.width = surface.height = 64;
    const a = surface.getContext('2d', { willReadFrequently: true });
    a.font = '48px sans-serif'; a.textAlign = 'center'; a.textBaseline = 'middle'; a.fillText(ch, 32, 32);
    const data = a.getImageData(0, 0, 64, 64).data, dots = [];
    for (let y = 2; y < 62; y += 2) for (let x = 2; x < 62; x += 2) if (data[(64 * y + x) * 4 + 3] > 100) dots.push([(x - 32) / 48, (y - 32) / 48]);
    if (!dots.length) dots.push([0, 0]);
    if (masks.size >= 384) masks.delete(masks.keys().next().value);
    masks.set(ch, dots); return dots;
  }

  function caption(el, text) {
    const chars = Array.from(text), old = captions.get(el) || [];
    let kept = 0;
    while (el.dataset.letterTurn === String(turn) && kept < chars.length && kept < old.length && chars[kept] === old[kept].textContent && old[kept].parentNode === el) kept++;
    const discarded = new Set(old.slice(kept));
    for (const job of jobs) if (discarded.has(job.el)) release(job, false);
    for (const node of discarded) node.remove();
    if (!kept) { el.replaceChildren(); el.dataset.letterTurn = String(turn); el.parentElement.dataset.letterLayout = themes[style].name; }
    const nodes = old.slice(0, kept), fragment = document.createDocumentFragment(), now = performance.now();
    const cadence = Math.min(62, 410 / Math.max(1, chars.length - kept));
    for (let i = kept; i < chars.length; i++) {
      const span = document.createElement('span'); span.textContent = chars[i]; nodes.push(span); fragment.append(span);
      if (active && !document.hidden && !reduced.matches && chars[i].trim()) {
        span.className = 'letter-pending';
        jobs.add({ el: span, ch: chars[i], at: now + (i - kept) * cadence, donors: [], style, started: false });
      }
    }
    el.append(fragment); captions.set(el, nodes); wake();
  }

  function dotText(targetCtx, text, x, y, size, color) {
    targetCtx.fillStyle = color;
    targetCtx.font = size.toFixed(2) + 'px monospace';
    targetCtx.fillText(text, x, y);
  }

  function startFlight(job, t, target, orb, head, vanish) {
    const points = strokeSamples(job.ch);
    const backX = mix(vanish.x, target.x, P0), backY = mix(vanish.y, target.y, P0);
    const faceX = orb.x + head.x, faceY = orb.y + head.y - head.ry * 0.08;
    const eyeRx = Math.max(20, head.rx * 0.88), eyeRy = Math.max(20, head.ry * 0.78);
    const ranked = [], fallback = [];
    for (const p of pool) {
      if (p.job || p.returning) continue;
      const pos = slot(p, t);
      const dx = pos.x - backX, dy = pos.y - backY;
      const dist = Math.hypot(dx, dy * 1.12);
      fallback.push({ p, score: dist });
      if (p.id % 3 === 0) continue;
      if (pos.y < Math.min(48, height * 0.07) || pos.y > height - Math.min(68, height * 0.09)) continue;
      if (orb.w > 0 && Math.hypot((pos.x - faceX) / eyeRx, (pos.y - faceY) / eyeRy) < 1) continue;
      const spread = dist < 5 ? 12 : (dist > 130 ? (dist - 130) * 2.5 : 0);
      ranked.push({ p, score: dist + spread });
    }
    const candidates = ranked.length ? ranked : fallback;
    candidates.sort((a, b) => a.score - b.score);
    const chosen = candidates.slice(0, jobs.size > 28 ? 3 : 5);
    if (!chosen.length) return false;
    const targetRad = Math.hypot(target.x - vanish.x, target.y - vanish.y);
    chosen.forEach(({ p }, i) => {
      const lift = t + 58 + i * 11, duration = [375, 340, 415][job.style] + (p.id % 5) * 6;
      const start = slot(p, lift);
      const startRad = Math.hypot(start.x - vanish.x, start.y - vanish.y);
      if (startRad <= targetRad + 24) backConeSamples++;
      const donor = {
        p, lift, duration, start,
        point: points[Math.floor((i + .5) / chosen.length * points.length)],
        angle: (i / chosen.length) * Math.PI * 2 + (p.id % 7) * 0.43,
        lead: i === 0, launchSize: 9, peakSize: 9
      };
      p.job = job; job.donors.push(donor);
    });
    job.started = true; flown += chosen.length; return true;
  }

  function animate(t) {
    frame = 0; if (document.hidden) return;
    const minStep = jobs.size ? 15 : 30;
    if (t - lastFrame < minStep) { wake(); return; }
    const dt = Math.min(80, t - lastFrame);
    lastFrame = t;
    const origin = canvas.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 1.5);
    width = origin.width; height = origin.height;
    if (!width || !height) { wake(); return; }
    const w = Math.round(width * dpr), h = Math.round(height * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';

    let fx = 0, fy = 0, hasFront = false;
    if (frontCtx && frontCanvas) {
      const fRect = frontCanvas.getBoundingClientRect();
      if (fRect.width > 0 && fRect.height > 0) {
        const fw = Math.round(fRect.width * dpr), fh = Math.round(fRect.height * dpr);
        if (frontCanvas.width !== fw || frontCanvas.height !== fh) {
          frontCanvas.width = fw; frontCanvas.height = fh;
        }
        fx = fRect.left - origin.left; fy = fRect.top - origin.top;
        hasFront = true;
        if (jobs.size || frontDirty) {
          frontCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
          frontCtx.clearRect(0, 0, fRect.width, fRect.height);
          frontCtx.textAlign = 'center'; frontCtx.textBaseline = 'middle';
          frontDirty = false;
        }
      }
    }

    const blend = reduced.matches ? 1 : ease((t - changedAt) / 720);
    const lightRgb = [0, 1, 2].map(i => Math.round(mix(themes[previous].light[i], themes[style].light[i], blend)));
    const tint = lightRgb.join(',');
    ctx.fillStyle = 'rgb(' + rgb(themes[previous].dark, themes[style].dark, blend) + ')';
    ctx.fillRect(0, 0, width, height);

    const orb = rect(face, origin), clip = rect(subtitles, origin);
    const clock = reduced.matches ? 0 : t;
    const rearPaints = [], frontItems = [];
    const thinking = active && ['thinking', 'searching', 'waiting'].includes(app.dataset.phase);
    gathering = reduced.matches ? 0 : mix(gathering, thinking ? 1 : 0, 1 - Math.exp(-dt / 160));
    const head = headBounds(orb, t);
    const phase = app.dataset.phase;
    window.NightStardust?.draw(head, orb, dt / 1000, phase, app.dataset.avatar, window.NightView?.stardustLevel() || 0, reduced.matches);

    for (const job of jobs) {
      if (t < job.at) continue;
      const box = rect(job.el, origin);
      if (!box.w || box.y + box.h < clip.y || box.y > clip.y + clip.h || reduced.matches) {
        job.el.classList.remove('letter-pending'); release(job, false); continue;
      }
      const dest = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
      const vanish = vanishPoint(orb, clip, dest.y);
      if (!job.started && !startFlight(job, t, dest, orb, head, vanish)) continue;
      const textStyle = getComputedStyle(job.el), fontSize = parseFloat(textStyle.fontSize) || 18;
      const fgRgb = parseRgb(textStyle.color);
      const rearStart = rearPaints.length, frontStart = frontItems.length;
      let lastArrival = 0, sumK = 0;

      for (const d of job.donors) {
        const k = clamp((t - d.lift) / d.duration), home = slot(d.p, clock);
        const end = { x: dest.x + d.point[0] * fontSize * 0.72, y: dest.y + d.point[1] * fontSize * 0.72 };
        lastArrival = Math.max(lastArrival, d.lift + d.duration);

        if (t < d.lift) {
          const pre = ease((t - job.at) / Math.max(1, d.lift - job.at));
          d.last = home;
          rearPaints.push({
            z: 0, glyph: d.p.glyph, x: home.x, y: home.y,
            size: mix(9, 9.6, pre),
            color: 'rgba(' + tint + ',' + mix(.20, .54, pre).toFixed(3) + ')'
          });
          continue;
        }

        const pos = project3D(d, end, k, job.style, vanish);
        d.last = pos;
        sumK += k;
        // Near-large / far-small: monotonically grow from 9px background slot to foreground scale.
        const targetSize = Math.max(12.6, Math.min(20, fontSize * (d.lead ? 0.88 : 0.76)));
        const size = mix(d.launchSize, targetSize, pos.prox);
        d.peakSize = Math.max(d.peakSize, size);

        // Dissolve cleanly into the back of the materializing foreground character so near glyphs never clutter settled strokes.
        const fadeOut = k > 0.54 ? 1 - ease((k - 0.54) / 0.38) : 1;
        const alpha = mix(0.52, 0.88, ease(k / 0.45)) * fadeOut;
        const colorMix = ease((pos.prox - 0.32) / 0.68);
        const glyphColor = rgb(lightRgb, fgRgb, colorMix * 0.72);

        let streak = null;
        if (k > 0.06 && k < 0.82 && alpha > 0.05) {
          const prev = project3D(d, end, Math.max(0, k - 0.12), job.style, vanish);
          streak = { x0: prev.x, y0: prev.y, alpha: alpha * 0.30, width: Math.max(0.8, size * 0.085), rgb: glyphColor };
        }

        if (alpha > 0.025) {
          const item = { kind: 'glyph', z: pos.z * 0.86, glyph: d.p.glyph, x: pos.x, y: pos.y, size, color: 'rgba(' + glyphColor + ',' + alpha.toFixed(3) + ')', streak };
          if (hasFront && pos.z >= SPLIT_Z) frontItems.push(item);
          else rearPaints.push(item);
        }

        if (k === 1 && !d.arrived) {
          d.arrived = true; touches++;
          if (d.peakSize > d.launchSize + 2) grownSamples++;
          else shrunkSamples++;
        }
      }

      const meanK = job.donors.length ? sumK / job.donors.length : 0;
      if (meanK > 0.20 && t < lastArrival + 68) {
        const settle = t > lastArrival ? ease((t - lastArrival) / 56) : 0;
        const emerge = clamp(Math.max(ease((meanK - 0.20) / 0.76), settle));
        const charZ = mix(0.24, 1.0, emerge);
        const charScale = mix(0.44, 1.0, (persp(charZ) - P0) / (1 - P0));
        const cx = vanish.x + (dest.x - vanish.x) * charScale;
        const cy = vanish.y + (dest.y - vanish.y) * charScale;
        const tintMix = ease((emerge - 0.14) / 0.70);
        const charRgb = rgb(lightRgb, fgRgb, tintMix);
        const charAlpha = clamp(mix(0.12, 1.0, ease(emerge)));
        const charItem = {
          kind: 'char', z: 0.45 + emerge * 0.55,
          ch: job.ch, x: cx, y: cy, scale: charScale,
          font: textStyle.fontWeight + ' ' + textStyle.fontSize + ' ' + textStyle.fontFamily,
          color: 'rgba(' + charRgb + ',' + charAlpha.toFixed(3) + ')',
          glow: emerge < 0.90 ? 'rgba(' + tint + ',' + ((1 - emerge) * 0.52).toFixed(3) + ')' : 'rgba(0,0,0,0.65)',
          blur: emerge < 0.90 ? mix(12, 5, emerge) : 16
        };
        if (hasFront && charZ >= SPLIT_Z * 0.85) frontItems.push(charItem);
        else rearPaints.push(charItem);
      }

      if (t >= lastArrival + 68) {
        rearPaints.length = rearStart;
        frontItems.length = frontStart;
        job.el.classList.remove('letter-pending');
        release(job, true);
      }
    }

    ctx.font = '9px monospace';
    for (const p of pool) {
      if (p.job) continue;
      const home = slot(p, clock);
      if (p.returning) {
        const k = ease((t - p.returning.at) / 300), from = p.returning.from;
        if (k >= 1) p.returning = null;
        else {
          // Recede from foreground scale back down into the 9px rear matrix slot.
          dotText(ctx, p.glyph, mix(from.x, home.x, k), mix(from.y, home.y, k),
            mix(p.returning.size, 9, k), 'rgba(' + tint + ',' + mix(.34, .16, k).toFixed(3) + ')');
          continue;
        }
      }
      if (gathering > .01 && p.gatherIndex !== undefined) {
        const target = gatherTarget(p.gatherIndex, head, orb, clock);
        const x = mix(home.x, orb.x + target.x, gathering), y = mix(home.y, orb.y + target.y, gathering);
        const dust = ease((gathering - .56) / .44), alpha = mix(.18, .54, gathering);
        if (dust < .995) dotText(ctx, p.glyph, x, y, mix(9, 2, dust), 'rgba(' + tint + ',' + alpha * (1 - dust) + ')');
        if (dust > 0) {
          ctx.fillStyle = 'rgba(' + tint + ',' + alpha * dust + ')';
          ctx.fillRect(x - .6, y - .6, 1.2, 1.2);
        }
      } else {
        dotText(ctx, p.glyph, home.x, home.y, 9, 'rgba(' + tint + ',' + (p.row % 3 === 0 ? .23 : .15) + ')');
      }
    }

    function paintItem(targetCtx, item, ox, oy) {
      if (item.kind === 'char') {
        targetCtx.save();
        targetCtx.translate(item.x - ox, item.y - oy);
        targetCtx.scale(item.scale, item.scale);
        targetCtx.font = item.font;
        targetCtx.shadowColor = item.glow;
        targetCtx.shadowBlur = item.blur;
        targetCtx.fillStyle = item.color;
        targetCtx.fillText(item.ch, 0, 0);
        targetCtx.restore();
        return;
      }
      if (item.streak) {
        targetCtx.strokeStyle = 'rgba(' + item.streak.rgb + ',' + item.streak.alpha.toFixed(3) + ')';
        targetCtx.lineWidth = item.streak.width;
        targetCtx.beginPath();
        targetCtx.moveTo(item.streak.x0 - ox, item.streak.y0 - oy);
        targetCtx.lineTo(item.x - ox, item.y - oy);
        targetCtx.stroke();
      }
      dotText(targetCtx, item.glyph, item.x - ox, item.y - oy, item.size, item.color);
    }

    rearPaints.sort((a, b) => (a.z || 0) - (b.z || 0));
    for (const v of rearPaints) paintItem(ctx, v, 0, 0);

    if (hasFront && frontItems.length) {
      frontDirty = true;
      frontFrames++;
      frontItems.sort((a, b) => a.z - b.z);
      for (const item of frontItems) paintItem(frontCtx, item, fx, fy);
    } else if (!hasFront && frontItems.length) {
      frontItems.sort((a, b) => a.z - b.z);
      for (const item of frontItems) paintItem(ctx, item, 0, 0);
    }

    if (!reduced.matches || blend < 1) wake();
  }

  function wake() { if (!frame && !document.hidden) frame = requestAnimationFrame(animate); }
  document.addEventListener('visibilitychange', () => { if (document.hidden) { cancelAnimationFrame(frame); frame = 0; showImmediately(); } else wake(); });
  reduced.addEventListener('change', () => { if (reduced.matches) showImmediately(); wake(); });
  new ResizeObserver(wake).observe(face);
  new MutationObserver(skinChanged).observe(skinMount, { childList: true, subtree: true });
  new MutationObserver(wake).observe(app, { attributes: true, attributeFilter: ['data-avatar', 'data-phase'] });
  window.addEventListener('resize', wake);
  window.NightLetters = {
    refresh: wake, beginCall, nextRound, interrupt, endCall, caption,
    snapshot: () => ({
      round: turn, style: themes[style].name, flown, landed: touches, interrupts: cuts,
      frontFrames, grownSamples, shrunkSamples, backConeSamples
    })
  };
  wake();
})();
