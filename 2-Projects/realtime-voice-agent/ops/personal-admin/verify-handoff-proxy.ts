import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {createServer} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Hono} from 'hono';
import {privateTalk} from './talk-gateway';

const dir=mkdtempSync(join(tmpdir(),'private-talk-proxy-'));
const crt=join(dir,'cert.pem'),key=join(dir,'key.pem'),claim=randomBytes(16).toString('hex');
execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',crt,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1'],{stdio:'ignore'});
const token='Bearer pv1_'+randomBytes(32).toString('hex');
const seen:Array<{gen?:string|string[];claim?:string|string[];origin?:string;custom?:string|string[]}>=[];
const edge=createServer({key:readFileSync(key),cert:readFileSync(crt)},(req,res)=>{
  assert.equal(req.url,'/api/voice/ticket');assert.equal(req.headers.authorization,token);
  seen.push({gen:req.headers['x-personal-handoff-generation'],claim:req.headers['x-personal-handoff-id'],origin:req.headers.origin,custom:req.headers['x-room']});
  res.writeHead(req.headers['x-personal-handoff-id']?202:409,{'content-type':'application/json'});
  res.end(JSON.stringify(req.headers['x-personal-handoff-id']?{state:'releasing'}:{error:'call_active',generation:1}));
});
try{
  await new Promise<void>(done=>edge.listen(0,'127.0.0.1',done));
  const port=(edge.address() as {port:number}).port,upstream='https://127.0.0.1:'+port;
  process.env.TALK_SITE_ORIGIN='https://private.example';
  const app=new Hono();privateTalk(app,upstream+'/healthz',crt);
  async function request(extra:Record<string,string>={}){
    return app.request('/api/voice/ticket',{method:'POST',headers:{authorization:token,origin:process.env.TALK_SITE_ORIGIN!,'x-room':'foreign',...extra}});
  }
  const fresh=await request();assert.equal(fresh.status,409);assert.deepEqual(await fresh.json(),{error:'call_active',generation:1});
  const moving=await request({'x-personal-handoff-id':claim,'x-personal-handoff-generation':'1'});
  assert.equal(moving.status,202);assert.deepEqual(await moving.json(),{state:'releasing'});
  assert.equal((await request({'x-personal-handoff-id':claim})).status,400);
  assert.equal((await request({'x-personal-handoff-id':claim,'x-personal-handoff-generation':'-1'})).status,400);
  assert.equal((await request({origin:'https://another.example'})).status,403);
  assert.deepEqual(seen,[{gen:undefined,claim:undefined,origin:upstream,custom:undefined},{gen:'1',claim,origin:upstream,custom:undefined}]);
  console.log('PASS private Talk gateway via pinned TLS: idle 409 and takeover 202, valid headers only, wrong origin and incomplete claim rejected at gateway');
}finally{
  edge.closeAllConnections();await new Promise<void>(done=>edge.close(()=>done()));rmSync(dir,{recursive:true,force:true});
}
