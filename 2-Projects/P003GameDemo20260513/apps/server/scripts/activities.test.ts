import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { hostPackages } from './activity-host-fixture.js';
import { loadReleasePairs } from '../src/activities/release-pairs.js';
import { zipMembers } from './activity-zip-fixture.js';
import { SignJWT } from 'jose';
import { now, build, click, report, sample, splitCommands } from './activity-samples.js';
import { leaseMs, thanksgiving } from '../src/activities/protocol.js';
import { ActivityStore } from '../src/activities/store.js';

const labDir = process.env.G2_LAB_DIR;
const labPairs = process.env.ACTIVITIES_RELEASE_PAIRS_FILE;
delete process.env.ACTIVITIES_RELEASE_PAIRS_FILE;
const tmp = mkdtempSync(join(tmpdir(),'g2-http-'));
after(() => rmSync(tmp,{recursive:true,force:true}));
const [s1,s2,s3,s4,s5] = [1,2,3,4,5].map(n => 'BJP0032601010000000'+n);
const secret = 'synthetic-credential';
Object.assign(process.env,{
  CONFIG_DB_PATH:join(tmp,'cfg.db'),DEVICES_DB_PATH:join(tmp,'devices.db'),ACTIVITIES_DIR:join(tmp,'archive'),
  STUDIO_USER:'admin',STUDIO_PASS:'test',STUDIO_EDITOR_USERS:'editor',STUDIO_EDITOR_PASS:'test',
  STUDIO_GUEST_USER:'guest',STUDIO_GUEST_PASS:'test',AUTH_JWT_SECRET:secret,DEVICE_SN_ALLOW:[s1,s2,s3,s4].join(','),
});
const { activityRoutes } = await import('../src/routes/activities.js');
const { ConfigStore } = await import('../src/config-store.js');
const { deviceRegistryStore } = await import('../src/device-registry-store.js');
const { authRoute } = await import('../src/routes/auth.js');
const base = '/v1/device/activities';
const admin = '/api/admin/activities';
const stable = {...build,version_name:'example-stable',build_track:'stable'};
const a = sample('A'), a2 = sample('A2'), b = sample('B',true);
const path = a.offer.release.entry.url;
const jsonHeaders = {'content-type':'application/json'};
const login = async (username:string) => {
  const response = await authRoute.request('/login',{
    method:'POST', headers:jsonHeaders,body:JSON.stringify({username,password:'test'}),
  });
  assert.equal(response.status,200);
  return (await response.json() as any).token as string;
};
const [adminToken,editor,guest] = await Promise.all(['admin','editor','guest'].map(login));
const [one,two,three,four,out] = await Promise.all([s1,s2,s3,s4,s5].map(sn =>
  new SignJWT({kind:'p003-device'}).setProtectedHeader({alg:'HS256'}).setSubject(sn)
    .setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(secret))));
const register = {action:'register',build,sns:[s1,s2]};
const publish = {action:'publish',release_id:'A',sns:[s1,s2],all:false};
const target = {activity_id:thanksgiving};
const cmd = (action:string) => ({action,...target});

function setup() {
  const dir = mkdtempSync(join(tmp,'isolated-'));
  const db = join(dir,'test.db');
  const time = {now};
  function open() {
    const config = new ConfigStore(db);
    const store = new ActivityStore(config,dir,()=>time.now);
    const {device,admin:management} = activityRoutes(store);
    return {config,store,app:new Hono().route(base,device).route(admin,management)};
  }
  let {app,config,store} = open();
  function reopen() {
    config.activityDatabase().close();
    ({app,config,store} = open());
  }
  const request = (url:string,token:string,method='GET',body?:unknown,headers:Record<string,string>={}) =>
    app.request(url,{method,headers:{...jsonHeaders,authorization:'Bearer '+token,...headers},
      body:Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body)});
  const expect = async (res:Response|Promise<Response>,status=200) => {
    const r = await res;
    const value = await r.json() as any;
    assert.equal(r.status,status,JSON.stringify(value));
    assert.match(r.headers.get('cache-control') ?? '',/no-store/);
    return value;
  };
  const state = (channel='beta') => expect(request(admin+'/state?channel='+channel,adminToken));
  const create = (draft:unknown,status=201) => expect(request(admin+'/releases',adminToken,'POST',draft),status);
  const upload = (kind:string,zip:Buffer,status=201,headers={}) =>
    expect(request(admin+'/uploads/'+kind,adminToken,'PUT',zip,headers),status);
  const add = async (s:typeof a) => {
    for (const kind of ['entry','content'] as const) {
      const file = await upload(kind,s[kind]);
      assert.equal(file.sha256,s.offer.release[kind].sha256);
      assert.equal(file.unpacked_bytes,s.offer.release[kind].unpacked_bytes);
    }
    return create(s.draft);
  };
  let index = 0;
  const issue = (expected_revision:number,data:object,status=200) =>
    expect(request(admin+'/commands',adminToken,'POST',{
      channel:'beta',operation_id:'op'+(++index),expected_revision,reason:'隔离测试',...data,
    }),status);
  const query = (overrides:object={},token=one,status=200) =>
    expect(request(base+'/resolve',token,'POST',{...click,...overrides}),status);
  const event = (overrides:object={},token=one,status=200) =>
    expect(request(base+'/report',token,'POST',{...report,...overrides}),status);
  const start = async () => {
    await add(a);
    await issue(0,register);
    await issue(1,publish);
    assert.deepEqual(await query(),a.offer);
  };
  return {get app(){return app;},get config(){return config;},get store(){return store;},
    reopen,dir,db,request,expect,state,create,upload,add,issue,query,event,time,start};
}

test('T01 T06 一套凭据 A → A2 → 回滚 A → B → 下架，拒旧点击、过期代次和混包',async () => {
  const f = setup();
  await f.start();
  await f.add(a2);
  await f.add(b);
  await f.create(a.draft,409);
  await f.create({...a.draft,release_id:'mixed',content_sha256:b.draft.content_sha256},409);
  await f.create({...a.draft,release_id:'wrong',requires:['pair_v1']},409);
  assert.equal((await f.issue(2,{...publish,release_id:'A2'})).revision,3);
  const update = await f.query({current_release_id:'A',running_release_id:'A'});
  assert.equal(update.running_action,'keep');
  assert.deepEqual(update.release,a2.offer.release);
  assert.equal((await f.request(path,one)).status,403);
  await f.issue(3,{...publish,action:'rollback'});
  const rollback = await f.query({known_revision:3,running_release_id:'A2'});
  assert.equal(rollback.running_action,'stop');
  assert.equal(rollback.revision,4);
  assert.deepEqual(rollback.release,a.offer.release);
  await f.query({known_revision:5},one,409);
  await f.issue(4,{...publish,release_id:'B'});
  assert.equal((await f.query()).reason,'default_changed');
  const next = await f.query({trigger:'idle',activity_id:null,running_release_id:'A'});
  assert.deepEqual(next.release,b.offer.release);
  assert.equal(next.running_action,'keep');
  assert.equal(f.config.effectiveSnapshot(s1).seasonal_activities,undefined);
  await f.issue(5,{action:'offline',activity_id:'pair'});
  const off = await f.query({activity_id:'pair',running_release_id:'B'});
  assert.deepEqual([off.revision,off.action,off.running_action,off.release,off.lease_until_ms],[6,'none','stop',null,null]);
  assert.equal((await f.request(next.release.content.url,one)).status,403);
  assert.equal(f.config.effectiveSnapshot(s1).seasonal_activities,undefined);
});

