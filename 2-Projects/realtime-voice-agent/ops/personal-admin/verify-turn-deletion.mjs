// Run with the two release-format bundles: node verify-turn-deletion.mjs brain.mjs admin.mjs
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import {createRequire,syncBuiltinESMExports} from 'node:module';
import {Server} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL,fileURLToPath} from 'node:url';

const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const [brainBundle,adminBundle]=process.argv.slice(2).map(p=>pathToFileURL(resolve(p)).href);
const adminFiles=dirname(fileURLToPath(import.meta.url));
const temp=fs.mkdtempSync(join(tmpdir(),'private-turn-delete-'));
const cwd=process.cwd(), nativeRead=fs.readFileSync,nativeListen=Server.prototype.listen,nativeFetch=globalThis.fetch;
const owner='delete-fixture',room='pv-'+randomBytes(16).toString('hex'),password=randomBytes(20).toString('hex');
const key=randomBytes(32).toString('hex'), workerKey=randomBytes(32).toString('hex');
const servers=[];
let browser, profile, chats, searches;
try {
  process.chdir(temp);
  const mounts={'/app/index.html':join(adminFiles,'index.html'),'/run/private/password':join(temp,'password'),
    '/run/private/key.pem':join(temp,'key'),'/run/private/cert.pem':join(temp,'cert'),'/run/brain-console.key':join(temp,'console')};
  fs.writeFileSync(mounts['/run/private/password'],password,{mode:0o600});
  fs.writeFileSync(mounts['/run/brain-console.key'],key,{mode:0o600});
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-keyout',mounts['/run/private/key.pem'],'-out',mounts['/run/private/cert.pem']],{stdio:'ignore'});
  fs.readFileSync=function(path,...args){
    if(typeof path==='string' && /^\/(?:run|app)\//.test(path) && !mounts[path])throw Error('unmounted test resource');
    return nativeRead.call(this,mounts[path]??path,...args);
  };
  syncBuiltinESMExports();
  Server.prototype.listen=function(_port,...args){
    servers.push(this);return nativeListen.call(this,0,'127.0.0.1',...args.filter(v=>typeof v==='function'));
  };
  globalThis.fetch=(input,init)=>{
    const u=new URL(input.url??input);
    if(u.hostname!=='127.0.0.1')throw Error('fixture blocked external request');
    return nativeFetch(input,init);
  };
  Object.assign(process.env,{BRAIN_DATA_DIR:temp,BRAIN_OWNER_ID:owner,BRAIN_WORKER_KEY:workerKey,
    BRAIN_CONSOLE_KEY_FILE:mounts['/run/brain-console.key'],BRAIN_UPSTREAM_BASE_URL:'https://model.invalid/v1',
    BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture',DEVICES_DB_PATH:join(temp,'devices.db'),
    CONFIG_DB_PATH:join(temp,'config.db')});
  await import(brainBundle);
  while(!servers[0]?.listening)await wait(5);
  const brain='http://127.0.0.1:'+servers[0].address().port;
  process.env.BRAIN_HEALTH_URL=brain+'/healthz';
  const say=async content=>{
    const res=await nativeFetch(brain+'/v1/chat/completions?room='+room,{method:'POST',
      headers:{authorization:'Bearer '+workerKey,'content-type':'application/json'},body:JSON.stringify({messages:[{role:'user',content}]})});
    assert.equal(res.status,200);return (await res.json()).choices[0].message.content;
  };
  const A='三乘以十三是多少', C='五乘以十一是多少';
  assert.match(await say(A),/39/);
  const notice=await say('这次是临时谈话，不要保存');
  assert.match(notice,/私人大脑/);assert.match(notice,/ASR\/TTS/);assert.match(notice,/上游对话模型/);assert.match(notice,/留存无法/);
  assert.match(await say('关闭外部搜索'),/上游对话模型/);
  assert.match(await say('结束临时谈话'),/正常保存/);assert.match(await say(C),/55/);
  chats=new DatabaseSync(join(temp,'conversations.sqlite'));
  profile=new DatabaseSync(join(temp,'profile.sqlite'));
  searches=new DatabaseSync(join(temp,'search.sqlite'));
  const input=chats.prepare("SELECT id FROM conversation WHERE session_id=? AND text=? AND role='user'");
  const a=input.get(room,A).id,c=input.get(room,C).id;
  const beforeCut=profile.prepare('SELECT cut FROM personal_memory_boundary WHERE account_id=?').get(owner)?.cut;
  const journals=[profile,chats,searches].map(db=>db.prepare('PRAGMA journal_mode').get().journal_mode);
  chats.prepare("INSERT INTO conversation(id,account_id,session_id,role,text,ts) VALUES(NULL,?,?,'user',?,?)")
    .run(owner,room,'合成无 ID 旧记录',Date.now());
  const pair=profile.prepare('SELECT reply_id FROM personal_turn_trace WHERE account_id=? AND user_id=?');
  const ra=pair.get(owner,a).reply_id,rc=pair.get(owner,c).reply_id;
  await import(adminBundle);
  while(!servers[1]?.listening)await wait(5);
  const origin='https://127.0.0.1:'+servers[1].address().port;
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
  const context=await browser.newContext({ignoreHTTPSErrors:true});
  const page=await context.newPage();page.setDefaultTimeout(7000);
  const previewUrl=origin+'/api/brain/turns/'+a+'/delete-preview',removeUrl=origin+'/api/brain/turns/'+a;
  assert.equal((await context.request.get(previewUrl)).status(),401);
  assert.equal((await context.request.delete(removeUrl,{headers:{'x-voice-admin':'1'},data:{confirm:true}})).status(),401);
  await page.goto(origin);await page.locator('#pass').fill(password);await page.locator('#signin button').click();
  await page.locator('[data-view="activity"]').click();
  await page.getByRole('button',{name:'查看本通原文'}).click();
  const row=text=>page.locator('#turnRows article').filter({has:page.locator('.turn-text',{hasText:text})});
  assert.match(await row('合成无 ID 旧记录').innerText(),/缺少可核验的消息标识/);
  assert.equal(await row('合成无 ID 旧记录').getByRole('button').count(),0);
  await row(A).getByRole('button',{name:'预览删除范围'}).click();
  const dialog=page.locator('[data-delete-preview]');
  assert.match(await dialog.innerText(),/备份不会随/);assert.match(await dialog.innerText(),/无法由本机核验/);
  assert.match(await dialog.innerText(),/原话与回复 2 条/);assert.doesNotMatch(await dialog.innerText(),new RegExp(C));
  await dialog.getByRole('button',{name:'取消'}).click();assert.equal(input.get(room,A).id,a);
  const pre=await (await context.request.get(previewUrl)).json();
  const payload={confirm:true,revision:pre.revision,expiresAt:pre.expiresAt};
  assert.equal((await context.request.delete(removeUrl,{data:payload})).status(),403);
  assert.equal((await context.request.delete(removeUrl,{headers:{'x-voice-admin':'1',origin:'https://another.invalid'},data:payload})).status(),403);
  assert.equal((await context.request.delete(origin+'/api/brain/turns/'+c,{headers:{'x-voice-admin':'1'},data:payload})).status(),409);
  await row(A).getByRole('button',{name:'预览删除范围'}).click();
  searches.prepare('INSERT INTO personal_tool_result(account_id,at,tool,outcome,turn_ms,session_id,reply_id) VALUES(?,?,?,?,?,?,?)')
    .run(owner,Date.now(),'clock','answered',5,room,ra);
  await dialog.getByRole('button',{name:'确认删除所列内容'}).click();
  await page.getByText('预览已过期或内容已变更，请重新预览。').waitFor();
  assert.equal(input.get(room,A).id,a);assert.equal(input.get(room,C).id,c);
  searches.exec("CREATE TRIGGER stop_search_delete BEFORE DELETE ON personal_tool_result BEGIN SELECT RAISE(ABORT,'synthetic refusal'); END");
  await row(A).getByRole('button',{name:'预览删除范围'}).click();
  await dialog.getByRole('button',{name:'确认删除所列内容'}).click();
  await page.locator('#turnDeletionStatus').filter({hasText:'管理接口暂不可用'}).waitFor();
  assert.deepEqual(chats.prepare("SELECT id FROM conversation WHERE session_id=? AND id IS NOT NULL ORDER BY rowid").all(room).map(m=>m.id),[a,ra,c,rc]);
  assert.equal(pair.get(owner,a).reply_id,ra);
  assert.equal(pair.get(owner,c).reply_id,rc);
  assert.equal(searches.prepare('SELECT count(*) n FROM personal_tool_result WHERE reply_id=?').get(ra).n,2);
  searches.exec('DROP TRIGGER stop_search_delete');
  await row(A).getByRole('button',{name:'预览删除范围'}).click();
  await dialog.getByRole('button',{name:'确认删除所列内容'}).click();
  await page.locator('#turnDeletionStatus').filter({hasText:'重新查询均已不存在'}).waitFor();
  await row(C).waitFor();assert.equal(await row(A).count(),0);
  await page.getByRole('button',{name:'查看本通原文'}).click();await row(C).waitFor();
  assert.equal((await context.request.get(previewUrl)).status(),404);
  assert.equal((await context.request.get(origin+'/api/brain/turns/'+ra+'/delete-preview')).status(),404);
  const source=await context.request.get(origin+'/api/brain/turns/'+c+'/delete-preview');
  assert.equal(source.status(),200);assert.deepEqual((await source.json()).turn.messageIds,[c,rc]);
  assert.deepEqual(chats.prepare('SELECT id FROM conversation WHERE session_id=? AND id IS NOT NULL ORDER BY rowid').all(room).map(m=>m.id),[c,rc]);
  assert.equal(profile.prepare('SELECT cut FROM personal_memory_boundary WHERE account_id=?').get(owner)?.cut,beforeCut);
  assert.equal(searches.prepare('SELECT count(*) n FROM personal_tool_result WHERE reply_id=?').get(ra).n,0);
  assert.equal(searches.prepare('SELECT count(*) n FROM personal_tool_result WHERE reply_id=?').get(rc).n,1);
  console.log('PASS attached databases ('+journals.join(',')+'), search write failure atomically rolled back, retry removed only A; unlinked legacy message preserved');
  console.log('PASS authenticated Chromium transcript, synthetic A/C, cancel, stale preview, wrong turn, anonymous/cross-origin rejection, confirmed A absent and C retained');
} finally {
  await browser?.close();
  for(const srv of servers.reverse()){srv.closeAllConnections?.();await new Promise(done=>srv.close(done));}
  searches?.close();profile?.close();chats?.close();
  fs.readFileSync=nativeRead;syncBuiltinESMExports();Server.prototype.listen=nativeListen;globalThis.fetch=nativeFetch;
  process.chdir(cwd);fs.rmSync(temp,{recursive:true,force:true});
}
