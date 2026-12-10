import {strict as assert} from 'node:assert';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test, {type TestContext} from 'node:test';
import {PersonalHome} from './personal-home.js';
import {PersonalRoutines} from './personal-routines.js';
import type {PersonalListsStore} from './notes-lists.js';

const devices=['书房','客厅','走廊'].map((area,i)=>({id:'test-'+i,name:'灯',area,aliases:[],write:true}));
const phrase='出门了', retry='重试出门了';
const bind=(...indices:number[])=>'绑定口令'+phrase+'，'+indices.map(i=>'关闭'+devices[i].area+'灯').join('、');
function gate() {
  let release!:()=>void;
  const wait=new Promise<void>(r=>{release=r;});
  return {release,wait};
}
function fixture(t:TestContext,legacy=false) {
  const dir=mkdtempSync(join(tmpdir(),'routine-binding-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=new DatabaseSync(join(dir,'profile.sqlite'));
  t.after(()=>db.close());
  if(legacy){
    db.exec(`CREATE TABLE personal_routine(owner TEXT,phrase TEXT,steps TEXT NOT NULL,PRIMARY KEY(owner,phrase));
      CREATE TABLE personal_routine_run(id TEXT PRIMARY KEY,owner TEXT NOT NULL,room TEXT NOT NULL,phrase TEXT NOT NULL,
        request TEXT NOT NULL,states TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(owner,room,request));`);
    const step={after:false,kind:'switch',device:{id:devices[0].id,label:'书房灯',action:'turn_off'}};
    db.prepare('INSERT INTO personal_routine VALUES(?,?,?)').run('owner',phrase,JSON.stringify([step]));
    db.prepare('INSERT INTO personal_routine_run VALUES(?,?,?,?,?,?,?)').run('historical','owner','a',phrase,'legacy-request',
      JSON.stringify([{step,status:'failed'}]),100);
  }
  const writes:string[]=[], reads:string[]=[];
  const controls={fail:false, before:undefined as ((method:'read'|'write')=>Promise<void>)|undefined};
  // All transport is satisfied in-process. No home configuration, credentials or network are used.
  const home=new PersonalHome(()=>({devices,base:'http://fixture.invalid',token:'fixture'}),async(input,init)=>{
    const url=new URL(String(input)); assert.equal(url.hostname,'fixture.invalid');
    const body=JSON.parse(String(init?.body));
    if(url.pathname==='/api/v1/assist/execute'){
      const device=devices.find(d=>d.area===body.area)!;
      reads.push(device.id); await controls.before?.('read');
      return Response.json({status:'read',entity:{entity_id:device.id,online:true,state:1,synced_at:new Date().toISOString()}});
    }
    assert.equal(url.pathname,'/api/v1/services/switch/turn_off');
    writes.push(body.entity_id); await controls.before?.('write');
    return Response.json(controls.fail?{status:'offline'}:{status:'confirmed_cloud',entity_id:body.entity_id,
      requested:0,after:0,tx_id:'fixture-tx',readback_attempts:1});
  });
  const open=()=>new PersonalRoutines(dir,'owner',home,{} as PersonalListsStore);
  let routines=open(), seq=0;
  const say=(text:string,id='u-'+(++seq),room='a')=>routines.handle(room,text,true,new AbortController().signal,id);
  return {db,controls,writes,reads,say,restart:()=>{routines=open();}};
}

test('direct replacement and unbind/rebind isolate historical failures, including an identical definition',async t=>{
  for(const change of ['replace','same','delete-then-same'] as const){
    const {controls,say,writes,reads,restart}=fixture(t);
    await say(bind(0),'old-bind'); controls.fail=true;
    const old=await say(phrase,'old-run');
    assert.equal(old?.steps?.[0].status,'failed');
    if(change==='delete-then-same') await say('解绑口令'+phrase,'delete');
    const newIndex=change==='replace'?1:0;
    await say(bind(newIndex),'new-bind');
    restart(); controls.fail=false;
    assert.match((await say(retry))!.text,/没有可以重试/);
    assert.match((await say(phrase,'old-run'))!.text,/已经处理/);
    assert.deepEqual(writes,['test-0']); assert.deepEqual(reads,[]);
    assert.equal((await say(phrase,'new-run'))?.verified,true);
    await say(phrase,'new-run');
    assert.deepEqual(writes,['test-0',devices[newIndex].id]);
  }
});

test('redelivery of bind, unbind and retry requests cannot change the current binding or repeat a step',async t=>{
  const {controls,say,writes,reads,restart}=fixture(t);
  await say(bind(0),'bind-1'); controls.fail=true;
  await say(phrase,'run-1'); await say(bind(0),'bind-1');
  restart(); controls.fail=false;
  assert.equal((await say(retry,'retry-1'))?.verified,true);
  assert.equal((await say(retry,'retry-1'))?.verified,true);
  assert.deepEqual(writes,['test-0','test-0']);assert.deepEqual(reads,['test-0']);
  await say('解绑口令'+phrase,'delete-1'); await say(bind(1),'bind-2');
  await say('解绑口令'+phrase,'delete-1'); await say(bind(0),'bind-1');
  controls.fail=true; await say(phrase,'run-2'); controls.fail=false;
  assert.match((await say(retry,'retry-1'))!.text,/已经处理/);
  assert.deepEqual(writes,['test-0','test-0','test-1']);
  assert.equal((await say(retry,'retry-2'))?.verified,true);
  assert.deepEqual(writes,['test-0','test-0','test-1','test-1']);
});

test('an in-flight old write can finish while remaining steps are stopped across rooms',async t=>{
  const {controls,say,writes}=fixture(t);
  await say(bind(0,1));
  const entered=gate(), resume=gate();
  controls.before=async method=>{if(method==='write'){entered.release();await resume.wait;}};
  const old=say(phrase); await entered.wait;
  await say(bind(2),'bind-2','b');
  assert.match((await say(phrase))!.text,/已有口令在处理/);
  controls.before=undefined; resume.release();
  const stopped=await old; assert.equal(stopped?.verified,false); assert.match(stopped!.text,/绑定已经变更/);
  assert.deepEqual(stopped?.steps?.map(s=>s.status),['done','pending']);
  assert.deepEqual(writes,['test-0']);
  assert.equal((await say(phrase))?.verified,true);
  assert.deepEqual(writes,['test-0','test-2']);
});

test('a retry awaiting readback checks the current revision before issuing a write',async t=>{
  const {controls,say,writes,reads}=fixture(t);
  await say(bind(0)); controls.fail=true; await say(phrase); controls.fail=false;
  const entered=gate(), resume=gate();
  controls.before=async method=>{if(method==='read'){entered.release();await resume.wait;}};
  const pending=say(retry); await entered.wait;
  await say('解绑口令'+phrase); await say(bind(0));
  resume.release();
  assert.equal((await pending)?.verified,false);
  assert.deepEqual(reads,['test-0']);assert.deepEqual(writes,['test-0']);
  assert.match((await say(retry))!.text,/没有可以重试/);
});

test('a legacy database preserves its definitions and history; unproven old runs cannot issue a retry',async t=>{
  const {db,controls,say,writes,restart}=fixture(t,true);
  assert.match((await say(retry))!.text,/没有可以重试/);
  assert.match((await say(phrase,'legacy-request'))!.text,/已经处理/);
  assert.deepEqual(writes,[]);
  assert.equal(db.prepare("SELECT binding_revision FROM personal_routine_run WHERE id='historical'").get()?.binding_revision,null);
  controls.fail=true; await say(phrase,'new-request');controls.fail=false;restart();
  assert.equal((await say(retry))?.verified,true);assert.deepEqual(writes,['test-0','test-0']);
  const fresh=db.prepare("SELECT binding_revision FROM personal_routine_run WHERE request='new-request'").get();
  assert.equal(fresh?.binding_revision,0);
});

test('previous positional SQL remains writable across rollback and invalidates prior runs even for identical steps',async t=>{
  const {db,controls,say,writes,reads,restart}=fixture(t);
  await say(bind(0)); controls.fail=true; await say(phrase);
  const oldTable=db.prepare("SELECT name FROM pragma_table_info('personal_routine') ORDER BY cid").all();
  assert.deepEqual(oldTable.map(c=>c.name),['owner','phrase','steps']);
  const steps=db.prepare('SELECT steps FROM personal_routine WHERE phrase=?').get(phrase)?.steps;
  assert.equal(typeof steps,'string');
  const legacyBind=db.prepare('INSERT INTO personal_routine VALUES(?,?,?) ON CONFLICT(owner,phrase) DO UPDATE SET steps=excluded.steps');
  legacyBind.run('owner',phrase,steps!);
  restart();
  assert.match((await say(retry))!.text,/没有可以重试/);
  await say(phrase); db.prepare('DELETE FROM personal_routine WHERE owner=? AND phrase=?').run('owner',phrase);
  legacyBind.run('owner',phrase,steps!);
  restart(); controls.fail=false;
  assert.match((await say(retry))!.text,/没有可以重试/);
  assert.deepEqual(reads,[]);assert.deepEqual(writes,['test-0','test-0']);
  assert.equal((await say(phrase))?.verified,true);
});