test('T02 管理鉴权、设备凭据及同号构建渠道交叉检查，名单暂停和恢复',async () => {
  const f = setup();
  for (const [token,status] of [['',401],[one,401],[editor,403],[guest,403]] as const) {
    await f.expect(f.request(admin+'/state?channel=beta',token),status);
    await f.expect(f.request(admin+'/commands',token,'POST',{}),status);
    await f.expect(f.request(admin+'/uploads/entry',token,'PUT',a.entry),status);
  }
  await f.query({},'',401);
  await f.query({},out,403);
  await f.query({sn:s2},one,400);

  assert.equal((await f.query()).action,'blocked');
  await f.add(a);
  await f.issue(0,{...register,sns:[]},409);
  await f.issue(0,register);
  await f.issue(0,{...register,channel:'stable',build:stable},409);
  await f.issue(0,{...register,channel:'stable',sns:[s3]},409);
  await f.issue(0,{...register,channel:'stable',build:stable,sns:[s3]});
  await f.issue(1,{...publish,sns:[]},409);
  await f.issue(1,{...publish,sns:[s3]},409);
  await f.issue(1,publish);
  assert.equal((await f.query({},three)).action,'blocked');
  assert.equal((await f.query(stable,three)).action,'none');
  assert.equal((await f.query(stable,one)).action,'blocked');
  assert.equal((await f.query({product_model:'G1'})).reason,'model_mismatch');
  assert.equal((await f.query({version_name:'unknown'})).action,'blocked');
  assert.equal((await f.query({host_api:2})).action,'blocked');
  assert.equal((await f.query({capabilities:[]})).action,'blocked');
  for (const token of [one,two,three]) assert.equal((await f.request(path,token)).status,403);
  assert.equal((await f.query()).action,'offer');
  await f.issue(2,cmd('pause'));
  assert.equal((await f.query()).action,'offer');
  assert.equal((await f.query({},two)).reason,'paused');
  assert.equal((await f.request(path,two)).status,403);
  assert.equal((await f.request(path,one)).status,200);
  await f.issue(3,publish,409);
  await f.issue(3,cmd('resume'));
  assert.equal((await f.query({},two)).action,'offer');
  await f.issue(4,{...publish,sns:[s1]});
  assert.equal((await f.query({},two)).reason,'not_targeted');
  await f.issue(1,{...publish,channel:'stable',sns:[s3]});
  assert.equal((await f.query(stable,three)).channel,'stable');
  assert.equal((await f.request(path,three)).status,200);
  assert.equal((await f.query({},three)).action,'blocked');
  assert.equal((await f.request(path,three)).status,403);
  await f.issue(5,{...publish,all:true,sns:[]});
  assert.equal((await f.query({},two)).action,'offer');
});

test('T03 T05 预取和点击 ready，租期不跨截止，过期不续旧局',async () => {
  const f = setup();
  await f.add(b);
  await f.issue(0,register);
  const window = {...publish,release_id:'B',start_ms:now+100,end_ms:now+200};
  await f.issue(1,window);
  const prefetched = await f.query({trigger:'boot',activity_id:null});
  assert.equal(prefetched.reason,'prefetch');
  assert.equal(prefetched.release.end_ms,window.end_ms);
  assert.equal(prefetched.lease_until_ms,window.end_ms);
  assert.equal((await f.request(prefetched.release.content.url,one)).status,200);
  await f.query({activity_id:null},one,400);
  await f.query({trigger:'ready',activity_id:null},one,400);
  f.time.now += 100;
  const first = await f.query({activity_id:'pair'});
  const ready = await f.query({activity_id:'pair',trigger:'ready',known_revision:2});
  assert.deepEqual(first,ready);
  assert.equal(first.reason,'eligible');
  f.time.now += 100;
  assert.equal((await f.query({activity_id:'pair',running_release_id:'B'})).reason,'expired');
  assert.equal((await f.request(prefetched.release.content.url,one)).status,403);
  await f.issue(2,{...window,end_ms:null});
  const open = await f.query({activity_id:'pair'});
  assert.equal(open.lease_until_ms,f.time.now+leaseMs);
  f.time.now += leaseMs;
  assert.equal((await f.request(open.release.content.url,one)).status,403);
  assert.equal((await f.query({activity_id:'pair',running_release_id:'B'})).running_action,'stop');
});

test('T04 ZIP 错摘要、截断、超限，GET/HEAD/Range，缓存缺失拒发',async () => {
  const f = setup();
  await f.upload('entry',a.entry,422,{'x-content-sha256':'0'.repeat(64)});
  await f.upload('entry',a.entry.subarray(0,-4),422);
  await f.upload('entry',Buffer.alloc(2097153),413);
  await f.upload('entry',a.entry,422,{'content-length':'42'});
  await f.start();
  await f.upload('entry',a.entry);
  const res = await f.request(path,one,'HEAD');
  assert.equal(res.status,200);
  assert.equal(res.headers.get('etag'),'"'+a.draft.entry_sha256+'"');
  assert.equal(res.headers.get('content-length'),String(a.entry.length));
  assert.equal((await res.arrayBuffer()).byteLength,0);
  for (const [range,start,end] of [['bytes=0-7',0,7],['bytes=8-',8,a.entry.length-1],
    ['bytes=-2',a.entry.length-2,a.entry.length-1],['bytes=7-99999',7,a.entry.length-1]] as const) {
    const r = await f.request(path,one,'GET',undefined,{range});
    assert.equal(r.status,206);
    assert.equal(r.headers.get('content-range'),'bytes '+start+'-'+end+'/'+a.entry.length);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()),a.entry.subarray(start,end+1));
  }
  for (const range of ['bytes=-0','bytes=5-3','bytes=0-1,3-5','bytes=999999-','bytes=-','bad']) {
    const r = await f.request(path,one,'GET',undefined,{range});
    assert.equal(r.status,416);
    assert.equal(r.headers.get('content-range'),'bytes */'+a.entry.length);
  }
  const full = await f.request(path,one,'GET',undefined,{range:'bytes=3-','if-range':'"invalid"'});
  assert.equal(full.status,200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()),a.entry);
  await f.expect(f.request(path.replace(a.draft.entry_sha256,'0'.repeat(64)),one),404);
  const disk = join(f.dir,a.draft.entry_sha256);
  writeFileSync(disk,readFileSync(disk).subarray(1));
  await f.expect(f.request(path,one),503);
  await f.query({},one,503);
  await f.issue(2,publish,503);
  assert.equal((await f.state()).revision,2);
});

test('T06 T07 仅允许历史同一期回滚，不能读新版存档就拒绝切换',async () => {
  const f = setup();
  await f.start();
  await f.add(a2);
  await f.issue(2,{...publish,release_id:'A2',action:'rollback'},409);
  await f.create({...a2.draft,release_id:'A3',save_schema:2,readable_save_schemas:[1,2]});
  await f.create({...a2.draft,release_id:'bad',save_schema:2,readable_save_schemas:[2]});
  await f.create({...a2.draft,release_id:'period',period_id:'other'},400);
  await f.issue(2,{...publish,release_id:'bad'},409);
  await f.issue(2,{...publish,release_id:'A3'});
  assert.equal((await f.issue(3,{...publish,action:'rollback'},409)).error,'incompatible_save');
  await f.issue(3,publish,409);
  assert.equal((await f.state()).revision,3);
  const current = await f.query();
  assert.equal(current.release.release_id,'A3');
  assert.equal(current.release.reward_scope,'local');
});

