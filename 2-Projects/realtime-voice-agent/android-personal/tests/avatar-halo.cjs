// Run on the assembled android-personal assets, including livekit.js.
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

function glyphs() {
  return [...document.querySelectorAll('#letter-orbit > span:not([hidden])')].map(el => {
    const box = el.getBoundingClientRect(), css = getComputedStyle(el);
    return {ch:el.textContent,x:box.x,y:box.y,w:box.width,h:box.height,
      alpha:Number(css.opacity),front:Number(css.zIndex)>0,color:css.color};
  });
}

function checkLetters(items, full) {
  assert.ok(items.length >= 6 && items.length <= 26);
  if (full) assert.equal(items.map(i => i.ch).sort().join(''),'abcdefghijklmnopqrstuvwxyz');
  assert.ok(items.every(i => /^[a-z]$/.test(i.ch)));
  assert.equal(new Set(items.map(i => i.color)).size,1);
  const front = items.filter(i => i.front), back = items.filter(i => !i.front);
  assert.ok(front.length >= 3 && back.length >= 3);
  assert.ok(Math.max(...front.map(i => i.h)) > 1.5*Math.min(...back.map(i => i.h)));
  assert.ok(Math.max(...front.map(i => i.alpha)) > 2*Math.min(...back.map(i => i.alpha)));
}

// Compare the compositor's pixels at the same instant, with/without the real
// avatar and with/without the letters. A fake rear mask would fail the control
// with the avatar removed. An all-background orbit would fail the front check.
async function checkOcclusion(page, family) {
  await page.evaluate(() => { window.holdFrames = true; });
  const items = await page.evaluate(glyphs);
  const rect = await page.locator('#avatar-wrap').boundingBox();
  const clip = {x:Math.floor(rect.x),y:Math.floor(rect.y),width:Math.ceil(rect.width),height:Math.ceil(rect.height)};
  const shots = [];
  async function capture() {
    shots.push((await page.screenshot({clip})).toString('base64'));
  }
  await capture();
  const hideLetters = await page.addStyleTag({content:'#letter-orbit > span {visibility:hidden}'});
  await capture();
  const hideHead = await page.addStyleTag({content:'#avatar-engine,#orb-canvas,#avatar-tears {visibility:hidden}'});
  await capture();
  await hideLetters.evaluate(el => el.remove());
  await capture();
  await hideHead.evaluate(el => el.remove());
  await page.evaluate(() => { window.holdFrames = false; });
  const counts = await page.evaluate(async ({shots,clip,items}) => {
    const [both,head,blank,letters] = await Promise.all(shots.map(async png => {
      const img = new Image();
      img.src = 'data:image/png;base64,'+png;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width; canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img,0,0);
      return ctx.getImageData(0,0,img.width,img.height).data;
    }));
    const delta = (a,b,j) => Math.max(...[0,1,2].map(k => Math.abs(a[j+k]-b[j+k])));
    let hiddenBack=0, visibleBack=0, overFace=0;
    for (const item of items) {
      let hidden=0, outside=0, inside=0;
      for (let y=Math.max(0,Math.floor(item.y-clip.y)); y<Math.min(clip.height,item.y+item.h-clip.y); y++) {
        for (let x=Math.max(0,Math.floor(item.x-clip.x)); x<Math.min(clip.width,item.x+item.w-clip.x); x++) {
          const j=4*(y*clip.width+x);
          if (delta(letters,blank,j)<16) continue;
          const avatar=delta(head,blank,j)>20, ink=delta(both,head,j);
          if (avatar && ink<3) hidden++;
          if (avatar && ink>12) inside++;
          if (!avatar && ink>12) outside++;
        }
      }
      if (!item.front && hidden>=4) hiddenBack++;
      if (!item.front && outside>=4) visibleBack++;
      if (item.front && inside>=4) overFace++;
    }
    return {hiddenBack,visibleBack,overFace};
  },{shots,clip,items});
  assert.ok(counts.hiddenBack>0 && counts.visibleBack>0 && counts.overFace>0,family+' '+JSON.stringify(counts));
  console.log(family,counts);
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
    await page.waitForFunction(() => document.querySelector('#letter-orbit > span:not([hidden])') && NightView.sphereBounds());
    assert.equal(await page.evaluate(() => NightLetters.snapshot().round),0);
    checkLetters(await page.evaluate(glyphs),true);
    await checkOcclusion(page,'classic idle');
    const before = await page.evaluate(glyphs);
    await page.waitForTimeout(350);
    const after = await page.evaluate(glyphs);
    assert.ok(after.some((g,i) => Math.abs(g.x-before[i].x)>4),'cold idle orbit moves');

    await page.evaluate(() => {
      NightView.render({paired:true,active:true,phase:'listening'});
      NightLetters.beginCall();
    });
    const styles = [];
    for (let i=0;i<3;i++) {
      if (i) await page.evaluate(() => NightLetters.nextRound());
      styles.push(await page.evaluate(() => NightLetters.snapshot().style));
      await page.evaluate(() => NightView.render({phase:'thinking'}));
      await page.waitForTimeout(800);
      checkLetters(await page.evaluate(glyphs),true);
      await page.evaluate(() => NightView.render({phase:'speaking',level:.9}));
      const rect = await page.locator('#avatar-wrap').boundingBox();
      assert.ok((await page.evaluate(glyphs)).every(g => g.y+g.h < rect.y+rect.height*.9),'pulse band is clear');
    }
    assert.equal(new Set(styles).size,3);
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
    await page.waitForFunction(() => document.querySelector('#app').dataset.avatar === 'robot' &&
      document.querySelector('#letter-orbit > span:not([hidden])'));
    await page.waitForTimeout(450);
    const still = await page.evaluate(glyphs);
    checkLetters(still,true);
    await page.waitForTimeout(400);
    assert.deepEqual(await page.evaluate(glyphs),still,'reduced-motion cold idle is static');
    await page.locator('#btn-palette').click();
    await page.setViewportSize({width:320,height:590});
    await page.waitForTimeout(250);
    const compact = await page.evaluate(glyphs);
    checkLetters(compact,false);
    assert.ok(compact.length<still.length && compact.every(g => g.h>=5),'legible compact preview');
    assert.deepEqual(errors,[]);
    console.log('PASS cold idle, depth/occlusion, shuffle, pulse clearance, compact gallery and reduced motion');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
