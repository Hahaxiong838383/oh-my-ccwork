// Run against the unpacked APK assets; the production room is exercised separately.
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH, args:['--no-sandbox']});
  try {
    const page = await browser.newPage({viewport:{width:393,height:852}});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(pathToFileURL(path.resolve(process.argv[2] || 'assets','index.html')).href);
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
      await page.waitForFunction(() => !document.querySelector('#mine-text .letter-pending'));
      assert.equal(await page.locator('#mine-text').textContent(),'天上的星星');
      await page.evaluate(i => NightView.render({reply:'第'+i+'颗星。',phase:'speaking'}),i);
      await page.waitForFunction(() => !!document.querySelector('#reply-text .letter-pending'));
      await page.evaluate(() => NightLetters.interrupt());
      assert.equal(await page.locator('.letter-pending').count(),0);
      assert.equal(await page.evaluate(() => NightLetters.snapshot().style),styles[i]);
      assert.equal(await page.evaluate(() => NightView.accent()),color);
    }
    assert.equal(new Set(styles.slice(0,3)).size,3);
    assert.equal(new Set(styles.slice(3)).size,3);
    assert.notEqual(styles[2],styles[3]);
    assert.ok(await page.evaluate(() => NightLetters.snapshot().landed>0));
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.evaluate(() => NightView.render({mine:'直接显示',phase:'listening'}));
    assert.equal(await page.locator('.letter-pending').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS shuffled bags, ASR corrections, landing, interrupt, accent and reduced motion');
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