test('T08 仅获授权的原发行记录可上报，SN 隔离、重复去重、冲突可追溯、重开数据库后保持',async () => {
  const f = setup();
  await f.start();
  await f.event({wallet:1},one,400);
  await f.event({reason:'child name'},one,400);
  await f.event({revision:42},one,403);
  await f.event({},two,403);
  await f.query({},two);
  assert.equal((await f.event()).status,'accepted');
  assert.equal((await f.event()).status,'duplicated');
  assert.equal((await f.event({},two)).status,'accepted');
  assert.equal((await f.event({duration_ms:1},one,409)).error,'event_conflict');
  const db = f.config.activityDatabase();
  assert.equal(db.prepare('SELECT count(*) n FROM activity_conflicts').get()?.n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM activity_reports').get()?.n,2);
  assert.equal(db.prepare('SELECT duplicates FROM activity_reports WHERE sn=?').get(s1)?.duplicates,1);
  const reopened = new ActivityStore(new ConfigStore(f.db),f.dir,()=>now);
  assert.equal(reopened.report(s1,report),'duplicated');
  assert.equal(reopened.state('beta').revision,2);
  assert.equal(reopened.state('beta').stats.find(row=>row.metric==='download.ok')?.count,2);
});

test('T08 首屏可见独立上报，重试不重复计时，不计入激活或进场',async () => {
  const f = setup();
  await f.start();
  const first = {...report,channel:'beta',stage:'first_screen',result:'ok',reason:'ready',duration_ms:620};
  assert.equal((await f.event(first)).status,'accepted');
  f.reopen();
  assert.equal((await f.event(first)).status,'duplicated');
  assert.equal((await f.event({...first,duration_ms:621},one,409)).error,'event_conflict');
  await f.event({...first,stage:'first_frame'},one,400);
  await f.event({...first,duration_ms:-1},one,400);
  await f.event({...first,event_id:'wrong-channel',channel:'stable'},one,403);
  await f.event(first,two,403);

  const {reports,stats} = await f.state();
  assert.deepEqual(reports.map((r:any)=>r.data),[first]);
  assert.equal(reports[0].duplicates,1);
  assert.deepEqual(stats.filter((r:any)=>['first_screen.ok','activate.ok','enter.ok'].includes(r.metric)),
    [{channel:'beta',release:'A',metric:'first_screen.ok',count:1,duration_ms:620}]);
});

test('T09 撤回、旧开关和审计同事务；换入口、旁路构建及其它 SN 隔离',async () => {
  const f = setup();
  await f.start();
  const db = f.config.activityDatabase();
  const legacy = (sn=s1) => (f.config.effectiveSnapshot(sn).seasonal_activities as any)?.[thanksgiving]?.enabled;
  const rev = () => f.config.effectiveSnapshot(s1).revision;
  db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON activity_audit BEGIN SELECT RAISE(ABORT,'test-only'); END;");
  await f.issue(2,cmd('revoke'),503);
  assert.equal(legacy(),undefined);
  assert.equal(rev(),'cfg-0');
  assert.equal((await f.query()).action,'offer');
  db.exec('DROP TRIGGER fail_audit');
  const withdraw = {...cmd('revoke'),operation_id:'withdraw1'};
  const result = await f.issue(2,withdraw);
  assert.deepEqual(await f.issue(2,withdraw),result);
  assert.equal(rev(),'cfg-1');
  assert.equal(legacy(),false);
  assert.equal(legacy(s2),false);
  assert.equal(legacy(s3),undefined);
  await f.issue(2,{...withdraw,reason:'different'},409);
  await f.issue(2,cmd('restore'),409);
  for (const method of ['GET','HEAD']) assert.equal((await f.request(path,one,method)).status,410);
  const blocked = await f.query({running_release_id:'A',trigger:'heartbeat'});
  assert.deepEqual([blocked.action,blocked.running_action,blocked.lease_until_ms],['revoked','stop',null]);
  const latest = (await f.state()).decisions[0];
  assert.deepEqual([latest.action,latest.running,latest.revision,latest.sn_suffix],['revoked','stop',3,s1.slice(-4)]);
  await f.issue(3,publish,409);
  await f.issue(3,register,409);
  assert.equal((await f.event({stage:'revoke'})).status,'accepted');
  await f.issue(3,cmd('restore'));
  assert.equal(rev(),'cfg-2');
  assert.equal(legacy(),true);
  assert.equal((await f.query()).action,'none');
  await f.issue(4,publish);
  assert.equal((await f.request(path,one)).status,403);
  assert.equal((await f.query()).action,'offer');
  await f.add(b);
  await f.issue(5,{...publish,release_id:'B'});
  assert.equal(legacy(),true);
  assert.equal(rev(),'cfg-2');
  await f.issue(6,cmd('revoke'));
  assert.equal(legacy(),false);
  assert.equal((await f.query({activity_id:'pair',running_release_id:'A'})).running_action,'stop');
  assert.equal((await f.query({activity_id:'pair'})).action,'offer');
  const state = await f.state();
  const row = state.audit.find((r:any) => r.data.operation_id === 'withdraw1');
  assert.equal(state.reports[0].data.stage,'revoke');
  assert.equal(row.actor,'admin');
  assert.equal(row.receipt.entry_sha256,a.draft.entry_sha256);
  assert.equal(row.receipt.legacy_revision,1);
  assert.equal(row.receipt.revision,3);
  assert.equal(state.stats.find((r:any) => r.metric === 'revoke.ok').count,1);
});

test('T02 T09 登记替换与并发写，旧名单移出后不影响另一渠道',async () => {
  const f = setup();
  await f.start();
  const pair = await Promise.all([cmd('pause'),cmd('offline')].map((op,i) =>
    f.request(admin+'/commands',adminToken,'POST',{
      ...op,expected_revision:2,operation_id:'concurrent'+i,channel:'beta',reason:'test',
    })));
  assert.deepEqual(pair.map(r => r.status).sort(),[200,409]);
  await f.issue(3,{...register,sns:[s2]});
  await f.issue(0,{...register,build:stable,sns:[s1],channel:'stable'});
  await f.issue(4,cmd('revoke'));
  assert.equal(f.config.effectiveSnapshot(s1).seasonal_activities,undefined);
  assert.equal((await f.request(path,one)).status,403);
  assert.equal((await f.query({},one)).action,'blocked');
  assert.equal((await f.query(stable,one)).action,'none');
});

test('T02 T04 所有设备接口重验台账和凭据撤销状态',async () => {
  const f = setup();
  deviceRegistryStore.add(s4,'synthetic');
  await f.add(a);
  await f.issue(0,{...register,sns:[s4]});
  await f.issue(1,{...publish,sns:[s4]});
  assert.equal((await f.query({},four)).action,'offer');
  deviceRegistryStore.setStatus(s4,'disabled');
  await f.expect(f.request(path,four),403);
  deviceRegistryStore.setStatus(s4,'active');
  deviceRegistryStore.revokeCredentials(s4,'test','synthetic');
  await f.query({},four,401);
  await f.expect(f.request(path,four),401);
  await f.event({},four,401);
});

test('T02 更换登记构建先停投，旧授权不能继续取包或迁给另一构建',async () => {
  const f = setup();
  await f.start();
  const next = {...build,version_code:583};
  await f.issue(2,{...register,build:next});
  assert.equal((await f.request(path,one)).status,403);
  assert.equal((await f.query(next)).action,'none');
  await f.issue(3,publish);
  assert.equal((await f.query()).action,'blocked');
  assert.equal((await f.query(next)).action,'offer');
});

test('T03 T04 通过本机 HTTP 按已报体积上传合成双包及分段读回', async () => {
  const f = setup();
  const listener = serve({fetch:f.app.fetch,hostname:'localhost',port:0});
  try {
    await once(listener,'listening');
    const addr = listener.address();
    assert(addr && typeof addr !== 'string');
    const origin = 'http://localhost:'+addr.port;
    const headers = {authorization:'Bearer '+adminToken,'content-type':'application/zip'};
    const identity = {activity_id:thanksgiving,period_id:a.draft.period_id};
    // Synthetic media headers and zero padding test transport sizes only, never playback.
    const parts = [
      {kind:'entry',size:56033,name:'entry.json',root:{...identity,
        entries:[{tank_id:'default',image:'x.png',hotspot:[0,0,1,1]}]},media:'x.png',head:'\x89PNG\r\n\x1a\n'},
      {kind:'content',size:18329979,name:'activity.json',root:{...identity,primitive:'timeline_v1',
        nodes:[{id:'a',audio:'x.ogg'}]},media:'x.ogg',head:'OggS'},
    ] as const;
    const release = {...a.draft};
    for (const part of parts) {
      const root = {name:part.name,body:JSON.stringify(part.root),store:true};
      const media = {name:part.media,body:Buffer.from(part.head,'latin1'),store:true};
      const overhead = zipMembers([root,media]).length;
      const bytes = zipMembers([root,{...media,body:Buffer.concat([media.body,Buffer.alloc(part.size-overhead)])}]);
      assert.equal(bytes.length,part.size);
      const digest = createHash('sha256').update(bytes).digest('hex');
      const file = await f.expect(fetch(origin+admin+'/uploads/'+part.kind,{
        method:'PUT',headers:{...headers,'x-content-sha256':digest},body:new Uint8Array(bytes),
      }),201);
      assert.equal(file.sha256,digest);
      release[part.kind === 'entry' ? 'entry_sha256' : 'content_sha256'] = digest;
    }
    await f.create(release);
    await f.issue(0,register);
    await f.issue(1,publish);
    const auth = {authorization:'Bearer '+one};
    const offer = await f.expect(fetch(origin+base+'/resolve',{method:'POST',headers:{...auth,...jsonHeaders},body:JSON.stringify(click)}));
    for (const part of parts) {
      const file = offer.release[part.kind];
      const head = await fetch(origin+file.url,{method:'HEAD',headers:auth});
      assert.equal(head.status,200);
      assert.equal(head.headers.get('content-length'),String(part.size));
      const hash = createHash('sha256');
      for (const range of ['bytes=0-511','bytes=512-']) {
        const res = await fetch(origin+file.url,{headers:{...auth,range}});
        assert.equal(res.status,206);
        hash.update(new Uint8Array(await res.arrayBuffer()));
      }
      assert.equal(hash.digest('hex'),file.sha256);
    }
  } finally {
    listener.close();
  }
});

const a2Path = a2.offer.release.entry.url;
const rollout = {...publish,release_id:'A2',sns:[s1]};
const rollback = {...publish,action:'rollback'};

test('复审 T02 暂停后紧急回滚保留已命中资格，原名单、扩名单、全量都不能提前放开',async () => {
  const ranges: {all?:boolean,sns:string[]}[] = [{sns:[s1,s2]},{sns:[s1,s2,s3]},{all:true,sns:[]}];
  for (const range of ranges) {
    const f = setup();
    await f.add(a);
    await f.add(a2);
    await f.issue(0,{...register,sns:[s1,s2,s3]});
    await f.issue(1,publish);
    await f.issue(2,{...publish,release_id:'A2'});
    assert.equal((await f.query()).release.release_id,'A2');
    const pause = {...cmd('pause'),operation_id:'pause'};
    assert.deepEqual(await f.issue(3,pause),await f.issue(3,pause));
    assert.equal((await f.query({},two)).reason,'paused');
    const rollbackOp = {...rollback,...range,operation_id:'back'};
    const result = await f.issue(4,rollbackOp);
    assert.equal(result.revision,5);
    assert.deepEqual(await f.issue(4,rollbackOp),result);
    const safe = await f.query({running_release_id:'A2'});
    assert.deepEqual([safe.release?.release_id,safe.running_action,safe.revision],['A','stop',5]);
    assert.equal((await f.request(path,one,'HEAD')).status,200);
    assert.equal((await f.request(a2Path,one)).status,403);
    const unseen = await f.query({},two);
    assert.deepEqual([unseen.action,(await f.request(path,two,'HEAD')).status],['none',403]);
    assert.equal((await f.query({},three)).action,'none');
    assert.equal((await f.request(path,three)).status,403);
    const state = await f.state();
    assert.equal(state.targets[0].status,'paused');
    assert.deepEqual(state.targets[0].paused_sns,[s1]);
    assert.equal(state.audit.filter((row:any) => row.action === 'rollback').length,1);
    await f.issue(4,cmd('resume'),409);
    await f.issue(5,publish,409);
    const resume = {...cmd('resume'),operation_id:'resume'};
    assert.deepEqual(await f.issue(5,resume),await f.issue(5,resume));
    assert.equal((await f.state()).revision,6);
    assert.equal((await f.query({},two)).release.release_id,'A');
    assert.equal((await f.request(path,two,'HEAD')).status,200);
    assert.equal((await f.query({},three)).action,range.all || range.sns.includes(s3) ? 'offer' : 'none');
  }
});

async function splitRollout() {
  const f = setup();
  await f.add(a);
  await f.add(a2);
  await f.issue(0,{...register,sns:[s1,s2,s3]});
  await f.issue(1,publish);
  for (const token of [one,two]) assert.equal((await f.query({},token)).release.release_id,'A');
  await f.issue(2,rollout);
  return f;
}

test('复审 T02 定向换版保留未升级旧批次，支持续传和 ready，扩围后同版缩量不能回落',async () => {
  const f = await splitRollout();
  const next = await f.query({running_release_id:'A'});
  assert.deepEqual([next.release?.release_id,next.running_action],['A2','keep']);
  const partial = await f.request(path,two,'GET',undefined,{range:'bytes=4-7'});
  const ready = await f.query({trigger:'ready',known_revision:2,current_release_id:'A',running_release_id:'A'},two);
  assert.deepEqual([ready.release?.release_id,ready.running_action,ready.revision,partial.status],['A','keep',3,206]);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()),a.entry.subarray(4,8));
  assert.equal((await f.request(a.offer.release.content.url,two,'HEAD')).status,200);
  assert.equal((await f.request(a2Path,two)).status,403);
  assert.equal((await f.request(path,one)).status,403);
  assert.equal((await f.query({},three)).action,'none');
  for (const url of [path,a2Path]) assert.equal((await f.request(url,three)).status,403);
  const state = await f.state();
  assert.deepEqual(state.audit[0].receipt.scope.sort(),[s1,s2]);
  assert.deepEqual(state.targets[0].retained.map((r:any) => [r.release_id,r.sns]),[['A',[s2]]]);
  await f.issue(3,{...rollout,sns:[s1,s2]});
  assert.equal((await f.request(path,two)).status,403);
  const promoted = await f.query({trigger:'ready',running_release_id:'A'},two);
  assert.deepEqual([promoted.release?.release_id,promoted.running_action],['A2','keep']);
  assert.equal((await f.request(a2Path,two,'HEAD')).status,200);
  await f.issue(4,rollout);
  const removed = await f.query({running_release_id:'A2'},two);
  assert.deepEqual([removed.action,removed.running_action],['none','stop']);
  for (const url of [path,a2Path]) assert.equal((await f.request(url,two)).status,403);
  await f.issue(5,cmd('revoke'));
  assert.equal(f.config.effectiveSnapshot(s2).seasonal_activities,undefined);
});

