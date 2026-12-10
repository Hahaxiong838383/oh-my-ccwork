// Drive the signed APK page through its actual RTC file transfer and citation handlers.
// The host supplies selections extracted from real PDFs and observes requests to open a page.
const assert = require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {createHash}=require('node:crypto');
const {execFileSync}=require('node:child_process');

module.exports=async function verifyApkDocument(page,fixtures,askByVoice) {
  const name='使用说明.pdf';
  const docs={};
  for(const rev of ['A','B','scan']){
    const file=join(fixtures,rev,name);
    const pages=execFileSync('pdftotext',['-layout',file,'-'],{encoding:'utf8'}).split('\f');
    assert.equal(pages.pop(),'');
    docs[rev]={name,version:createHash('sha256').update(readFileSync(file)).digest('hex'),pages:pages.map(t=>t.trim())};
  }
  assert.equal(docs.A.pages.length,2);assert.equal(docs.B.pages.length,5);
  assert.ok(/3\s*秒/.test(docs.A.pages[1]) && /8\s*秒/.test(docs.B.pages[4]));
  assert.deepEqual(docs.scan.pages,['']);assert.notEqual(docs.A.version,docs.B.version);
  await page.evaluate(docs=>{
    window.pdfFixture={docs,rev:'B',opened:[]};
    window.NightPdf={
      choose(id){queueMicrotask(()=>NightDocuments.nativeEvent('preview',pdfFixture.docs[pdfFixture.rev],id));},
      clear(){},
      showPage(version,page){pdfFixture.opened.push({version,page});}
    };
  },docs);
  const tools=page.locator('#tools-panel'),status=page.locator('#pdf-status');
  async function openTools(){if(!await tools.isVisible())await page.locator('#btn-tools').click();}
  async function closeTools(){await page.locator('#tools-close').click();}
  async function select(rev){
    await openTools();
    await page.evaluate(rev=>{pdfFixture.rev=rev;},rev);
    await page.locator('#pdf-select').click();
    await page.locator('#pdf-confirm').waitFor({state:'visible'});
    assert.ok((await status.textContent()).includes(name));
    if(rev==='scan')assert.ok((await status.textContent()).includes('扫描件'));
    await page.locator('#pdf-confirm').click();
    await page.waitForFunction(()=>document.querySelector('#pdf-status').textContent.includes('已接入'),null,{timeout:12000});
    await closeTools();
    if(await page.locator('#btn-resume-call').isVisible())await page.locator('#btn-resume-call').click();
  }
  async function text(question,pattern) {
    assert.equal(await page.evaluate(q=>Voice.sendText(q,{store:false}),question),true);
    await page.waitForFunction(re=>new RegExp(re).test(document.querySelector('#reply-text')?.textContent||''),pattern,{timeout:20000});
  }
  async function citation(rev,n) {
    const which=page.locator('#sources-list button').filter({hasText:'第 '+n+' 页'});
    await which.waitFor({state:'visible'});
    await which.click();
    assert.deepEqual(await page.evaluate(()=>pdfFixture.opened.at(-1)),{version:docs[rev].version,page:n});
  }
  await select('B');
  await askByVoice();
  await citation('B',5);
  await text('这份说明书里的电压是多少？','没有查到');
  assert.equal(await page.locator('#sources-list button:visible').count(),0);
  await select('A');
  await text('这份说明书里复位键要按几秒？','3\\s*秒');
  await citation('A',2);
  await text('这份说明书里配网键要按几秒？','没有查到');
  assert.equal(await page.locator('#sources-list button:visible').count(),0);
  await openTools();
  await page.locator('#pdf-clear').click();
  await page.locator('#pdf-clear').waitFor({state:'hidden'});
  await closeTools();
  await text('说明书怎么复位？','没有选中');
  await select('scan');
  await text('这份说明书里复位键要按几秒？','扫描|可读文字|没.*文字');
  assert.equal(await page.locator('#sources-list button:visible').count(),0);
  console.log('PASS public PDF RTC: B voice answer and returned audio, exact B p5 and A p2 citation requests, missing voltage, different button with same unit has no citation, cleared selection and image-only PDF');
};
