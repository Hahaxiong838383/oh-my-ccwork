// Exercise the visible picker and an OTA-style cold start with a saved non-default avatar.
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

(async () => {
  const assets=path.resolve(process.argv[2] || 'assets');
  const base='https://night.local/night-app/';
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']});
  const failures=[];
  try {
    const page=await browser.newPage({viewport:{width:412,height:891},deviceScaleFactor:2});
    await page.emulateMedia({reducedMotion:'reduce'});
    let gate;
    await page.route(base+'**', async route => {
      const name = route.request().url().slice(base.length);
      if (name==='avatars/robot/engine.js' && gate) await gate;
      await route.fulfill({path:path.join(assets,name)});
    });
    await page.goto(base+'index.html');
    const palette=page.locator('#btn-palette'), tabs=page.locator('#avatar-families');
    const selected=page.locator('#avatar-families [aria-pressed=true]');
    await palette.click();
    await page.evaluate(() => document.fonts.ready);
    const withField=await tabs.screenshot();
    const field=page.locator('#letter-field');
    await field.evaluate(el => el.style.visibility='hidden');
    const withoutField=await tabs.screenshot();
    if (!withField.equals(withoutField)) failures.push('Background paints over the avatar family buttons');
    await field.evaluate(el => el.style.removeProperty('visibility'));
    await tabs.locator('[data-family=robot]').click();
    await page.locator('[data-variant=tv-tomato].avatar-card').click();
    await page.locator('#appearance-done').click();
    for (const chooseDefault of [false,true]) {
      let release;
      gate = new Promise(resolve => { release=resolve; });
      const loaded = page.waitForResponse(base+'avatars/robot/engine.js');
      await page.reload({waitUntil:'domcontentloaded'});
      await palette.click();
      if (chooseDefault) {
        await tabs.locator('[data-family=classic]').click();
        await page.locator('.avatar-card[data-variant=night]').click();
      }
      release();
      await loaded;
      gate = null;
      if (!chooseDefault) {
        await page.waitForFunction(() => document.querySelector('#avatar-engine').dataset.variant==='tv-tomato');
        if ((await selected.getAttribute('data-family')) !== 'robot') failures.push('Picker lost the saved family during restoration');
        if (await page.locator('.avatar-card[data-variant=tv-tomato][aria-pressed=true]').count() !== 1) failures.push('Saved card is not visibly selected');
      }
    }
    await page.reload();
    const saved=await page.evaluate(()=> JSON.parse(localStorage.getItem('xiaoke.night.appearance.v1')));
    if (saved.family!=='classic' || saved.variant!=='night') failures.push('Late restore undid an explicit choice of the default head');
    assert.deepEqual(failures,[]);
    console.log('PASS visible family tabs, immediate open after OTA, selected card and persisted explicit choice');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