test('复审 T02 跨批次回滚停止故障局，未升级设备保持安全版，移除后不再授权',async () => {
  const f = await splitRollout();
  await f.query();
  await f.issue(3,{...rollback,sns:[s1]});
  const back = await f.query({running_release_id:'A2'});
  assert.deepEqual([back.release?.release_id,back.running_action],['A','stop']);
  assert.equal((await f.request(a2Path,one)).status,403);
  assert.equal((await f.request(path,two,'HEAD')).status,200);
  const untouched = await f.query({running_release_id:'A'},two);
  assert.deepEqual([untouched.release?.release_id,untouched.running_action],['A','keep']);
  assert.equal((await f.query({},three)).action,'none');
  await f.issue(4,{...register,sns:[s1,s3]});
  assert.equal((await f.query({},two)).action,'blocked');
  await f.issue(5,{...register,sns:[s1,s2,s3]});
  assert.equal((await f.query({},two)).action,'none');
  assert.equal((await f.request(path,two)).status,403);
});

test('复审 T02 暂停、下架、紧急撤回和旧版恢复覆盖所有在投批次',async () => {
  const f = await splitRollout();
  await f.query();
  await f.issue(3,cmd('pause'));
  assert.equal((await f.query({},two)).release?.release_id,'A');
  await f.issue(4,cmd('resume'));
  await f.issue(5,cmd('offline'));
  for (const [token,url] of [[one,a2Path],[two,path]]) {
    assert.equal((await f.query({},token)).action,'none');
    assert.equal((await f.request(url,token)).status,403);
  }
  // Check both immediate withdrawal during play and emergency shutdown after delisting.
  const live = await splitRollout();
  await live.query();
  for (const [env,revision] of [[live,3],[f,6]] as const) {
    const legacy = () => [s1,s2,s3].map(sn =>
      (env.config.effectiveSnapshot(sn).seasonal_activities as any)?.[thanksgiving]?.enabled);
    assert.deepEqual(legacy(),[undefined,undefined,undefined]);
    const receipt = await env.issue(revision,cmd('revoke'));
    assert.deepEqual(receipt.scope.sort(),[s1,s2]);
    assert.deepEqual(legacy(),[false,false,undefined]);
    for (const [token,url,running_release_id] of [[one,a2Path,'A2'],[two,path,'A']]) {
      const result = await env.query({trigger:'heartbeat',running_release_id},token);
      assert.deepEqual([result.action,result.running_action],['revoked','stop']);
      assert.equal((await env.request(url,token)).status,410);
    }
    await env.issue(revision+1,cmd('restore'));
    assert.deepEqual(legacy(),[true,true,undefined]);
    await env.issue(revision+2,rollout);
    assert.equal((await env.query({},two)).action,'none');
  }
});

test('复审 T08 跨渠道同版同序号凭原 offer 区分首报和离线事件，不猜当前渠道',async () => {
  const f = setup();
  await f.start();
  const betaOffer = await f.query();
  assert.equal((await f.event({event_id:'legacy'})).status,'accepted');
  await f.issue(2,{...register,sns:[s2]});
  await f.issue(0,{...register,channel:'stable',build:stable,sns:[s1]});
  await f.issue(1,{...publish,channel:'stable',sns:[s1]});
  const stableOffer = await f.query(stable);
  assert.deepEqual([stableOffer.channel,stableOffer.revision,stableOffer.release.release_id],['stable',2,'A']);
  const send = (data:object) => f.request(base+'/report',one,'POST',{...report,...data});
  const original = await send({});
  const current = {channel:stableOffer.channel,event_id:'new'};
  const accepted = await send(current);
  assert.deepEqual([original.status,accepted.status],[403,200]);
  assert.deepEqual(await original.json(),{error:'ambiguous_grant'});
  assert.deepEqual(await accepted.json(),{status:'accepted'});
  const delayed = {channel:betaOffer.channel,event_id:'delayed'};
  assert.equal((await f.event(delayed)).status,'accepted');
  assert.equal((await f.event(current)).status,'duplicated');
  assert.equal((await f.event({event_id:'legacy'})).status,'duplicated');
  await f.event({...current,channel:'beta'},one,409);
  await f.event({...current,event_id:'unknown',revision:3},one,403);
  await f.query({},two);
  await f.event(current,two,403);
  // SN 2 has a beta grant at revision 3 only. A claimed stable offer cannot substitute.
  await f.event({...current,revision:3},two,403);
  assert.equal((await f.event({...current,revision:3,channel:'beta'},two)).status,'accepted');
  assert.deepEqual((await f.state('stable')).reports.map((r:any)=>r.data.event_id),['new']);
  assert.deepEqual((await f.state()).reports.map((r:any)=>r.data.event_id).sort(),['delayed','legacy','new']);
});

