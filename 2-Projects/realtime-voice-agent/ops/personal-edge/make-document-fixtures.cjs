// Generate two different manuals with the same basename and a third image-only PDF.
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main(root) {
  if (!root) throw new Error('Usage: node make-document-fixtures.cjs OUTPUT_DIRECTORY');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const styles = '<meta charset="utf-8"><style>@page{size:A5;margin:18mm}' +
    'body{font-family:"Noto Sans CJK SC",sans-serif}section{break-after:page}' +
    'section:last-child{break-after:auto}p{font-size:18pt}</style>';
  try {
    for (const [revision, count, seconds] of [['A', 2, 3], ['B', 5, 8], ['scan', 1, 9]]) {
      const page = await browser.newPage();
      const sections = Array.from({length: count}, (_, index) => {
        const line = index + 1 === count ? '长按复位键 ' + seconds + ' 秒。' : '产品说明与保养。';
        return '<section><h1>使用说明</h1><h2>' + revision + ' 版 · 第 ' + (index + 1) +
          ' 页</h2><p>' + line + '</p></section>';
      });
      await page.setContent(styles + sections.join(''));
      await page.evaluate(() => document.fonts.ready);
      if (revision === 'scan') {
        const image = await page.locator('section').screenshot();
        await page.setContent(styles + '<img style="max-width:95%" src="data:image/png;base64,' +
          image.toString('base64') + '">');
        await page.locator('img').evaluate(img => img.decode());
      }
      const dir = join(root, revision);
      mkdirSync(dir, {recursive: true});
      await page.pdf({path: join(dir, '使用说明.pdf'), preferCSSPageSize: true, printBackground: true});
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
