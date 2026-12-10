// Run on the assembled android-personal assets, including livekit.js.
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

// Read the actual layer pixels; hue and occupied areas cannot be inferred from CSS.
function measureLayer(c) {
  const {width:w,height:h} = c, data = c.getContext('2d').getImageData(0,0,w,h).data;
  const channels = [0,0,0], head = NightView.sphereBounds();
  let lit=0, eyes=0, pulse=0;
  for (let y=0; y<h; y++) for (let x=0; x<w; x++) {
    const i=(y*w+x)*4, alpha=data[i+3]/255;
    if (alpha*Math.max(data[i],data[i+1],data[i+2]) < 12) continue;
    lit++;
    if (head && Math.abs(x/w-head.x)<head.rx*.35 && Math.abs(y/h-head.y+.10*head.ry)<head.ry*.18) eyes++;
    if (y/h>.90) pulse++;
    for (let ch=0; ch<3; ch++) channels[ch]+=data[i+ch]*alpha;
  }
  return {lit,eyes,pulse,channels};
}

async function checkOcclusion(page, label) {
  await page.evaluate(() => { window.holdFrames = true; });
  const rect = await page.locator('#avatar-wrap').boundingBox();
  const clip = {
    x: Math.floor(rect.x), y: Math.floor(rect.y),
    width: Math.ceil(rect.width), height: Math.ceil(rect.height),
  };
  const shot = async () => (await page.screenshot({clip})).toString('base64');
  let hideFront, hideBack, hideHead, hideBack2;
  let shots;
  try {
    const both = await shot();
    hideFront = await page.addStyleTag({content: '#stardust-front { visibility: hidden !important; }'});
    hideBack = await page.addStyleTag({content: '#stardust-back { visibility: hidden !important; }'});
    const headOnly = await shot();
    hideHead = await page.addStyleTag({content: '#avatar-engine, #orb-canvas, #avatar-tears { visibility: hidden !important; }'});
    const blank = await shot();
    await hideBack.evaluate(el => el.remove()); hideBack = null;
    const backOnly = await shot();
    await hideFront.evaluate(el => el.remove()); hideFront = null;
    hideBack2 = await page.addStyleTag({content: '#stardust-back { visibility: hidden !important; }'});
    const frontOnly = await shot();
    shots = [both, headOnly, blank, backOnly, frontOnly];
  } finally {
    for (const tag of [hideFront, hideBack, hideBack2, hideHead]) {
      if (tag) await tag.evaluate(el => el.remove()).catch(() => {});
    }
    await page.evaluate(() => { window.holdFrames = false; });
  }

  const counts = await page.evaluate(async encoded => {
    const buffers = await Promise.all(encoded.map(async png => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + png;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, img.width, img.height).data;
    }));
    const [both, head, blank, backOnly, frontOnly] = buffers;
    const delta = (a, b, j) => Math.max(
      Math.abs(a[j] - b[j]), Math.abs(a[j + 1] - b[j + 1]), Math.abs(a[j + 2] - b[j + 2])
    );
    let hiddenBack = 0, visibleBack = 0, overFace = 0, visibleFront = 0;
    for (let j = 0; j < both.length; j += 4) {
      const av = delta(head, blank, j);
      const avatar = av > 20, bg = av < 6;
      const backInk = delta(backOnly, blank, j) > 16;
      const frontInk = delta(frontOnly, blank, j) > 16;
      const noFront = delta(frontOnly, blank, j) < 5;
      const diff = delta(both, head, j);
      if (avatar && backInk && noFront && diff < 5) hiddenBack++;
      if (bg && backInk && diff > 10) visibleBack++;
      if (avatar && frontInk && diff > 10) overFace++;
      if (bg && frontInk && diff > 10) visibleFront++;
    }
    return {hiddenBack, visibleBack, overFace, visibleFront};
  }, shots);

  assert.ok(counts.hiddenBack >= 20, `${label}: back layer must be occluded behind real avatar ${JSON.stringify(counts)}`);
  assert.ok(counts.visibleBack >= 80, `${label}: back layer must remain visible outside avatar ${JSON.stringify(counts)}`);
  assert.ok(counts.visibleFront >= 60, `${label}: front layer must visibly composite around avatar ${JSON.stringify(counts)}`);
  // The TV screen and the puppet's full eye travel are deliberately masked.
  const minimumRim = label === 'rectangle' || label === 'controller:flat' ? 3 : 30;
  assert.ok(counts.overFace >= minimumRim, `${label}: front layer must visibly composite over avatar rim/cheeks ${JSON.stringify(counts)}`);
  console.log('occlusion', label, counts);
}

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']});
  try {
    const page = await browser.newPage({viewport:{width:412,height:850},deviceScaleFactor:1});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      // Count ribbon paint requests and fills reaching the real Open canvas.
      // The material and face must keep painting in the same connecting frame.
      window.openPaint = {gradients:0,ribbons:0,body:0};
      const proto = CanvasRenderingContext2D.prototype;
      const gradient = proto.createLinearGradient, fill = proto.fill;
      proto.createLinearGradient = function (...args) {
        if (this.canvas.closest('[data-avatar="open"] #avatar-engine')) openPaint.gradients++;
        return gradient.apply(this,args);
      };
      proto.fill = function (...args) {
        if (this.canvas.closest('[data-avatar="open"] #avatar-engine')) {
          openPaint[this.fillStyle instanceof CanvasGradient ? 'ribbons' : 'body']++;
        }
        return fill.apply(this,args);
      };
      const raf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = cb => raf(function tick(now) {
        if (window.holdFrames) raf(tick);
        else cb(now);
      });
    });
    await page.goto(pathToFileURL(path.resolve(process.argv[2] || 'assets','index.html')).href);
    const front=page.locator('#stardust-front'), back=page.locator('#stardust-back');
    await page.waitForFunction(() => !!NightView.sphereBounds());
    assert.equal(await page.locator('#letter-orbit').count(),0);
    assert.equal(await page.evaluate(() => NightLetters.snapshot().round),0);
    await checkOcclusion(page,'classic idle');
    const before=await front.evaluate(el => el.toDataURL());
    await page.waitForTimeout(250);
    assert.notEqual(await front.evaluate(el => el.toDataURL()),before,'cold idle particles move');
    for (const [hex,dominant] of [['#10B981',1],['#EC4899',0],['#4F7DF3',2]]) {
      await page.evaluate(hex=>NightView.setAccent(hex,'local'),hex);
      await page.waitForTimeout(180);
      for (const layer of [front,back]) {
        const {channels,lit}=await layer.evaluate(measureLayer);
        assert.ok(lit>100 && channels.indexOf(Math.max(...channels))===dominant,'visible particles match '+hex);
        assert.equal(await layer.evaluate(el=>getComputedStyle(el).pointerEvents),'none');
      }
    }
    await page.evaluate(()=>{NightLetters.beginCall();NightView.render({paired:true,active:true,phase:'speaking',level:.95});});
    await page.waitForTimeout(450);
    const reading=await front.evaluate(measureLayer);
    assert.ok(reading.lit>300 && reading.eyes===0,'eyes remain clear '+JSON.stringify(reading));
    assert.equal(reading.pulse,0,'voice waveform retains its own strip');
    assert.equal((await back.evaluate(measureLayer)).pulse,0);
    assert.equal(await page.evaluate(()=>NightView.stardustLevel()),.95);
    await page.evaluate(()=>NightView.render({muted:true}));
    assert.equal(await page.evaluate(()=>NightView.stardustLevel()),0,'mute clears the playback drive');
    await page.evaluate(()=>NightView.render({phase:'listening',muted:false}));
    await page.evaluate(()=>NightView.micLevel(.75));
    assert.ok(Math.abs(await page.evaluate(()=>NightView.stardustLevel())-.15)<.0001);
    await page.evaluate(() => { NightLetters.endCall(); NightView.render({active:false,phase:'idle'}); });
    for (const [family,variant] of [['open','controller:flat'],['boop','classic-3d'],['boop','classic-2d'],['robot','rectangle']]) {
      await page.locator('#btn-palette').click();
      await page.locator('[data-family="'+family+'"]').click();
      await page.locator('.avatar-card[data-variant="'+variant+'"]').click();
      await page.locator('#appearance-done').click();
      await page.waitForTimeout(650);
      await checkOcclusion(page,variant);
      if (family === 'open') {
        await page.evaluate(() => {
          window.openPaint = {gradients:0,ribbons:0,body:0};
          NightView.render({active:true,phase:'connecting'});
        });
        await page.waitForFunction(() => openPaint.body > 300);
        assert.equal(await page.evaluate(() => openPaint.ribbons),0,'Open connection ribbons reached the canvas');
        const counts = {};
        for (const phase of ['listening','thinking','error']) {
          await page.evaluate(phase => NightView.render({active:true,phase}),phase);
          await page.waitForTimeout(900);
          counts[phase] = await page.evaluate(() => {
            const canvas = document.querySelector('#avatar-engine canvas');
            const rgba = canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
            let solid = 0;
            for (let i=3;i<rgba.length;i+=4) if (rgba[i]>160) solid++;
            return solid;
          });
        }
        assert.ok(counts.listening>0 && counts.thinking>counts.listening*.55 && counts.error>counts.listening*.55,
          'Selected model must remain visible in thinking and error '+JSON.stringify(counts));
        await page.evaluate(() => NightView.render({active:false,phase:'idle'}));
      }
    }
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#app').dataset.avatar === 'robot');
    await page.waitForTimeout(650);
    const still=await front.evaluate(el=>el.toDataURL());
    assert.ok((await front.evaluate(measureLayer)).lit>150,'reduced motion retains a visible shell');
    await page.waitForTimeout(350);
    assert.equal(await front.evaluate(el=>el.toDataURL()),still,'reduced-motion particles are static');
    await page.locator('#btn-palette').click();
    await page.setViewportSize({width:320,height:590});
    await page.waitForTimeout(300);
    const box=await back.boundingBox();
    assert.ok(box.width<118,'compact gallery');
    assert.ok((await back.evaluate(measureLayer)).lit>15,'compact shell remains visible behind the head');
    assert.equal((await front.evaluate(measureLayer)).lit,0,'compact face stays clear');
    assert.deepEqual(errors,[]);
    console.log('PASS stardust motion, skin occlusion, live accent, voice drive, clear eyes and pulse, compact layouts and reduced motion');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