test('复审 T02 回滚后再次分批发布，旧范围不随登记扩张，原批次独立到期', async () => {
  const f = setup();
  await f.start();
  await f.add(a2);
  await f.issue(2,{...publish,all:true,sns:[],end_ms:now+1000});
  await f.query({},two);
  await f.issue(3,rollout);
  await f.query();
  await f.issue(4,{...rollback,sns:[s1],end_ms:now+1000});
  await f.issue(5,rollout);
  await f.issue(6,{...register,sns:[s1,s2,s3]});
  assert.equal((await f.query({},two)).release?.release_id,'A');
  assert.equal((await f.request(path,two,'HEAD')).status,200);
  assert.equal((await f.query({},three)).action,'none');
  f.time.now += 1000;
  assert.equal((await f.query({},two)).reason,'expired');
  assert.equal((await f.request(path,two)).status,403);
  assert.equal((await f.query()).release.release_id,'A2');
});

test('复审 T02 暂停时移除已命中设备，再登记及全量回滚也须重新准入',async () => {
  const f = await splitRollout();
  await f.query();
  await f.issue(3,cmd('pause'));
  await f.issue(4,{...register,sns:[s1,s3]});
  await f.issue(5,{...register,sns:[s1,s2,s3]});
  await f.issue(6,{...rollback,all:true,sns:[]});
  assert.equal((await f.query({},two)).reason,'paused');
  assert.equal((await f.request(path,two)).status,403);
  const persisted = new ActivityStore(new ConfigStore(f.db),f.dir,()=>now);
  assert.equal(persisted.resolve(s2,click).action,'none');
  assert.equal(persisted.resolve(s1,click).action,'offer');
  await f.issue(7,cmd('resume'));
  assert.equal((await f.query({},two)).action,'offer');
});

const boot = {trigger:'boot',activity_id:null};
const runningA = {running_release_id:'A'};
const pairOnly = {...publish,release_id:'B',sns:[s1]};
const bPath = b.offer.release.content.url;
const range = {range:'bytes=3-6'};

test('三审 1 已获 A 未查 A2 即暂停，回滚后仅有效命中可重新授权 A',async () => {
  const f = setup();
  await f.start();
  await f.add(a2);
  await f.issue(2,{...publish,release_id:'A2'});
  f.reopen();
  await f.issue(3,cmd('pause'));
  await f.issue(4,rollback);
  f.reopen();
  assert.equal((await f.request(path,one,'HEAD')).status,403);
  const safe = await f.query();
  assert.deepEqual([safe.action,safe.release?.release_id,(await f.query({},two)).action],['offer','A','none']);
  assert.equal((await f.request(path,one,'HEAD')).status,200);
  assert.equal((await f.request(path,two,'HEAD')).status,403);
  await f.issue(5,{...register,sns:[s2]});
  await f.issue(6,register);
  assert.equal((await f.query()).action,'none');
});

test('三审 1 暂停快照排除过期、失效、撤权和换构建前的授权',async () => {
  for (const mode of ['expired','blocked','revoked','build']) {
    const f = setup();
    await f.start();
    let rev = 2;
    const next = {...build,version_code:600};
    if (mode === 'expired') f.time.now += leaseMs;
    if (mode === 'blocked') await f.query({capabilities:[]});
    if (mode === 'revoked') {
      await f.issue(rev++,cmd('revoke'));
      await f.issue(rev++,cmd('restore'));
      await f.issue(rev++,publish);
    }
    if (mode === 'build') {
      await f.issue(rev++,{...register,build:next});
      await f.issue(rev++,publish);
    }
    await f.issue(rev,cmd('pause'));
    f.reopen();
    assert.equal((await f.query(mode === 'build' ? next : {})).action,'none',mode);
    assert.equal((await f.request(path,one)).status,403);
  }
});

test('三审 2 保留批次 A2 可回滚到已为主批次的 A，A 原设备不受影响',async () => {
  const f = await splitRollout();
  await f.query();
  await f.issue(3,{...publish,sns:[s2]});
  f.reopen();
  await f.issue(4,{...rollback,sns:[s2]},409);
  const op = {...rollback,sns:[s1],operation_id:'retained-fault'};
  const receipt = await f.issue(4,op);
  f.reopen();
  assert.deepEqual(await f.issue(4,op),receipt);
  assert.deepEqual(receipt.faulty_release_ids,['A2']);
  assert.equal((await f.request(a2Path,one,'GET',undefined,range)).status,403);
  assert.equal((await f.request(path,one,'HEAD')).status,403);
  const back = await f.query({running_release_id:'A2'});
  assert.deepEqual([back.running_action,back.release.release_id],['stop','A']);
  assert.equal((await f.query(runningA,two)).running_action,'keep');
  assert.equal((await f.request(path,two,'HEAD')).status,200);
});

test('三审 2 A3 主批次时撤掉保留故障版 A2，漏选的故障设备停用，A3 正常',async () => {
  const f = setup();
  await f.add(a);
  await f.add(a2);
  const a3 = sample('A3');
  await f.add(a3);
  await f.issue(0,{...register,sns:[s1,s2,s3]});
  await f.issue(1,{...publish,all:true,sns:[]});
  await f.query();
  await f.issue(2,{...publish,release_id:'A2'});
  await f.query();
  await f.query({},two);
  await f.issue(3,{...publish,release_id:'A3',sns:[s3]});
  await f.query({},three);
  f.reopen();
  const receipt = await f.issue(4,{...rollback,sns:[s1]});
  f.reopen();
  const affected = await f.query({running_release_id:'A2'});
  const untouched = await f.query({running_release_id:'A3'},three);
  const omitted = await f.query({running_release_id:'A2'},two);
  assert.deepEqual([affected.running_action,untouched.running_action,omitted.action,omitted.running_action],
    ['stop','keep','none','stop']);
  assert.deepEqual(receipt.faulty_release_ids,['A2']);
  assert.deepEqual(receipt.scope.sort(),[s1,s3]);
  assert.equal((await f.request(a2Path,two)).status,403);
  assert.equal((await f.request(a3.offer.release.entry.url,three,'GET',undefined,range)).status,206);
});

test('三审 3 已终止的全量范围不随扩登记或换构建扩大，撤回恢复不写新增设备配置',async () => {
  for (const mode of ['offline','build','offline-build','paused','live']) {
    const f = setup();
    await f.add(a);
    await f.issue(0,{...register,sns:[s1]});
    await f.issue(1,{...publish,all:true,sns:[]});
    await f.query();
    const before = f.config.effectiveSnapshot(s2);
    let rev = 2;
    if (mode.startsWith('offline')) await f.issue(rev++,cmd('offline'));
    if (mode === 'paused') await f.issue(rev++,cmd('pause'));
    f.reopen();
    await f.issue(rev++,{...register,build:mode.includes('build') ? {...build,version_code:600} : build});
    f.reopen();
    for (const action of ['revoke','restore']) {
      const receipt = await f.issue(rev++,cmd(action));
      const enabled = action === 'restore';
      const expected = { [thanksgiving]:{enabled} };
      assert.deepEqual(f.config.effectiveSnapshot(s1).seasonal_activities,expected);
      if (mode === 'live') assert.deepEqual(f.config.effectiveSnapshot(s2).seasonal_activities,expected);
      else assert.deepEqual(f.config.effectiveSnapshot(s2),before,mode+' '+action);
      assert.deepEqual(receipt.scope.sort(),mode === 'live' ? [s1,s2] : [s1]);
      f.reopen();
    }
  }
});

test('三审 4 B 局部换入口，未切换的 A 默认查新、点击、ready、在局和下载保持一致',async () => {
  const f = setup();
  await f.start();
  await f.query({},two);
  await f.add(b);
  await f.issue(2,pairOnly);
  f.reopen();
  const untouched = await f.query({...boot,...runningA},two);
  assert.deepEqual([untouched.release?.release_id,untouched.running_action],['A','keep']);
  for (const trigger of ['click','ready']) assert.equal((await f.query({trigger},two)).release.release_id,'A');
  assert.equal((await f.request(path,two,'HEAD')).status,200);
  assert.equal((await f.request(path,two,'GET',undefined,range)).status,206);
  assert.equal((await f.request(bPath,two)).status,403);
  assert.equal((await f.query({activity_id:'pair'},two)).action,'none');
  const changed = await f.query({...boot,...runningA});
  assert.deepEqual([changed.release.release_id,changed.running_action],['B','keep']);
  assert.equal((await f.query()).reason,'default_changed');
  assert.equal((await f.request(path,one)).status,403);
  await f.issue(3,{action:'offline',activity_id:'pair'});
  f.reopen();
  assert.equal((await f.query(boot)).action,'none');
  assert.equal((await f.query()).action,'none');
  assert.equal((await f.request(path,one)).status,403);
  assert.equal((await f.query(boot,two)).release.release_id,'A');
});

