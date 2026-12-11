// Run against the unpacked APK assets; the production room is exercised separately.
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

function countLitPixels(canvasSelector) {
  const c = document.querySelector(canvasSelector);
  if (!c || !c.width || !c.height) return 0;
  const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let lit = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 12) lit++;
  }
  return lit;
}

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH, args:['--no-sandbox']});
  try {
    const page = await browser.newPage({viewport:{width:393,height:852}});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(pathToFileURL(path.resolve(process.argv[2] || 'assets','index.html')).href);

    // Layer contract: rear matrix stays at z-index < 0, foreground emergence layer sits in front of stage/subtitles.
    const layering = await page.evaluate(() => {
      const rear = getComputedStyle(document.getElementById('letter-field'));
      const front = getComputedStyle(document.getElementById('letter-front'));
      const stage = getComputedStyle(document.querySelector('.stage'));
      const topbar = getComputedStyle(document.querySelector('.topbar'));
      return {
        rearZ: Number(rear.zIndex),
        frontZ: Number(front.zIndex),
        frontPointer: front.pointerEvents,
        stageIsolation: stage.isolation,
        topbarZ: Number(topbar.zIndex),
      };
    });
    assert.ok(layering.rearZ < 0, 'rear matrix must stay behind stage');
    assert.ok(layering.frontZ > 0 && layering.frontZ < layering.topbarZ, 'foreground emergence layer must sit above stage and below topbar');
    assert.equal(layering.frontPointer, 'none');
    assert.equal(layering.stageIsolation, 'isolate');
    assert.equal(await page.evaluate(countLitPixels, '#letter-front'), 0, 'idle foreground layer is completely transparent');

    await page.evaluate(() => {
      NightLetters.beginCall();
      NightView.render({active:true,paired:true,phase:'listening'});
    });
    const styles = [];
    const color = await page.evaluate(() => NightView.accent());
    for (let i=0;i<6;i++) {
      if (i) await page.evaluate(() => NightLetters.nextRound());
      styles.push(await page.evaluate(() => NightLetters.snapshot().style));
      await page.evaluate(() => NightView.render({mine:'天上的兴',phase:'thinking'}));
      await page.evaluate(() => NightView.render({mine:'天上的星星',phase:'thinking'}));

      // Verify mid-flight foreground crossing: characters must paint onto #letter-front as they surge forward.
      await page.waitForFunction(() => {
        const c = document.querySelector('#letter-front');
        if (!c || !c.width || !c.height) return false;
        const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let lit = 0;
        for (let j = 3; j < data.length; j += 4) if (data[j] > 12) lit++;
        return lit > 30;
      }, null, {timeout: 3000});

      await page.waitForFunction(() => !document.querySelector('#mine-text .letter-pending'));
      assert.equal(await page.locator('#mine-text').textContent(),'天上的星星');
      assert.equal(await page.evaluate(countLitPixels, '#letter-front'), 0, 'foreground layer clears cleanly once caption lands');

      await page.evaluate(i => NightView.render({reply:'第'+i+'颗星从深处涌现。',phase:'speaking'}),i);
      await page.waitForFunction(() => !!document.querySelector('#reply-text .letter-pending'));
      await page.evaluate(() => NightLetters.interrupt());
      assert.equal(await page.locator('.letter-pending').count(),0);
      assert.equal(await page.evaluate(countLitPixels, '#letter-front'), 0, 'interrupt clears foreground layer immediately');
      assert.equal(await page.evaluate(() => NightLetters.snapshot().style),styles[i]);
      assert.equal(await page.evaluate(() => NightView.accent()),color);
    }
    assert.equal(new Set(styles.slice(0,3)).size,3);
    assert.equal(new Set(styles.slice(3)).size,3);
    assert.notEqual(styles[2],styles[3]);

    const snap = await page.evaluate(() => NightLetters.snapshot());
    assert.ok(snap.landed > 0, 'donors landed on foreground strokes');
    assert.ok(snap.frontFrames > 0, 'foreground depth layer rendered during forward emergence');
    assert.ok(snap.grownSamples > 0 && snap.shrunkSamples === 0,
      'perspective near-large/far-small violated: ' + JSON.stringify(snap));
    assert.ok(snap.backConeSamples >= Math.floor(snap.flown * 0.8),
      'donors must launch from the deep perspective cone behind subtitles: ' + JSON.stringify(snap));

    await page.emulateMedia({reducedMotion:'reduce'});
    await page.evaluate(() => NightView.render({mine:'直接显示',phase:'listening'}));
    assert.equal(await page.locator('.letter-pending').count(),0);
    assert.equal(await page.evaluate(countLitPixels, '#letter-front'), 0);
    assert.deepEqual(errors,[]);
    console.log('PASS back-to-front 3D emergence, near-large/far-small perspective, foreground crossing, shuffled bags, ASR corrections, interrupt and reduced motion', snap);
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});

