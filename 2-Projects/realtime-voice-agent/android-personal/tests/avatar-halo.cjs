// Validate the bright letter strokes on the shipped canvas, relative to the visible head.
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

function measure() {
  const field = document.querySelector('#letter-field');
  const face = document.querySelector('#orb-canvas');
  const box = face.getBoundingClientRect(), origin = field.getBoundingClientRect();
  const sx = field.width / origin.width, sy = field.height / origin.height;
  const surface = face.getContext('2d').getImageData(0, 0, face.width, face.height).data;
  let left=face.width, right=0, top=face.height, bottom=0;
  for (let y=0; y<face.height; y++) for (let x=0; x<face.width; x++) {
    if (surface[(y*face.width+x)*4+3] < 245) continue;
    left=Math.min(left,x); right=Math.max(right,x); top=Math.min(top,y); bottom=Math.max(bottom,y);
  }
  const cx = (left+right)/2, cy = (top+bottom)/2, rx=(right-left)/2, ry=(bottom-top)/2;
  const pixels = field.getContext('2d').getImageData(0, 0, field.width, field.height).data;
  // Estimate the background from an unoccupied corner. Column text stays below this contrast.
  const bg=pixels.slice(0,3), sides=[0,0,0,0];
  for (let y=0; y<face.height; y++) for (let x=0; x<face.width; x++) {
    const fx=Math.floor((box.left-origin.left+x/face.width*box.width)*sx);
    const fy=Math.floor((box.top-origin.top+y/face.height*box.height)*sy);
    const i=(fy*field.width+fx)*4;
    if (Math.max(pixels[i]-bg[0],pixels[i+1]-bg[1],pixels[i+2]-bg[2]) < 65) continue;
    const dx=(x-cx)/rx, dy=(y-cy)/ry;
    if (dx < -1 && Math.abs(dy) < .55) sides[0]++;
    if (dx > 1 && Math.abs(dy) < .55) sides[1]++;
    if (dy < -1 && Math.abs(dx) < .55) sides[2]++;
    if (dy > 1 && Math.abs(dx) < .55) sides[3]++;
  }
  return sides;
}

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']});
  try {
    const page = await browser.newPage({viewport:{width:412,height:890},deviceScaleFactor:2});
    await page.goto(pathToFileURL(path.resolve(process.argv[2] || 'assets','index.html')).href);
    await page.evaluate(() => {
      NightView.render({active:true,paired:true,phase:'listening'});
      NightLetters.beginCall();
    });
    const results = {};
    for (let i=0;i<3;i++) {
      if (i) await page.evaluate(() => NightLetters.nextRound());
      const style = await page.evaluate(() => NightLetters.snapshot().style);
      results[style] = {};
      for (const phase of ['listening','thinking','speaking']) {
        await page.evaluate(phase => NightView.render({phase}),phase);
        await page.waitForTimeout(1200);
        const sides = await page.evaluate(measure);
        results[style][phase] = sides;
        assert.ok(sides.every(n => n >= 8),style+' '+phase+' left/right/top/bottom: '+sides);
      }
    }
    assert.equal(Object.keys(results).length,3);
    console.log(JSON.stringify(results));
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