test('三审 4 B 各类拒绝独立裁决 A 在局，B 新租期不得续 A，撤回 A 即停',async () => {
  const f = setup();
  await f.start();
  await f.query({},two);
  await f.add(b);
  f.time.now += 100;
  await f.issue(2,{...pairOnly,end_ms:f.time.now+500});
  const q = {...runningA,activity_id:'pair'};
  const missed = await f.query(q,two);
  const incompatible = await f.query({...q,capabilities:['timeline_v1']});
  await f.issue(3,{action:'pause',activity_id:'pair'});
  const paused = await f.query(q);
  f.time.now += 500;
  const expired = await f.query(q);
  await f.issue(4,{action:'offline',activity_id:'pair'});
  const offline = await f.query(q);
  assert.deepEqual([missed,incompatible,paused,expired,offline].map(r=>[r.action,r.running_action,r.lease_until_ms]),
    ['none','blocked','none','none','none'].map(action=>[action,'keep',null]));
  await f.issue(5,pairOnly);
  assert.equal((await f.query(q)).running_action,'keep');
  f.reopen();
  f.time.now = now+leaseMs;
  assert.equal((await f.query(q)).running_action,'stop');
  await f.issue(6,cmd('revoke'));
  assert.equal((await f.query(q)).running_action,'stop');
  assert.equal((await f.query({...q,version_code:999})).running_action,'stop');
});

test('三审 5 同版延期扩量保留旧断点和暂停资格，不延长原租约',async () => {
  const f = setup();
  await f.add(a);
  await f.issue(0,register);
  await f.issue(1,{...publish,sns:[s1],end_ms:now+1000});
  const original = await f.query();
  assert.equal(original.lease_until_ms,now+1000);
  await f.issue(2,{...publish,end_ms:now+2000});
  f.reopen();
  const part = await f.request(path,one,'GET',undefined,range);
  const paused = await f.issue(3,cmd('pause'));
  assert.deepEqual([part.status,paused.paused_sns],[206,[s1]]);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()),a.entry.subarray(3,7));
  assert.equal((await f.query({},two)).action,'none');
  assert.equal((await f.request(path,two)).status,403);
  f.reopen();
  f.time.now += 1000;
  assert.equal((await f.request(path,one)).status,403);
  const stale = await f.query(runningA);
  assert.deepEqual([stale.action,stale.running_action],['none','stop']);
  await f.issue(4,cmd('resume'));
  assert.equal((await f.query()).lease_until_ms,now+2000);
  await f.issue(5,{...publish,sns:[s2],end_ms:null});
  assert.equal((await f.request(path,one)).status,403);
  assert.equal((await f.query(runningA)).running_action,'stop');
});

test('三审边界 暂停后失效不能借安全版历史授权进入，暂停不能先拿未查过的 A2',async () => {
  for (const mode of ['expired','build','capability','removed']) {
    const f = setup();
    await f.start();
    await f.add(a2);
    await f.issue(2,{...publish,release_id:'A2'});
    await f.issue(3,cmd('pause'));
    assert.equal((await f.query(runningA)).action,'none');
    let rev = 4;
    if (mode === 'expired') f.time.now += leaseMs;
    if (mode === 'build') await f.query({version_code:999});
    if (mode === 'capability') await f.query({capabilities:[]});
    if (mode === 'removed') {
      await f.issue(rev++,{...register,sns:[s2]});
      await f.issue(rev++,register);
    }
    f.reopen();
    await f.issue(rev,rollback);
    const denied = await f.query(runningA);
    assert.deepEqual([denied.action,denied.running_action],['none','stop'],mode);
    assert.equal((await f.request(path,one,'HEAD')).status,403);
  }
});

test('三审边界 换期清除旧授权，回到原期亦须重新命中，不能跨期回滚',async () => {
  const f = setup();
  await f.add(b);
  await f.add(sample('B2',true,'p2'));
  await f.issue(0,register);
  await f.issue(1,pairOnly);
  assert.equal((await f.query(boot)).release.release_id,'B');
  await f.issue(2,{...pairOnly,release_id:'B2'});
  f.reopen();
  assert.equal((await f.issue(3,{...pairOnly,action:'rollback'},409)).error,'invalid_rollback');
  assert.equal((await f.request(bPath,one)).status,403);
  assert.equal((await f.query({...boot,running_release_id:'B'})).running_action,'stop');
  await f.issue(3,pairOnly);
  await f.issue(4,{action:'pause',activity_id:'pair'});
  assert.equal((await f.query(boot)).action,'none');
  assert.equal((await f.request(bPath,one)).status,403);
});

test('三审边界 暂停扩登记后全量回滚，未恢复前旧开关只通知原投放范围',async () => {
  const f = setup();
  await f.start();
  await f.add(a2);
  await f.issue(2,rollout);
  await f.issue(3,cmd('pause'));
  await f.issue(4,{...register,sns:[s1,s2,s3]});
  await f.issue(5,{...rollback,all:true,sns:[]});
  f.reopen();
  assert.equal((await f.query({},three)).action,'none');
  const before = f.config.effectiveSnapshot(s3);
  for (const [rev,action] of ['revoke','restore'].entries()) {
    const receipt = await f.issue(6+rev,cmd(action));
    assert.deepEqual(receipt.scope.sort(),[s1,s2]);
    assert.deepEqual(f.config.effectiveSnapshot(s3),before);
    assert.deepEqual((await f.state()).audit[0].receipt,receipt);
  }
});

test('三审边界 通过本机 HTTP 重放 split.json，验证保留批次回滚、局部换入口和再次授权',async () => {
  const f = setup();
  for (const fixture of [a,a2,b]) await f.add(fixture);
  const listener = serve({fetch:f.app.fetch,hostname:'localhost',port:0});
  try {
    await once(listener,'listening');
    const addr = listener.address();
    assert(addr && typeof addr !== 'string');
    const origin = 'http://localhost:'+addr.port;
    const post = (url:string,token:string,body:object) => f.expect(fetch(origin+url,{
      method:'POST',headers:{...jsonHeaders,authorization:'Bearer '+token},body:JSON.stringify(body),
    }));
    const issue = (i:number) => post(admin+'/commands',adminToken,splitCommands[i]);
    const query = (token:string,run?:string) =>
      post(base+'/resolve',token,{...click,...boot,running_release_id:run});
    const head = async (token:string) => (await fetch(origin+path,{
      method:'HEAD',headers:{authorization:'Bearer '+token},
    })).status;
    await issue(0);
    await issue(1);
    for (const token of [one,two]) assert.equal((await query(token)).release.release_id,'A');
    await issue(2);
    assert.equal((await query(one)).release.release_id,'A2');
    await issue(3);
    const receipt = await issue(4);
    assert.deepEqual(receipt.faulty_release_ids,['A2']);
    assert.deepEqual(await issue(4),receipt);
    assert.equal((await query(one,'A2')).running_action,'stop');
    await issue(5);
    assert.deepEqual([await head(one),await head(two)],[403,200]);
    assert.equal((await query(one,'A')).release.release_id,'B');
    assert.equal((await query(two,'A')).release.release_id,'A');
    await issue(6);
    assert.equal((await query(one)).action,'none');
    assert.equal((await query(two)).release.release_id,'A');
    await f.issue(7,publish);
    assert.deepEqual([await head(one),await head(two)],[403,200]);
    assert.equal((await query(one)).release.release_id,'A');
    assert.equal(await head(one),200);
  } finally {
    listener.close();
  }
});

test('三审边界 旧格式 all 策略重开后按原登记和审计还原通知范围',async () => {
  for (const changeBuild of [true,false]) {
    const f = setup();
    await f.add(a);
    await f.issue(0,{...register,sns:[s1]});
    await f.issue(1,{...publish,all:true,sns:[]});
    let rev = 2;
    if (!changeBuild) await f.issue(rev++,cmd('offline'));
    await f.issue(rev++,{...register,build:changeBuild ? {...build,version_code:600} : build});
    // Simulate the persisted 5243b817 shape: channel pointer and implicit all.
    const db = f.config.activityDatabase();
    const old = JSON.parse(String(db.prepare('SELECT data FROM activity_policy WHERE channel=?').get('beta')!.data));
    delete old.entries;
    old.targets[0].sns = [];
    db.prepare('UPDATE activity_policy SET data=? WHERE channel=?').run(JSON.stringify(old),'beta');
    f.reopen();
    assert.deepEqual((await f.issue(rev++,cmd('revoke'))).scope,[s1]);
    assert.deepEqual((await f.issue(rev,cmd('restore'))).scope,[s1]);
    assert.equal(f.config.effectiveSnapshot(s2).revision,'cfg-0');
  }
});

