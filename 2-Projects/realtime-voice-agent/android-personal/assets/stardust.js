/* Breathing stardust. The two transparent canvases share a clock with the caption field. */
'use strict';
(() => {
  const back = document.getElementById('stardust-back').getContext('2d');
  const front = document.getElementById('stardust-front').getContext('2d');
  if (!back || !front) return;

  const tau = 2 * Math.PI;
  const clamp = value => Math.min(1, Math.max(0, value));
  function smooth(low, high, value) {
    const k = clamp((value - low) / (high - low));
    return k * k * (3 - 2 * k);
  }

  // Stable seeds let sparseness and bright folds travel together during a turn.
  let seed = 72606477;
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  function normal() {
    return Math.sqrt(-2 * Math.log(Math.max(.0001, random()))) * Math.cos(tau * random());
  }
  const grains = Array.from({length:4100}, () => {
    const group = random(), longitude = tau * random(), scattered = group < .42;
    const lane = random() < .63 ? 1 : -1;
    const latitude = scattered ? Math.asin(2 * random() - 1) : normal() * (group < .82 ? .12 : .044);
    const phase = tau * random(), tint = random();
    return {longitude, latitude, lane, scattered, phase, color:tint > .92 ? 3 : tint > .53 ? 2 : tint > .18 ? 1 : 0,
      light:.38 + .62 * random(), size:random() ** 3,
      radius:.985 + .014 * normal() - (random() < .09 ? .07 * random() : 0)};
  });

  function glow(ctx, x, y, radius, rgb, strength) {
    const brush = ctx.createRadialGradient(x,y,0,x,y,radius);
    for (const [stop, fade] of [[0,1],[.3,.42],[.7,.06],[1,0]]) {
      brush.addColorStop(stop,'rgba('+rgb+','+strength*fade+')');
    }
    ctx.fillStyle = brush;
    ctx.fillRect(x-radius,y-radius,2*radius,2*radius);
  }

  let palette, lights, softLight, lastColor;
  function setColor(hex) {
    if (hex === lastColor) return;
    lastColor = hex;
    const [r,g,b] = hex.slice(1).match(/../g).map(v => parseInt(v,16));
    palette = [[r*.58+12,g*.55+12,b*.72+24], [r,g,b], [r*.54+115,g*.54+115,b*.54+115], [220,234,254]]
      .map(stop => stop.map(v => Math.min(255,Math.round(v))).join(','));
    lights = palette.map(rgb => 'rgb('+rgb+')');
    softLight = palette.slice(1,3).map(rgb => {
      const c = document.createElement('canvas');
      c.width = c.height = 32;
      glow(c.getContext('2d'),16,16,16,rgb,1);
      return c;
    });
    window.NightLetters?.refresh();
  }

  const surface = [back,front];
  let flow = .5, energy = 0, thinking = 0;
  function draw(head, box, dt, phase, family, strength, reduced) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.round(box.w * dpr), height = Math.round(box.h * dpr);
    for (const ctx of surface) {
      if (ctx.canvas.width !== width || ctx.canvas.height !== height) {
        ctx.canvas.width = width; ctx.canvas.height = height;
      }
      ctx.setTransform(dpr,0,0,dpr,0,0);
      ctx.globalAlpha = 1;
      ctx.clearRect(0,0,box.w,box.h);
      ctx.globalCompositeOperation = 'lighter';
    }

    energy += (strength - energy) * (1 - Math.exp(-dt * (strength > energy ? 11 : 4.6)));
    const gathering = ['thinking','waiting','searching'].includes(phase);
    thinking += ((gathering ? .85 : 0) - thinking) * (1 - Math.exp(-dt * 2.6));
    if (!reduced) flow += dt * (.41 + .17 * thinking + .23 * energy);
    const t = reduced ? .85 : flow, e = reduced ? 0 : energy;
    const largest = Math.max(head.rx,head.ry);
    const ratio = largest / Math.max(1,Math.min(head.rx,head.ry));
    const radius = Math.min(box.w*.483, box.h*.465, largest*1.23) * (1 + .012*Math.sin(2*t) + .014*e);
    const speaking = phase === 'speaking' || phase === 'streaming';
    const vertical = Math.min(radius*(1-.07*clamp(ratio-1)), box.h*(speaking ? .882 : .96) - head.y);
    if (radius < 4 || vertical < 4 || !palette) return;

    const yaw = t*.61, pitch = .5 + .34*Math.sin(t*.55), roll = -.32 + .21*Math.sin(t*.84);
    const ca = Math.cos(yaw), sa = Math.sin(yaw), ct = Math.cos(pitch), st = Math.sin(pitch);
    const cr = Math.cos(roll), sr = Math.sin(roll);
    let x, y, z;
    function project(px,py,pz) {
      const u = px*ca + pz*sa, v = -px*sa + pz*ca, v2 = py*ct - v*st;
      x = u*cr - v2*sr; y = u*sr + v2*cr; z = py*st + v*ct;
    }
    const micro = box.w < 118;
    function outsideEyes() {
      if (family === 'open') return smooth(.86,1.18,Math.max(Math.abs(x*radius/head.rx),Math.abs(y*vertical/head.ry+.10)/.82));
      if (family === 'robot') return smooth(.74,1.15,Math.max(Math.abs(x*radius/head.rx),Math.abs(y*vertical/head.ry)));
      return smooth(.61,1.27,Math.hypot(x*radius/(head.rx*.85),(y*vertical/head.ry+.10)/.48));
    }

    // The lower strip belongs to the existing audio waveform, including its soft edges.
    for (const ctx of surface) {
      ctx.save();
      ctx.beginPath(); ctx.rect(0,0,box.w,box.h*(speaking ? .895 : 1)); ctx.clip();
    }
    if (family === 'open') {
      // Soft sprites can bleed past their centres. Keep the complete eye travel
      // area clear while the user drags a wide or narrow puppet to its limits.
      front.beginPath();
      front.rect(0,0,box.w,box.h);
      front.rect(head.x-.86*head.rx,head.y-.80*head.ry,1.72*head.rx,1.40*head.ry);
      front.clip('evenodd');
    }
    back.globalCompositeOperation = 'source-over';
    glow(back,head.x,head.y,radius*1.23,'2,5,13',.73);
    back.globalCompositeOperation = 'lighter';
    for (let i=0; i<5; i++) {
      const angle = t*.8 + i*2.401, y0 = .33*Math.sin(angle*1.72+i), span = Math.sqrt(1-y0*y0);
      project(.86*span*Math.cos(angle),y0,.86*span*Math.sin(angle));
      if (micro && z > 0) continue;
      const veil = outsideEyes(), ctx = z>0 ? front : back;
      const power = .62*(.72+.28*Math.sin(t*3.2+i))*(z>0 ? veil : .12+.88*veil)*(1+.22*e);
      if (power < .035) continue;
      const px = head.x+x*radius, py = head.y+y*vertical;
      glow(ctx,px,py,radius*.20,palette[i%2],.34*power);
      glow(ctx,px,py,radius*.049,palette[2],.80*power);
    }
    const count = micro ? 400 : box.w < 175 ? 1886 : grains.length;
    const wave = .47*t;
    for (let i=0; i<count; i++) {
      const p = grains[i];
      const lon = p.longitude+.09*Math.sin(2*p.longitude+.49*t+1.6*p.latitude)+(.10+.04*p.lane)*t;
      const lat = p.scattered ? p.latitude+.052*Math.sin(3*lon+t+2*p.latitude) :
        p.latitude+.51*Math.sin(1.03*lon+wave+p.lane*1.51)+.20*Math.sin(3*lon-.67*t+p.lane)+.08*Math.cos(5*lon+.52*t)+.24*p.lane;
      const radial = p.radius+.012*Math.sin(3*lon+2*lat+wave)+.011*Math.cos(4*lat-t+p.phase*.12);
      const span = radial*Math.cos(lat);
      project(span*Math.cos(lon),radial*Math.sin(lat),span*Math.sin(lon));
      const veil = outsideEyes();
      if (z>0 && (micro || veil<.012)) continue;
      const rim = smooth(.54,1,Math.hypot(x,y));
      const sweep = .5+.5*Math.cos(lon-1.8*wave+.55*Math.sin(2*lat));
      const crest = (p.scattered ? .20 : .28)+.8*sweep*sweep;
      const alpha = .89*(.45+.55*p.light)*(.35+.75*crest)*(.79+.41*rim)*
        (z>0 ? (.45+.55*veil)*veil : .78*(.25+.75*veil))*(.87+.13*Math.sin(t*2.5+p.phase))*(1+.42*e);
      const ctx = z>0 ? front : back;
      const size = Math.max(.74,radius*(.0057+.0074*p.size))*(z>0 ? 1 : .79)*(1+.09*e);
      const px = head.x+x*radius, py = head.y+y*vertical;
      ctx.globalAlpha = clamp(alpha);
      ctx.fillStyle = lights[p.color];
      ctx.fillRect(px-size/2,py-size/2,size,size);
      if (!micro && !p.scattered && p.size>.48 && sweep>.34) {
        const spread = size*6.2;
        ctx.globalAlpha = clamp(alpha*.37);
        ctx.drawImage(softLight[p.color===3 ? 1 : 0],px-spread/2,py-spread/2,spread,spread);
      }
    }
    for (const ctx of surface) ctx.restore();
  }

  window.NightStardust = {setColor,draw};
})();
