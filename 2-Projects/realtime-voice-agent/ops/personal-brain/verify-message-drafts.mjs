// Local recipient simulator. All outbound fetches are intercepted before transport.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const dir=mkdtempSync(join(tmpdir(),'private-draft-test-')),key=randomBytes(32).toString('hex');
const one='ou_fixture0001',two='ou_fixture0002',file=join(dir,'contacts.json'),secret=join(dir,'fixture.key');
writeFileSync(file,JSON.stringify([{id:one,name:'小陈',label:'小陈甲端'},{id:two,name:'小陈',label:'小陈乙端'}]),{mode:0o600});
writeFileSync(secret,'not-a-real-feishu-credential',{mode:0o600});
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'draft-test',BRAIN_WORKER_KEY:key,BRAIN_UPSTREAM_BASE_URL:'https://fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture',
  BRAIN_PERSONAL_MESSAGE_CONTACTS_FILE:file,BRAIN_PERSONAL_MESSAGE_APP_ID:'self_test_only',BRAIN_PERSONAL_MESSAGE_SECRET_FILE:secret});
const listen=Server.prototype.listen,realFetch=globalThis.fetch;
const items=new Map(),readIds=[];let service,drop=false,deny=false,sends=0;
Server.prototype.listen=function(port,...args){service=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
globalThis.fetch=async(input,init)=>{
  const url=new URL(input);
  assert.equal(url.host,'open.feishu.cn');
  if(url.pathname.endsWith('/tenant_access_token/internal')) return Response.json({code:0,tenant_access_token:'fake-tenant-token'});
  if(url.pathname.match(/\/messages\/om_/u)){
    const id=url.pathname.split('/').at(-1);readIds.push(id);
    return Response.json({code:0,data:{items:[...items.values()].filter(m=>m.message_id===id)}});
  }
  assert.equal(url.searchParams.get('receive_id_type'),'open_id');assert.equal(init.method,'POST');sends++;
  const body=JSON.parse(init.body);assert.ok(body.uuid);assert.ok([one,two].includes(body.receive_id));
  if(deny)return Response.json({code:123,msg:'fixture permission denied'});
  if(!items.has(body.uuid))items.set(body.uuid,{message_id:'om_'+randomBytes(8).toString('hex'),to:body.receive_id,text:JSON.parse(body.content).text});
  if(drop){drop=false;throw Error('fixture response lost after delivery');}
  return Response.json({code:0,data:{message_id:items.get(body.uuid).message_id}});
};
try{
  await import(pathToFileURL(resolve(process.argv[2])).href);while(!service.listening)await sleep(5);
  const base='http://127.0.0.1:'+service.address().port+'/v1/chat/completions',room=()=> 'pv-'+randomBytes(16).toString('hex'),r=room();
  const ask=async(q,session=r,keyId=randomUUID())=>{
    const res=await realFetch(base,{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json','x-personal-session':session,'x-personal-request-id':keyId},
      body:JSON.stringify({messages:[{role:'user',content:q}],store:true})});
    assert.equal(res.status,200);const a=await res.json();return {text:a.choices[0].message.content,verified:a.operation?.verified,transaction:a.operation?.transaction};
  };
  const ver=t=>Number(t.match(/第(\d+)版/)[1]);
  assert.match((await ask('帮我拟一句我会晚到十分钟')).text,/草稿/);
  assert.match((await ask('发给小陈')).text,/小陈甲端或小陈乙端/);assert.equal(sends,0);
  const chosen=ver((await ask('收件人选小陈乙端')).text);
  const latest=ver((await ask('改成二十分钟')).text);assert.ok(latest>chosen);
  assert.match((await ask('确认发送第'+chosen+'版')).text,/旧确认无效/);assert.equal(sends,0);
  assert.match((await ask('确认发送')).text,/核对当前/);assert.equal(sends,0);
  const ok=await ask('确认发送第'+latest+'版',r,'same-confirm');assert.equal(ok.verified,true);
  assert.ok(ok.transaction);
  const repeat=await ask('确认发送第'+latest+'版',r,'same-confirm');
  assert.equal(repeat.verified,true);assert.equal(repeat.transaction,ok.transaction);
  for(const input of ['确认发送第'+chosen+'版','确认发送第99版','确认发送']){
    const mismatch=await ask(input);
    assert.equal(mismatch.verified,false,input);
    assert.equal(mismatch.transaction,undefined,input);
    assert.match(mismatch.text,/核对当前/);
  }
  assert.equal(sends,1);assert.deepEqual([...items.values()].map(m=>[m.to,m.text]),[[two,'我会晚到二十分钟']]);
  assert.equal((await ask('查发送回执')).verified,true);assert.equal(readIds.length,1);assert.equal(sends,1);
  const next=await ask('拟一句请等一下');const c=ver((await ask('发给小陈甲端')).text);assert.ok(c>latest && ver(next.text)>latest);
  await ask('取消发送');await ask('确认发送第'+c+'版');assert.equal(items.size,1);
  console.log('PASS two same-name recipients, draft-only start, revised text, stale and unversioned confirmation rejected, exactly one correct recipient, duplicate/cancel and independent message readback');

  const late=room();await ask('拟一句我已到达',late);const lv=ver((await ask('发给小陈甲端',late)).text);
  drop=true;assert.match((await ask('确认发送第'+lv+'版',late)).text,/未知/);
  const before=sends;await ask('确认发送第'+lv+'版',late);await ask('查发送回执',late);
  assert.equal(sends,before);assert.equal(items.size,2);
  assert.equal((await ask('用原编号重试发送第'+lv+'版',late)).verified,true);
  assert.equal(items.size,2);assert.equal((await ask('查发送回执',late)).verified,true);
  deny=true;
  const denied=room();await ask('拟一句稍后联系',denied);const dv=ver((await ask('发给小陈甲端',denied)).text);
  assert.match((await ask('确认发送第'+dv+'版',denied)).text,/拒绝.+草稿/);assert.equal(items.size,2);
  delete process.env.BRAIN_PERSONAL_MESSAGE_APP_ID;
  const no=room();await ask('拟一句电梯口见',no);const preview=(await ask('发给小陈乙端',no)).text;
  assert.match(preview,/通道未配置/);const calls=sends;
  assert.match((await ask('确认发送第'+ver(preview)+'版',no)).text,/只保留草稿/);
  assert.equal(sends,calls);
  console.log('PASS lost receipt never automatically resends, explicit retry reuses provider UUID, denied permission and no private channel leave draft only; real recipients contacted=0');
}finally{
  globalThis.fetch=realFetch;Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