test('三审边界 回滚安全版与原批次截止日不同，再同版延期均可续传且租期独立',async () => {
  const f = await splitRollout();
  await f.query();
  await f.issue(3,{...rollback,sns:[s1],end_ms:now+1000});
  assert.equal((await f.query()).lease_until_ms,now+1000);
  assert.equal((await f.request(path,two,'HEAD')).status,200);
  await f.issue(4,publish);
  f.reopen();
  for (const token of [one,two]) assert.equal((await f.request(path,token,'GET',undefined,range)).status,206);
  f.time.now += 1000;
  assert.equal((await f.request(path,one)).status,403);
  assert.equal((await f.request(path,two)).status,200);
});

const heartbeat = {trigger:'heartbeat',...runningA,current_release_id:'A',request_id:'original'};

test('感恩节旧档无自然截止，单机投放到点停止查新、入场、保活和下载',async () => {
  const f = setup();
  await f.add(a);
  await f.issue(0,register);
  const cutoff = now+1000;
  await f.issue(1,{...publish,sns:[s1],end_ms:cutoff});
  const other = await f.query({},two);
  assert.deepEqual([other.reason,other.release,other.lease_until_ms],['not_targeted',null,null]);
  assert.equal((await f.request(path,two)).status,403);

  f.time.now = cutoff-1;
  const queries = [{trigger:'heartbeat',activity_id:null},click,{trigger:'ready'},heartbeat];
  for (const q of queries) {
    const offer = await f.query(q);
    assert.deepEqual([offer.action,offer.reason,offer.lease_until_ms],['offer','eligible',cutoff]);
    const {activity_id,period_id,start_ms,end_ms} = offer.release;
    assert.deepEqual([activity_id,period_id,start_ms,end_ms],['thanksgiving-2026','legacy-20261126',1795622400000,null]);
    if (q === heartbeat) assert.equal(offer.running_action,'keep');
  }
  assert.equal((await f.state()).targets[0].end_ms,cutoff);
  assert.equal((await f.request(path,one)).status,200);

  f.time.now = cutoff;
  for (const q of queries) {
    const expired = await f.query(q);
    assert.deepEqual([expired.action,expired.reason,expired.release,expired.lease_until_ms,expired.running_action],
      ['none','expired',null,null,'stop']);
  }
  assert.equal((await f.request(path,one)).status,403);
  assert.equal((await f.request(a.offer.release.content.url,one,'GET',undefined,range)).status,403);
});

test('四审 1 原局到期后重传、换请求号、同版新授权和重开库均不得续旧局', async () => {
  const f = setup();
  await f.start();
  const valid = await f.query({...heartbeat,request_id:'valid'});
  f.time.now += leaseMs;
  const first = await f.query(heartbeat);
  const retry = await f.query(heartbeat);
  const other = await f.query({...heartbeat,request_id:'other'});
  const next = await f.query({trigger:'ready',request_id:'new'});
  assert.equal(next.action,'offer');
  assert.equal((await f.request(path,one,'HEAD')).status,200);
  f.reopen();
  const after = await f.query(heartbeat);
  assert.deepEqual([valid,first,retry,other,after].map(r=>r.running_action),
    ['keep','stop','stop','stop','stop']);
});

async function oldPausedRollback() {
  const f = setup();
  await f.add(a);
  await f.add(a2);
  await f.issue(0,{...register,sns:[s1]});
  await f.issue(1,{...publish,sns:[s1]});
  await f.issue(2,rollout);
  const original = await f.query();
  assert.equal(original.release.release_id,'A2');
  await f.issue(3,cmd('pause'));
  await f.issue(4,register);
  await f.issue(5,{...rollback,all:true,sns:[]});
  // 5243b817 persisted only paused_sns. A2 is now stopped by rollback.
  // Its receipt has the wider requested scope and no fault list or deadline.
  const db = f.config.activityDatabase();
  const p = JSON.parse(String(db.prepare('SELECT data FROM activity_policy WHERE channel=?').get('beta')!.data));
  const t = p.targets[0];
  const {activity_id,status,paused_sns,release_id,start_ms,end_ms,generation} = t;
  assert.deepEqual(paused_sns,[s1]);
  const batch = {release_id,start_ms,end_ms,generation,all:true,sns:[]};
  delete p.entries;
  delete p.running;
  p.targets = [{...batch,activity_id,status,paused_sns,retained:[]}];
  db.prepare('UPDATE activity_policy SET data=? WHERE channel=?').run(JSON.stringify(p),'beta');
  const r = JSON.parse(String(db.prepare("SELECT receipt FROM activity_audit WHERE action='rollback'").get()!.receipt));
  delete r.faulty_release_ids;
  r.batches = [batch];
  db.prepare("UPDATE activity_audit SET receipt=? WHERE action='rollback'").run(JSON.stringify(r));
  f.reopen();
  return f;
}

test('四审 2 旧服务端暂停中扩大登记再全量回滚，升级重开库保留已命中和原通知范围', async () => {
  const f = await oldPausedRollback();
  f.time.now += 100;
  const safe = await f.query({running_release_id:'A2'});
  const unseen = await f.query({},two);
  const head = (await f.request(path,two,'HEAD')).status;
  f.reopen();
  const revoked = await f.issue(6,cmd('revoke'));
  const off = [s1,s2].map(sn=>f.config.effectiveSnapshot(sn).revision);
  f.reopen();
  const restored = await f.issue(7,cmd('restore'));
  const on = [s1,s2].map(sn=>f.config.effectiveSnapshot(sn).revision);
  assert.deepEqual([safe.release?.release_id,safe.running_action,safe.lease_until_ms,unseen.action,head,
    revoked.scope,off,restored.scope,on],['A','stop',now+leaseMs,'none',403,
    [s1],['cfg-1','cfg-0'],[s1],['cfg-2','cfg-0']]);
});

async function pausedSwitch(sns = [s1,s2]) {
  const f = setup();
  await f.start();
  await f.add(a2);
  await f.add(b);
  await f.issue(2,{...publish,release_id:'A2'});
  await f.query({},two);
  await f.issue(3,pairOnly);
  assert.equal((await f.query(boot)).release.release_id,'B');
  await f.issue(4,cmd('pause'));
  const op = {...rollback,sns,operation_id:'targeted-back'};
  const receipt = await f.issue(5,op);
  f.reopen();
  assert.deepEqual(await f.issue(5,op),receipt);
  return f;
}

test('四审 3 暂停期间定向回滚 A，恢复后两台均切 A，重放不变，原 B 只能按旧租约收尾',async () => {
  const f = await pausedSwitch();
  assert.equal((await f.query(boot)).release.release_id,'B');
  assert.equal((await f.query()).action,'none');
  assert.equal((await f.request(path,one,'HEAD')).status,403);
  assert.equal((await f.query({running_release_id:'A2'},two)).running_action,'stop');
  const op = {...cmd('resume'),operation_id:'resume-selected'};
  const receipt = await f.issue(6,op);
  f.reopen();
  assert.deepEqual(await f.issue(6,op),receipt);
  const first = await f.query({...boot,running_release_id:'B'});
  const second = await f.query(boot,two);
  assert.deepEqual([first.release?.release_id,second.release?.release_id],['A','A']);
  assert.equal(first.running_action,'keep');
  for (const token of [one,two]) {
    for (const trigger of ['click','ready']) assert.equal((await f.query({trigger},token)).release.release_id,'A');
    assert.equal((await f.request(path,token,'GET',undefined,range)).status,206);
    assert.equal((await f.request(bPath,token,'HEAD')).status,403);
    assert.equal((await f.query({activity_id:'pair'},token)).action,'none');
  }
});

test('四审 1 有效心跳不滚动续租，退出后重新点击可合法入场和取包',async () => {
  const f = setup();
  await f.start();
  f.time.now += leaseMs-1;
  const active = await f.query({...heartbeat,request_id:'before'});
  assert.deepEqual([active.running_action,active.lease_until_ms],['keep',now+leaseMs]);
  f.reopen();
  f.time.now++;
  assert.equal((await f.query(heartbeat)).running_action,'stop');
  assert.equal((await f.request(path,one,'HEAD')).status,403);
  const refreshed = await f.query({...boot,request_id:'idle-check'});
  assert.equal(refreshed.lease_until_ms,now+2*leaseMs);
  assert.equal((await f.query({...heartbeat,request_id:'late'})).running_action,'stop');
  const entry = await f.query({request_id:'next-click'});
  assert.equal(entry.action,'offer');
  f.reopen();
  assert.equal((await f.query(heartbeat)).running_action,'stop');
  assert.equal((await f.query({...heartbeat,request_id:'new-round'})).running_action,'keep');
  assert.equal((await f.request(path,one,'GET',undefined,range)).status,206);
});

