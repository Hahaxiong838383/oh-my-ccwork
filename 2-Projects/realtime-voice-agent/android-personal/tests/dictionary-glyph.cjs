// Run with the assets extracted from the APK (or the local assets directory).
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const assets = path.resolve(process.argv[2] || path.join(__dirname, '../assets'));
function entry(char, dictionary = '汉典') {
  const base = dictionary === '汉典' ? 'https://zdic.net/hans/' : 'https://www.moedict.tw/uni/';
  return {title: `${dictionary} · 「${char}」（已核实：部首、结构、部件、读音）`, url: base + encodeURIComponent(char)};
}
function wordReading(word, char, pinyin) {
  return {title: `汉典 · 词条「${word}」（已核实：「${word}」中的「${char}」读音 ${pinyin}）`, url: 'https://zdic.net/hans/' + encodeURIComponent(word)};
}
const add = '添加的添（氵＋忝），左右结构，左边是三点水，右边是「忝」。';
const fill = '填空的填（土＋真），左右结构，左边是提土旁，右边是「真」。';
const reading = '「行」字：在「银行」里读 háng；在「行走」里读 xíng。';

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox']});
  try {
    const page = await browser.newPage({viewport: {width: 360, height: 800}, reducedMotion: 'reduce'});
    await page.route(/^https?:/, route => route.abort());
    await page.goto(pathToFileURL(path.join(assets, 'index.html')).href);
    const render = patch => page.evaluate(s => NightView.render(s), patch);
    const glyph = page.locator('#dictionary-glyph');
    const caption = page.locator('#reply-text');
    const links = page.locator('#sources-list a');
    async function visible(char, parts = '') {
      assert.ok(await glyph.isVisible(), `expected visible glyph ${char}`);
      assert.equal(await glyph.locator('#dictionary-char').textContent(), char);
      assert.equal(await glyph.locator('#dictionary-parts').textContent(), parts);
      const sizes = await page.evaluate(() => ['dictionary-char', 'reply-text'].map(id => parseFloat(getComputedStyle(document.getElementById(id)).fontSize)));
      assert.ok(sizes[0] >= 44 && sizes[0] > sizes[1], `glyph ${sizes[0]}px, caption ${sizes[1]}px`);
      assert.ok(await glyph.evaluate(el => el.scrollWidth <= el.clientWidth));
    }
    async function hidden() {
      assert.equal(await glyph.isHidden(), true);
      assert.equal((await glyph.textContent()).trim(), '');
    }
    const addSource = {sources: [entry('添')]};
    await render({active: true, paired: true, phase: 'speaking', reply: add});
    await hidden();
    await render({sources: addSource});
    await visible('添', '（氵＋忝）');
    assert.equal(await caption.textContent(), add);
    assert.equal(await links.first().getAttribute('href'), addSource.sources[0].url);
    await render({sources: {sources: [entry('填')]}});
    await hidden();
    await render({reply: fill});
    await visible('填', '（土＋真）');
    await render({reply: reading, sources: {sources: [wordReading('银行', '行', 'háng'), wordReading('行走', '行', 'xíng')]}});
    await visible('行');
    assert.equal(await links.count(), 2);
    await render({reply: '「風」共 9 画。', sources: {sources: [entry('風', '萌典')]}});
    await visible('風');
    for (const sources of [null, {sources: [entry('忝')]}, {sources: [entry('添'), entry('填')]},
      {sources: [{...entry('添'), url: 'https://example.org/hans/添'}]}, {sources: [{...entry('添'), url: entry('填').url}]},
      {tool: 'search', sources: [entry('添')]}, {document: {id: 'example'}, sources: [entry('添')]}]) {
      await render({reply: add, sources});
      await hidden();
    }
    await render({reply: '今天我想添一件衣服。', sources: addSource});
    await hidden();
    await render({reply: '你说的是哪个同音字？', sources: null});
    await hidden();
    await render({reply: add, sources: addSource});
    await visible('添', '（氵＋忝）');
    await render({sources: null}); // A cancelled turn clears sources before the next caption.
    await hidden();
    await render({reply: '', sources: addSource});
    await hidden();
    console.log('PASS dictionary glyph, components, source/caption arrival order, readings, fallback dictionary, ambiguity, stale sources and cancellation');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
