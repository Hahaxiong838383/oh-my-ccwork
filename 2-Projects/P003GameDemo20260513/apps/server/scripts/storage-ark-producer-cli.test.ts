import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,realpathSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {test} from 'node:test';
import {serve} from '@hono/node-server';
import {SignJWT} from 'jose';
import {ArkStore} from '../src/ark/store.js';
import {createArkRoutes} from '../src/ark/routes.js';
import {runArkProducerCli} from './storage-ark-producer-cli.js';

test('external Ark producer CLI reads loadgen-request.json, writes ready/progress/result files, and stops on stop_file',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'p003-t5-ark-cli-')));
 const secret='b'.repeat(64),now=Date.now();
 const identity={sn:'BJP00399999900000001',account_id:'t5-synthetic-0',epoch:1};
 const ark=new ArkStore(join(root,'ark.db'));
 ark.authorize(identity,now-1000);
 const fakeBrainPid=process.pid+10000;
 const routes=createArkRoutes({
  store:()=>ark,
  runtime:()=>({identity:(sn:string)=>sn===identity.sn?identity:null} as any),
  secret:()=>secret,
  ceiling:()=>[identity.sn],
  acceptsCredential:()=>true,
  isAdmin:()=>false,
 });
 const server=serve({
  hostname:'127.0.0.1',
  port:0,
  fetch:async req=>{
   const u=new URL(req.url);
   const r=await routes.fetch(new Request('http://127.0.0.1'+u.pathname.replace(/^\/t5\/ark/,''),req));
   r.headers.set('X-T5-Brain-Pid',String(fakeBrainPid));
   return r;
  },
 });
 if(!server.listening)await once(server,'listening');
 try{
  const port=(server.address() as any).port;
  const token=await new SignJWT({kind:'p003-device'}).setSubject(identity.sn).setProtectedHeader({alg:'HS256'}).setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode(secret));
  writeFileSync(join(root,'client-private.json'),JSON.stringify({url:`http://127.0.0.1:${port}`,tokens:[token]}),{mode:0o600});
  writeFileSync(join(root,'loadgen-request.json'),JSON.stringify({
   version:1,
   loadgen:'external',
   root,
   receiver_pid:process.pid+20000,
   tokens_file:join(root,'client-private.json'),
   started_ms:now,
   continuous_ark:true,
   ark:{
    url:`http://127.0.0.1:${port}/t5/ark/state`,
    brain_pid:fakeBrainPid,
    interval_ms:80,
    duration_ms:10_000,
    ready_file:join(root,'ark-producer-ready.json'),
    stop_file:join(root,'ark-producer-stop.json'),
    progress_file:join(root,'ark-producer-progress.json'),
    result_file:join(root,'ark-producer-result.json'),
   },
  }),{mode:0o600});

  const stopper=setTimeout(()=>writeFileSync(join(root,'ark-producer-stop.json'),JSON.stringify({stop_at_ms:Date.now()})),260);
  const res=await runArkProducerCli(root);
  clearTimeout(stopper);

  assert.equal(res.ok,true);
  assert.ok(res.rounds>=2,`expected >=2 rounds before stop, got ${res.rounds}`);
  assert.equal(res.stopped,true);
  assert.ok(existsSync(join(root,'ark-producer-ready.json')));
  assert.ok(existsSync(join(root,'ark-producer-progress.json')));
  assert.ok(existsSync(join(root,'ark-producer-result.json')));
  const ready=JSON.parse(readFileSync(join(root,'ark-producer-ready.json'),'utf8'));
  assert.equal(ready.pid,process.pid);
  const lines=readFileSync(join(root,'ark-continuous.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
  assert.equal(lines.length,res.rounds);
  assert.equal(lines[0].producer_thread,false);
  assert.equal(lines[0].producer_pid,process.pid);
  assert.equal(lines[0].brain_pid,fakeBrainPid);
  assert.equal(ark.current(identity)?.snapshot.wallets.family_coin,res.rounds-1);
 }finally{
  if('closeAllConnections' in server)server.closeAllConnections();
  await new Promise<void>(r=>server.close(()=>r()));
  ark.close();
  rmSync(root,{recursive:true,force:true});
 }
});