test('四审 2 旧样库证据不足或已过期不补资格，显式恢复才准入新增设备',async () => {
  for (const mode of ['expired','missing']) {
    const f = await oldPausedRollback();
    if (mode === 'expired') f.time.now += leaseMs;
    else f.config.activityDatabase().exec("UPDATE activity_audit SET receipt='{}' WHERE action='pause'");
    f.reopen();
    assert.equal((await f.query()).action,'none');
    assert.equal((await f.request(path,two,'HEAD')).status,403);
    await f.issue(6,cmd('resume'));
    assert.equal((await f.query(boot,two)).release?.release_id,'A');
  }
});

test('四审 3 恢复不覆盖漏选设备、已撤权设备或暂停后重新指定的 B',async () => {
  for (const mode of ['omitted','removed','later']) {
    const f = await pausedSwitch(mode === 'omitted' ? [s2] : [s1,s2]);
    let rev = 6;
    if (mode === 'later') await f.issue(rev++,pairOnly);
    if (mode === 'removed') {
      await f.issue(rev++,{...register,sns:[s2]});
      await f.issue(rev++,register);
    }
    f.reopen();
    await f.issue(rev,cmd('resume'));
    const next = await f.query(boot);
    assert.equal(next.release?.release_id,mode === 'removed' ? undefined : 'B',mode);
    assert.equal((await f.query(boot,two)).release?.release_id,'A');
    assert.equal((await f.request(path,one,'HEAD')).status,403);
  }
});

const sha = (body:Buffer) => createHash('sha256').update(body).digest('hex');
function hostFixture(version:string, dir?:string) {
  const zip = dir ? {
    entry:readFileSync(join(dir,'G2-20261228-'+version+'-entry.zip')),
    content:readFileSync(join(dir,'G2-20261228-'+version+'-content.zip')),
  } : hostPackages(version);
  const identity = version==='b'
    ? {activity_id:dir ? 'sample-pairs':'pair',period_id:dir ? 'permanent':'p1'}
    : target;
  const draft = {...(version==='b' ? b : a).draft,...identity,release_id:'lab-'+version,
    entry_sha256:sha(zip.entry),content_sha256:sha(zip.content)};
  const {release_id,activity_id,period_id,entry_sha256,content_sha256} = draft;
  return {zip,draft,row:{release_id,activity_id,period_id,entry_sha256,content_sha256}};
}

function withPairs(path:string) {
  process.env.ACTIVITIES_RELEASE_PAIRS_FILE = path;
  try { return setup(); }
  finally { delete process.env.ACTIVITIES_RELEASE_PAIRS_FILE; }
}

test('宿主清单独立加载，拒绝缺失、重复、身份错绑、请求自证和双向跨格式',async () => {
  const {zip,draft,row} = hostFixture('a');
  const path = join(tmp,'bad-pairs.json');
  for (const invalid of [[row,row],[{...row,entry_sha256:'bad'}],[{...row,extra:true}]]) {
    writeFileSync(path,JSON.stringify(invalid));
    assert.throws(()=>loadReleasePairs(path));
  }
  const empty = setup();
  await empty.upload('entry',zip.entry);
  await empty.upload('content',zip.content);
  await empty.create({...draft,pairs:[row]},400);
  assert.equal((await empty.create(draft,409)).error,'manifest_mismatch');

  const rows = [
    {...row,activity_id:'other'}, {...row,release_id:'period',period_id:'other'},
    {...row,release_id:'cross1',entry_sha256:a.draft.entry_sha256},
    {...row,release_id:'cross2',content_sha256:a.draft.content_sha256},
  ];
  writeFileSync(path,JSON.stringify(rows));
  const f = withPairs(path);
  for (const kind of ['entry','content'] as const) {
    await f.upload(kind,zip[kind]);
    await f.upload(kind,a[kind]);
  }
  for (const {release_id,entry_sha256,content_sha256} of rows) {
    assert.equal((await f.create({...draft,release_id,entry_sha256,content_sha256},409)).error,'manifest_mismatch');
  }
  await f.create({...a.draft,release_id:row.release_id},409);
  assert.deepEqual((await f.state()).releases,[]);
  // Pre-compatibility rows have no format. Pair one with a newly uploaded generic archive.
  f.config.activityDatabase().prepare("UPDATE activity_archives SET data=json_remove(data,'$.format') WHERE sha=?")
    .run(a.draft.entry_sha256);
  await f.create(a.draft);
});

test('宿主双包 HTTP 上传、拒绝同期串包与版本错绑、查新下载 A → A2 → 回滚 A → B',async () => {
  const fixtures = ['a','a2','b'].map(v=>hostFixture(v,labDir));
  const [first,next,last] = fixtures.map(f=>f.draft);
  const synthetic = join(tmp,'host-pairs.json');
  if (labDir) assert(labPairs,'实包回放必须独立提供 ACTIVITIES_RELEASE_PAIRS_FILE');
  else writeFileSync(synthetic,JSON.stringify(fixtures.map(f=>f.row)));
  const f = withPairs(labDir ? labPairs! : synthetic);
  const listener = serve({fetch:f.app.fetch,hostname:'localhost',port:0});
  try {
    await once(listener,'listening');
    const address = listener.address();
    assert(address && typeof address !== 'string');
    const origin = 'http://localhost:'+address.port;
    const post = (url:string,body:object,status=200) => f.expect(fetch(origin+url,{
      method:'POST',headers:{...jsonHeaders,authorization:'Bearer '+(url.startsWith(admin) ? adminToken : one)},
      body:JSON.stringify(body),
    }),status);
    for (const {zip,draft} of fixtures) {
      for (const kind of ['entry','content'] as const) {
        const file = await f.expect(fetch(origin+admin+'/uploads/'+kind,{
          method:'PUT',headers:{authorization:'Bearer '+adminToken,'content-type':'application/zip'},
          body:new Uint8Array(zip[kind]),
        }),201);
        assert.equal(file.format,'host');
        assert.equal(file.sha256,draft[kind==='entry'?'entry_sha256':'content_sha256']);
        if (kind==='content') assert.equal(file.primitive,draft.requires[0]);
      }
    }
    for (const bad of [
      {...first,content_sha256:next.content_sha256},{...next,content_sha256:first.content_sha256},
      {...first,release_id:next.release_id},{...next,release_id:first.release_id},
      {...last,release_id:'unlisted'},{...first,requires:['pair_v1']},
    ]) assert.equal((await post(admin+'/releases',bad,409)).error,'manifest_mismatch');
    assert.deepEqual((await f.state()).releases,[]);
    for (const {draft} of fixtures) await post(admin+'/releases',draft,201);
    let revision = 0;
    async function command(data:object) {
      const result = await post(admin+'/commands',{channel:'beta',operation_id:'lab'+revision,
        reason:'隔离回放',expected_revision:revision,...data});
      assert.equal(result.revision,++revision);
      return result;
    }
    await command(register);
    const cutoff = now+1000;
    for (const [i,draft] of [first,next,first,last].entries()) {
      const rollback = i===2;
      const result = await command({...publish,action:rollback?'rollback':'publish',release_id:draft.release_id,end_ms:cutoff});
      if (rollback) assert.deepEqual(result.faulty_release_ids,[next.release_id]);
      const query = {...click,activity_id:draft.activity_id,known_revision:revision-1,capabilities:draft.requires,
        running_release_id:rollback ? next.release_id : null};
      const offer = await post(base+'/resolve',query);
      assert.equal(offer.revision,revision);
      assert.equal(offer.lease_until_ms,cutoff);
      assert.equal(offer.release.end_ms,draft === last ? cutoff : null);
      assert.equal(offer.release.release_id,draft.release_id);
      assert.deepEqual(offer.release.requires,draft.requires);
      if (rollback) assert.equal(offer.running_action,'stop');
      for (const kind of ['entry','content'] as const) {
        const file = offer.release[kind];
        assert.equal(file.sha256,draft[kind==='entry'?'entry_sha256':'content_sha256']);
        const res = await fetch(origin+file.url,{headers:{authorization:'Bearer '+one}});
        assert.equal(res.status,200);
        assert.equal(sha(Buffer.from(await res.arrayBuffer())),file.sha256);
      }
      const ready = await post(base+'/resolve',{...query,trigger:'ready',known_revision:revision});
      assert.equal(ready.release.release_id,draft.release_id);
      assert.equal(ready.release.end_ms,offer.release.end_ms);
      assert.equal(ready.lease_until_ms,cutoff);
    }
  } finally {
    listener.close();
  }
});
