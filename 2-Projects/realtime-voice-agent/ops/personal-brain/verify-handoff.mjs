// Exercise the bundled private Brain through its HTTP listener. All identities and data are synthetic.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const data=mkdtempSync(join(tmpdir(),'xiaoke-handoff-'));
const worker=randomBytes(32).toString('hex'),admin=randomBytes(32).toString('hex');
const keyFile=join(data,'console.key');writeFileSync(keyFile,admin,{mode:0o600});
Object.assign(process.env,{BRAIN_WORKER_KEY:worker,BRAIN_DATA_DIR:data,PERSONAL_HANDOFF_ENABLED:'1',BRAIN_OWNER_ID:'handoff-test',BRAIN_CONSOLE_KEY_FILE:keyFile,
  BRAIN_UPSTREAM_BASE_URL:'https://fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'test-model'});
const available=globalThis.fetch, listen=Server.prototype.listen;
let listener,unblock,releaseModel,db;
const waitForModel=new Promise(resolve=>unblock=resolve);
Server.prototype.listen=function(_port,...args){listener=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
globalThis.fetch=async(url,init)=>{
  assert.equal(new URL(url).host,'fixture.invalid');
  const body=JSON.parse(init.body);
  if(!body.stream)return Response.json({choices:[{message:{content:'{}'}}]});
  // Deliberately ignore abort until the test allows this old reply to finish.
  if(body.messages.at(-1).content.includes('延迟回复')){unblock();await new Promise(done=>releaseModel=done);}
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:'延迟回复仅作隔离测试。'}}]})+'\n\ndata: [DONE]\n\n');
};
const room=()=>'pv-'+randomBytes(16).toString('hex');
const [phone,web,third,temp,target,idle]=Array.from({length:6},room);
try{
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while(!listener?.listening)await delay(10);
  db=new DatabaseSync(join(data,'profile.sqlite'));
  const base='http://127.0.0.1:'+listener.address().port;
  async function http(path,session,body,expected=200,auth=worker,extra={}){
    const res=await available(base+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+auth,
      'content-type':'application/json',...(session?{'x-personal-session':session}:{}),...extra},body:body===undefined?undefined:JSON.stringify(body)});
    const value=await res.json();assert.equal(res.status,expected,JSON.stringify(value));return value;
  }
  const move=(r,op,previous,status=200)=>http('/v1/handoff',r,{op,...(previous?{previous}:{})},status);
  const say=(r,content,id,status,extra={})=>http('/v1/chat/completions',r,{store:true,stream:false,messages:[{role:'user',content}]},status,worker,{...(id?{'x-personal-request-id':id}:{}),...extra});
  await http('/v1/handoff',phone,{op:'open'},401,'wrong-token');
  await say(third,'现在保存什么',null,409);
  await move(phone,'open');
  const create=()=>http('/internal/console/lists',null,{name:'测试单'},200,admin);
  const first=(await create()).list.id,second=(await create()).list.id;
  assert.match((await say(phone,'测试单加牛奶')).choices[0].message.content,/2份同名清单/);
  await say(phone,'选第一份');
  await move(web,'open',phone,409);
  const waiting=say(phone,'请给我一个延迟回复',null,502);
  await Promise.race([waitForModel,delay(3000).then(()=>{throw Error('old model call never began');})]);
  const draining=await move(phone,'retire',null,202);assert.equal(draining.state,'draining');
  await say(phone,'另加旧端的苹果',null,409);
  await http('/v1/chat/completions?room='+phone,null,{store:true,stream:false,messages:[{role:'user',content:'另加旧端的苹果'}]},409);
  await move(web,'open',phone,409);
  releaseModel();await waiting;
  assert.equal((await move(phone,'retire')).state,'retired');
  await move(web,'open',phone);await move(web,'open',phone);
  await move(third,'open',phone,409);
  for(let i=0;i<2;i++)await say(web,'另加苹果','shared-device-request');
  const lists=(await http('/internal/console/lists',null,undefined,200,admin)).items;
  assert.deepEqual(lists.find(x=>x.id===first).items.map(x=>x.text),['牛奶','苹果']);
  assert.deepEqual(lists.find(x=>x.id===second).items,[]);
  await http('/v1/vision',phone,undefined,409);
  const persisted=db.prepare("SELECT phase,list_id FROM personal_handoff_room WHERE room=?").get(web);
  assert.equal(persisted.phase,'open');assert.equal(persisted.list_id,first);
  console.log('PASS old reply held during drain, old input and successor blocked; after drain exactly one chosen list changed, duplicate request and third device rejected');
  await move(temp,'open');await say(temp,'开启临时谈话');await say(temp,'关闭外部搜索');
  await move(temp,'retire');await move(target,'open',temp);await move(idle,'open',temp,409);
  const privacy=(await say(target,'现在保存什么')).choices[0].message.content;
  assert.match(privacy,/临时/);assert.match(privacy,/关闭/);
  const forwarded=db.prepare("SELECT temporary,blocked,list_id FROM personal_handoff_room WHERE room=?").get(target);
  assert.equal(forwarded.temporary,1);assert.equal(forwarded.blocked,1);assert.equal(forwarded.list_id,null);
  await move(idle,'open');const other=(await say(idle,'现在保存什么')).choices[0].message.content;
  assert.match(other,/正常保存/);
  console.log('PASS explicit temp successor inherits privacy and disabled search only; unrelated device starts normally');
}finally{
  releaseModel?.();globalThis.fetch=available;Server.prototype.listen=listen;db?.close();
  listener?.closeAllConnections();if(listener?.listening)await new Promise(done=>listener.close(done));
  rmSync(data,{recursive:true,force:true});
}
process.exit(0);
