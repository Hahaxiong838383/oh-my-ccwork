// Both switch targets exist only in process. No real HomeHub or household device is contacted.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const dir=mkdtempSync(join(tmpdir(),'private-routine-test-')),key=randomBytes(32).toString('hex'),owner='routine-test';
const headers={authorization:'Bearer '+key,'content-type':'application/json'};
const devices=['书房','走廊'].map((area,i)=>({id:'switch.fixture'+i,name:'灯',area,aliases:[],write:true}));
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:owner,BRAIN_WORKER_KEY:key,
  BRAIN_HOMEHUB_DEVICES:JSON.stringify(devices),BRAIN_HOMEHUB_DEVICES_FILE:'',HOMEHUB_VOICE_TOKEN_FILE:'',
  BRAIN_UPSTREAM_BASE_URL:'https://fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture',
  HOMEHUB_VOICE_TOKEN:'local-fixture',HOMEHUB_BASE_URL:'http://homehub-fixture.invalid'});
const listen=Server.prototype.listen,realFetch=globalThis.fetch;
let service,offline=true,dropReceipt=false;
const writes=[],reads=[],state=[1,1],keys=new Map();
Server.prototype.listen=function(port,...args){service=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
globalThis.fetch=async(input,init)=>{
  const url=new URL(input);
  if(url.hostname==='fixture.invalid')return new Response('data: {"choices":[{"delta":{"content":"我在听。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  assert.equal(url.hostname,'homehub-fixture.invalid');
  const body=JSON.parse(init.body);
  if(url.pathname==='/api/v1/assist/execute'){
    const i=devices.findIndex(d=>d.area===body.area);reads.push(i);
    return Response.json({status:'read',entity:{entity_id:devices[i].id,online:i===0||!offline,state:state[i],synced_at:new Date().toISOString()}});
  }
  assert.equal(url.pathname,'/api/v1/services/switch/turn_off');
  const id=devices.findIndex(d=>d.id===body.entity_id),k=init.headers['X-Idempotency-Key'];
  assert.ok(id>=0 && k);writes.push({id,k});
  if(id===1 && offline)return Response.json({status:'offline'});
  state[id]=0;
  if(dropReceipt){dropReceipt=false;throw Error('receipt lost after target changed');}
  keys.set(k,true);
  return Response.json({status:'confirmed_cloud',entity_id:body.entity_id,requested:0,after:0,tx_id:'simulated-'+id,readback_attempts:1});
};
try{
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while(!service.listening)await delay(5);
  const room='pv-'+randomBytes(16).toString('hex');
  const ask=async(text,id=randomUUID(),r=room)=>{
    const res=await realFetch('http://127.0.0.1:'+service.address().port+'/v1/chat/completions',{method:'POST',
      headers:{...headers,'x-personal-session':r,'x-personal-request-id':id},body:JSON.stringify({messages:[{role:'user',content:text}],store:true})});
    assert.equal(res.status,200,text);const a=await res.json();return {...a,text:a.choices[0].message.content};
  };
  const db=new DatabaseSync(join(dir,'profile.sqlite'),{readOnly:true});
  const ledger=id=>JSON.parse(db.prepare('SELECT states FROM personal_routine_run WHERE id=?').get(id).states);
  await ask('创建待办清单');
  await ask('在待办清单里加入雨伞');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM personal_list_item WHERE text='雨伞'").get().n,1);
  assert.match((await ask('绑定口令出门了，关闭书房灯、关闭走廊灯、读待办清单')).text,/已绑定/);
  assert.equal(writes.length,0);
  await ask('今天我准备出门了');await ask('回家啦');assert.equal(writes.length,0);
  const first=await ask('出门了','routine-once');
  assert.deepEqual(first.operation.steps.map(s=>s.status),['done','failed','done']);
  assert.equal(first.operation.verified,false);assert.match(first.text,/书房灯关着/);assert.match(first.text,/走廊灯.+尚未确认/);assert.match(first.text,/雨伞/);
  assert.deepEqual(ledger(first.operation.transaction).map(s=>s.status),['done','failed','done']);
  await ask('出门了','routine-once');assert.deepEqual(writes.map(x=>x.id),[0,1]);
  offline=false;
  const second=await ask('重试出门了','retry-hall');
  assert.equal(second.operation.transaction,first.operation.transaction);assert.equal(second.operation.verified,true);
  assert.deepEqual(writes.map(x=>x.id),[0,1,1]);assert.equal(writes[1].k,writes[2].k);
  await ask('重试出门了','retry-hall');assert.equal(writes.length,3);
  console.log('PASS exact custom phrase only, partial success with independent list read, retry touches only failed lamp, same per-step key, repeated request zero additional actions');

  state.fill(1);offline=true;
  assert.match((await ask('绑定口令准备离开，关闭走廊灯、成功后才关闭书房灯')).text,/已绑定/);
  const dep=await ask('准备离开');assert.deepEqual(ledger(dep.operation.transaction).map(s=>s.status),['failed','waiting']);
  assert.equal(state[0],1);
  offline=false;dropReceipt=true;
  const lost=await ask('重试准备离开');assert.equal(lost.operation.verified,false);assert.equal(state[1],0);assert.equal(state[0],1);
  const prev=writes.length,readCount=reads.length;
  assert.equal((await ask('重试准备离开')).operation.verified,true);
  assert.deepEqual(writes.slice(prev).map(x=>x.id),[0]);assert.deepEqual(reads.slice(readCount),[1]);
  assert.deepEqual(state,[0,0]);
  await ask('解绑口令准备离开');const end=writes.length;await ask('准备离开');assert.equal(writes.length,end);
  db.close();
  console.log('PASS dependency held on offline step, lost write receipt recovered by independent readback, old command not resent, unbinding stops exact phrase');
}finally{
  globalThis.fetch=realFetch;Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
