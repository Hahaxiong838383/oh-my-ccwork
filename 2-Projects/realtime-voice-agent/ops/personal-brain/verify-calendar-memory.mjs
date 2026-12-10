// Run with node verify-calendar-memory.mjs /path/to/server.mjs. Uses disposable SQLite files.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';

const dir=mkdtempSync(join(tmpdir(),'private-calendar-'));
const key=randomBytes(32).toString('hex');
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'fixture',BRAIN_WORKER_KEY:key,
  BRAIN_UPSTREAM_BASE_URL:'https://calendar.invalid/v1',BRAIN_UPSTREAM_MODEL:'fixture',BRAIN_UPSTREAM_API_KEY:'fixture'});
const listen=Server.prototype.listen;
let server,db;
Server.prototype.listen=function(options,...args){
  server=this;
  return listen.call(this,0,'127.0.0.1',...args.slice(1));
};
try {
  await import(pathToFileURL(resolve(process.argv[2])).href);
  if (!server.listening) await new Promise(done=>server.once('listening',done));
  db=new DatabaseSync(join(dir,'profile.sqlite'));
  const facts=()=>db.prepare('SELECT topic,value FROM personal_memory_fact').all();
  async function ask(content, {room='calendar-test',store=true,history=[]}={}) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/v1/chat/completions',{
      method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json','X-Personal-Session':room},
      body:JSON.stringify({messages:[...history,{role:'user',content}],store,stream:false})
    });
    assert.equal(res.status,200);
    const json=await res.json();
    return {text:json.choices[0].message.content,tool:json.tool};
  }
  assert.match((await ask('你还有小可的记忆吗')).text,/没有可核实/);
  assert.match((await ask('我们是哪天认识的')).text,/没有可核实/);
  const ts=Date.parse('2025-05-31T18:00:00Z');
  db.prepare('INSERT INTO relation_state(account_id,first_seen_at,last_seen_at,current_session_started_at,last_sample_key,last_processed_ts,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run('fixture',ts,ts,ts,'seed',ts,ts);
  const previous=[{role:'assistant',content:'咱们认识十来天啦。'}];
  assert.match((await ask('十来天的第一天是几号',{history:previous})).text,/2025年6月1日/);
  assert.match((await ask('我们第一次聊天是几号',{store:false})).text,/临时/);
  const simple=await ask('你查一下今天是几号');
  assert.equal(simple.tool,'clock');
  const date=simple.text.match(/\d{4}年\d{1,2}月\d{1,2}日/)[0];
  for(const q of ['啊那你记住今天今天几号','你你记住今天是几号']) {
    const reply=await ask(q);
    assert.equal(reply.tool,'clock'); assert.ok(reply.text.includes(date)); assert.match(reply.text,/记作什么日子/);
  }
  assert.equal(facts().length,0);
  assert.equal((await ask('入职纪念日')).tool,'memory_action');
  const [fact]=facts(); assert.equal(fact.topic,'入职纪念日'); assert.equal(fact.value,date);
  assert.ok((await ask('我的入职纪念日是几号',{room:'second-room'})).text.includes(date));
  assert.equal((await ask('你对我有什么印象',{room:'second-room'})).tool,'memory');
  assert.match((await ask('帮我记一下今天是几号',{store:false})).text,/临时/);
  assert.match((await ask('美国今天几号')).text,/时区/);
  assert.equal(facts().length,1);
  console.log('PASS memory evidence, first interaction/date boundary, three spoken dates, explicit label, cross-room recall and temporary mode');
} finally {
  Server.prototype.listen=listen;db?.close();server?.closeAllConnections();
  if(server) await new Promise(done=>server.close(done));
  rmSync(dir,{recursive:true,force:true});
}
