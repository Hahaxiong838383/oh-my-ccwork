// Three HTTPS browser clients, the private ticket service, a real LiveKit SFU, the Rust room Worker
// and the bundled Brain. All traffic and credentials belong to this disposable loopback run.
const assert=require('node:assert/strict');
const {randomBytes,createHash,X509Certificate}=require('node:crypto');
const {mkdtempSync,writeFileSync,readFileSync,rmSync,openSync,closeSync}=require('node:fs');
const {spawn,execFileSync}=require('node:child_process');
const http=require('node:http'),https=require('node:https'),net=require('node:net');
const {join,resolve,sep,extname}=require('node:path');
const {tmpdir}=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const {setTimeout:delay}=require('node:timers/promises');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const edgeDir=__dirname,webDir=resolve(edgeDir,'../../web/personal');
const artifact=key=>{assert.ok(process.env[key],key+' is required');return resolve(process.env[key]);};
const livekit=artifact('LIVEKIT_SERVER'),binary=artifact('PERSONAL_WORKER_BIN'),brainBundle=artifact('PERSONAL_BRAIN_BUNDLE'),sdk=artifact('LIVEKIT_UMD');
const nightAudio = process.argv.includes('--night-audio');
const apkBackground = process.argv.includes('--apk-background');
const apkInterrupt = process.argv.includes('--apk-interrupt');
const apkModalities = process.argv.includes('--apk-modalities');
const apkHandoff = apkBackground || apkInterrupt || apkModalities || process.argv.includes('--apk-handoff');
const withSpeech = nightAudio || apkHandoff;
let speechProfile;
if (withSpeech) {
  const config=JSON.parse(readFileSync(artifact('PERSONAL_PROVIDERS_FILE'),'utf8'));
  const profiles=['asr','tts'].map(kind=>config.profiles.find(p=>p.kind===kind && p.id===config.active[kind]));
  assert.deepEqual(profiles.map(p=>p?.driver),['doubao_asr','xfyun_tts']);
  const active={asr:profiles[0].id,tts:profiles[1].id,llm:null};
  speechProfile=Buffer.from(JSON.stringify({version:1,revision:config.revision,active,profiles}));
  delete process.env.PERSONAL_PROVIDERS_FILE;
}
const dir=mkdtempSync(join(tmpdir(),'xiaoke-rtc-handoff-')), children=[], servers=[];
const testId='xiaoke-floor-'+randomBytes(5).toString('hex');
const secret=()=>randomBytes(32).toString('hex');
const issuer=secret(),worker=secret(),brainKey=secret(),admin=secret();
const deviceKeys=Object.fromEntries(['phone','web','tablet'].map(id=>[id,'pv1_'+secret()]));
const sockets=new Set(),observed=[];
let browser,db;
function child(name,cmd,args,env={},input){
  const fd=openSync(join(dir,name+'.log'),'w',0o600);
  const proc=spawn(cmd,args,{env:{...process.env,...env},stdio:[input?'pipe':'ignore',fd,fd]});
  if(input)proc.stdin.end(input);
  closeSync(fd);children.push(proc);return proc;
}
async function bind(server,port=0){
  await new Promise((done,fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',done);});
  return server.address().port;
}
async function port(){
  const socket=net.createServer();const p=await bind(socket);await new Promise(done=>socket.close(done));return p;
}
async function until(test,label,ms=18000){
  const deadline=Date.now()+ms;
  while(Date.now()<deadline){if(await test().catch(()=>false))return;await delay(100);}
  throw Error(label);
}
async function main(){
  // The production Brain route is fixed. Leave a pre-existing service alone.
  const probe=net.createServer();await bind(probe,8080);await new Promise(done=>probe.close(done));
  const rtcPort=await port(),media=await port(),ticketPort=await port();
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(dir,'tls.key'),'-out',join(dir,'tls.crt'),'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,DNS:pa.hahaxiong.cc,IP:127.0.0.1'],{stdio:'ignore'});
  const paths={'/talk/':'index.html','/talk/voice.js':'voice.js','/talk/handoff.js':'handoff.js','/talk/style.css':'style.css'};
  const apkAssets=apkHandoff?{previous:artifact('APK_PREVIOUS_ASSETS'),candidate:artifact('APK_CANDIDATE_ASSETS')}:{};
  const mime={'.js':'application/javascript','.css':'text/css','.html':'text/html; charset=utf-8','.png':'image/png','.json':'application/json'};
  function route(req,res){
    const path=new URL(req.url,'http://localhost').pathname;
    const apk=apkHandoff && path.match(/^\/night-app\/(previous|candidate)\/(.+)$/);
    if(apk){
      const directory=apkAssets[apk[1]],file=resolve(directory,decodeURIComponent(apk[2]));
      if(!file.startsWith(directory+sep)){res.writeHead(404);res.end();return;}
      let content;try{content=readFileSync(file);}catch{res.writeHead(404);res.end();return;}
      res.writeHead(200,{'Content-Type':mime[extname(file)]||'application/octet-stream','X-Fixture-Id':testId});res.end(content);return;
    }
    if(paths[path]||path==='/talk/livekit.js'){
      const file=paths[path]?join(webDir,paths[path]):sdk;
      res.setHeader('Content-Type',path.endsWith('.js')?'application/javascript':path.endsWith('.css')?'text/css':'text/html; charset=utf-8');
      res.setHeader('X-Fixture-Id',testId);res.end(readFileSync(file));return;
    }
    const isEdge=path.startsWith('/api/voice');
    const forward=http.request({host:'127.0.0.1',port:isEdge?ticketPort:rtcPort,path:req.url,method:req.method,headers:req.headers},up=>{
      if(isEdge)observed.push({path,status:up.statusCode});
      res.writeHead(up.statusCode,up.headers);up.pipe(res);
    });forward.on('error',()=>{res.writeHead(502);res.end();});req.pipe(forward);
  }
  function upgrade(req,client,head){
    const upstream=http.request({host:'127.0.0.1',port:rtcPort,path:req.url,headers:req.headers});
    sockets.add(client);client.on('close',()=>sockets.delete(client));client.on('error',()=>{});
    upstream.on('upgrade',(res,stream,extra)=>{
      client.write('HTTP/1.1 101 Switching Protocols\r\n'+Object.entries(res.headers).map(([k,v])=>k+': '+v).join('\r\n')+'\r\n\r\n');
      if(extra.length)client.write(extra);if(head.length)stream.write(head);
      stream.on('error',()=>client.destroy());client.on('close',()=>stream.destroy());stream.on('close',()=>client.destroy());
      client.pipe(stream).pipe(client);
    });upstream.on('response',res=>{res.resume();client.end('HTTP/1.1 '+res.statusCode+' Rejected\r\nConnection: close\r\n\r\n');});
    upstream.on('error',()=>client.destroy());upstream.end();
  }
  const internal=http.createServer(route),site=https.createServer({key:readFileSync(join(dir,'tls.key')),cert:readFileSync(join(dir,'tls.crt'))},route);
  servers.push(internal,site);for(const s of servers)s.on('upgrade',upgrade);
  const workerPort=await bind(internal),webPort=await bind(site,apkHandoff?8666:0),origin=apkHandoff?'https://pa.hahaxiong.cc:8666':'https://127.0.0.1:'+webPort;
  writeFileSync(join(dir,'lk.keys'),'fixture-issuer: '+issuer+'\nfixture-worker: '+worker+'\n',{mode:0o600});
  writeFileSync(join(dir,'rtc.yml'),`port: ${rtcPort}
bind_addresses: ["127.0.0.1"]
key_file: ${join(dir,'lk.keys')}
rtc:
  node_ip: 127.0.0.1
  enable_loopback_candidate: true
  use_external_ip: false
  tcp_port: ${media}
  udp_port: ${media}
room:
  empty_timeout: 20
  departure_timeout: 10
`);
  child('rtc',livekit,['--config',join(dir,'rtc.yml')]);
  await until(async()=>(await fetch('http://127.0.0.1:'+rtcPort)).ok,'SFU startup');
  const initTicket=`import os,sys,json,hmac
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import ticket
ticket.STATE=Path(sys.argv[2], 'ticket.sqlite')
with ticket.database() as db:
    for device,key in json.loads(os.environ['TEST_DEVICES']).items():
        db.execute("INSERT INTO devices(owner,device,digest) VALUES(?,?,?)",('owner',device,ticket.digest(key)))
with ticket.TicketServer(('127.0.0.1',int(sys.argv[3])),ticket.TicketHandler) as srv:
    srv.sfu_port=int(sys.argv[4])
    srv.api_key='fixture-issuer'
    srv.api_secret=os.environ['TEST_ISSUER'].encode()
    srv.worker_scope=hmac.digest(os.environ['TEST_WORKER'].encode(),b'personal-voice/worker-session/v1','sha256')
    srv.serve_forever()`;
  child('ticket','python3',['-B','-c',initTicket,edgeDir,dir,String(ticketPort),String(rtcPort)],{TEST_DEVICES:JSON.stringify(deviceKeys),TEST_ISSUER:issuer,TEST_WORKER:worker,
    PERSONAL_HANDOFF_ENABLED:'1',PERSONAL_EDGE_PUBLIC_URL:origin.replace('https:','wss:')});
  await until(async()=>(await fetch('http://127.0.0.1:'+ticketPort+'/healthz')).ok,'ticket startup');
  writeFileSync(join(dir,'admin.key'),admin,{mode:0o600});
  const brainHost=`import {Server} from 'node:net';import {pathToFileURL} from 'node:url';
const listen=Server.prototype.listen;Server.prototype.listen=function(port,...args){return listen.call(this,8080,'127.0.0.1',...args.slice(1));};
const background = process.env.TEST_BACKGROUND_FIXTURE && (await import(pathToFileURL(process.env.TEST_BACKGROUND_FIXTURE))).default;
const fetchPublic=globalThis.fetch;
globalThis.fetch=async(input,init)=>{
  if(process.env.TEST_PUBLIC_WEATHER && ['https://www.weather.com.cn','https://weathernew.pae.baidu.com','https://wwwapi.moji.com'].includes(new URL(input).origin)) return fetchPublic(input,init);
  if (background) return background.provider(input,init,process.env.BRAIN_DATA_DIR);
  if(process.env.TEST_QUIET_QUOTE && new URL(input).hostname==='fixture.invalid'){
    const body=JSON.parse(init.body);
    if(body.stream===true && body.messages.at(-1)?.content?.includes('小声说是什么意思')){
      const content = process.env.TEST_QUIET_QUOTE==='interrupt' ? '我们今天一起去公园散步。先从东门出发，穿过一条石板铺的小路，再到湖边看看水里的倒影。接下来沿着步道一直往前走，走到木桥的时候稍微停一停。最后我们绕过花园，回到出发时经过的东门。' : '这句话是指降低说话的音量。';
      const chunk=JSON.stringify({model:'fixture',choices:[{delta:{content},finish_reason:'stop'}]});
      return new Response('data: '+chunk+'\\n\\ndata: [DONE]\\n\\n',{headers:{'content-type':'text/event-stream'}});
    }
  }
  throw Error('external provider disabled in private test');
};
await import(pathToFileURL(process.argv[1]).href);`;
  child('brain',process.execPath,['--input-type=module','-e',brainHost,brainBundle],{BRAIN_DATA_DIR:dir,BRAIN_WORKER_KEY:brainKey,BRAIN_OWNER_ID:'owner',TEST_PUBLIC_WEATHER:apkModalities?'1':'',TEST_QUIET_QUOTE:apkInterrupt?'interrupt':nightAudio?'1':'',
    TEST_BACKGROUND_FIXTURE:apkBackground?join(edgeDir,'verify-apk-background.cjs'):'',BRAIN_CPA_WEB_SEARCH:apkBackground?'1':'0',
    BRAIN_CONSOLE_KEY_FILE:join(dir,'admin.key'),BRAIN_UPSTREAM_BASE_URL:'https://fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture',PERSONAL_HANDOFF_ENABLED:'1'});
  await until(async()=>(await fetch('http://127.0.0.1:8080/health')).ok,'Brain startup');
  async function startWorker(){
  const execWorker = withSpeech ? ['python3','-c',
    "import os,sys;fd=os.memfd_create('selected-speech');f=os.fdopen(fd,'wb',closefd=False);f.write(sys.stdin.buffer.read());f.close();os.set_inheritable(fd,True);os.environ['PERSONAL_PROVIDERS_FILE']='/proc/self/fd/'+str(fd);os.execv('/worker',['/worker'])"] : ['/worker'];
  child('worker','docker',['run',...(withSpeech?['-i']:[]),'--rm','--name',testId,'--network','host','--add-host','personal-brain:127.0.0.1','--read-only','--tmpfs','/tmp',
    '--cap-drop','ALL','--security-opt','no-new-privileges','--user','1000:1000','-v',binary+':/worker:ro',
    '-v',(process.env.FLOOR_VAD_MODEL || resolve(edgeDir,'../../rust-worker/assets/silero_vad.onnx'))+':/fixture-vad.onnx:ro','-e','VAD_MODEL_PATH=/fixture-vad.onnx',
    ...Object.keys({LIVEKIT_URL:0,LIVEKIT_API_KEY:0,LIVEKIT_API_SECRET:0,AGENT_NAME:0,PERSONAL_HANDOFF_ENABLED:0,PERSONAL_OWNER_ID:0,LLM_BASE_URL:0,LLM_API_KEY:0,LLM_MODEL:0,WORKER_MAX_JOBS:0}).flatMap(k=>['-e',k]),
    ...(withSpeech?['-e','AGENT_GREETING_ENABLED=0']:[]),
    process.env.FLOOR_TEST_IMAGE || 'docker.m.daocloud.io/library/python:3.12-slim',...execWorker],{
    LIVEKIT_URL:'ws://127.0.0.1:'+workerPort,LIVEKIT_API_KEY:'fixture-worker',LIVEKIT_API_SECRET:worker,AGENT_NAME:'personal-xiaoke',
    PERSONAL_HANDOFF_ENABLED:'1',PERSONAL_OWNER_ID:'owner',LLM_BASE_URL:'http://personal-brain:8080/v1',LLM_API_KEY:brainKey,LLM_MODEL:'personal-brain',WORKER_MAX_JOBS:'2'},speechProfile);
  await until(async()=>/registered|已注册/.test(readFileSync(join(dir,'worker.log'),'utf8')),'Worker registration');
  }
  await startWorker();
  db=new DatabaseSync(join(dir,'profile.sqlite'));
  async function lists(body){const res=await fetch('http://127.0.0.1:8080/internal/console/lists',{method:body?'POST':'GET',headers:{authorization:'Bearer '+admin,'content-type':'application/json'},body:body&&JSON.stringify(body)});assert.ok(res.ok);return res.json();}
  const list1=(await lists({name:'测试单'})).list.id,list2=(await lists({name:'测试单'})).list.id;
  const publicKey=new X509Certificate(readFileSync(join(dir,'tls.crt'))).publicKey.export({type:'spki',format:'der'});
  const fixturePin=createHash('sha256').update(publicKey).digest('base64');
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required',
    ...(apkHandoff?['--no-proxy-server','--host-resolver-rules=MAP pa.hahaxiong.cc 127.0.0.1','--ignore-certificate-errors-spki-list='+fixturePin]:[])]});
  const tabs=await Promise.all(Object.keys(deviceKeys).map(async id=>{
    const p=await browser.newPage({ignoreHTTPSErrors:true});const pageResponse=await p.goto(origin+'/talk/');assert.equal(await pageResponse.headerValue('x-fixture-id'),testId);await p.locator('#device').fill(deviceKeys[id]);return p;
  }));
  if(apkHandoff){
    await require('./verify-apk-handoff.cjs')({browser,origin,ticketPort,deviceKeys,web:tabs[1],standby:tabs[2],lists,
      testId,audioDir:artifact('APK_HANDOFF_AUDIO_DIR'),backgroundDir:apkBackground?dir:null,interrupt:apkInterrupt,modalities:apkModalities});
    if (apkInterrupt) {
      const history = new DatabaseSync(join(dir,'conversations.sqlite'),{readOnly:true});
      try {
        const users = history.prepare("SELECT text FROM conversation WHERE role='user' ORDER BY rowid").all().map(r=>r.text);
        assert.equal(users.length,3,'two narration prompts and one deliberate clock interruption');
        assert.ok(users.slice(0,2).every(text=>/小声说/.test(text)));
        assert.match(users[2],/几点/);
        console.log('PASS isolated Brain history: two narration prompts and one natural clock question; zero extra turns from the tap-mode stimuli');
      } finally { history.close(); }
    }
    const log=readFileSync(join(dir,'worker.log'),'utf8');
    assert.ok(/registered worker/.test(log),'missing private diagnostic: registration');
    assert.ok(/room=pv-[a-f0-9]{32}/.test(log),'missing private diagnostic: room identifier');
    assert.ok(/voice_rust_worker::stt_volc:/.test(log),'missing private diagnostic: ASR source');
    assert.ok(/first_pcm_ms=\d+/.test(log),'missing private diagnostic: first PCM timing');
    const privateTerms=apkBackground?['图书馆','青色书签','现在几点','湿地资料','森林资料']:['几号','旅行清单','重连验收清单','另加苹果'];
    for(const term of privateTerms)assert.ok(!log.includes(term),'private Worker wrote the synthetic conversation to its diagnostic log');
    console.log('PASS private Docker diagnostics: room, speech recognition and first PCM timing present; known synthetic speech and text absent');
    return;
  }
  const [phone,...standby]=tabs;
  if(nightAudio){
    await require('./verify-night-call.cjs')(phone,artifact('NIGHT_RTC_AUDIO_DIR'));
    return;
  }
  let oldTicket;
  phone.on('response',async res=>{
    if(res.url()===origin+'/api/voice/ticket' && res.status()===200 && !oldTicket)oldTicket=await res.json();
  });
  async function send(p,text,match){
    const oldCount=await p.locator('#lines li').count();
    await p.locator('#message').fill(text);await p.locator('#store').check();await p.locator('#send').click({timeout:10000});
    await until(async()=>await p.locator('#lines li').count()>=oldCount+2 || !!(await p.locator('#error').textContent()),'text result missing');
    const result=await p.locator('#lines li').last().textContent();
    assert.match(result,match,text+' -> '+result+' / '+await p.locator('#error').textContent());
  }
  await phone.locator('#connect-text').click();await phone.locator('#compose').waitFor({state:'visible',timeout:15000});
  // Subscribe to the connected browser room alongside its production receiver.
  await phone.evaluate(()=>{
    window.noteReceipts=[];
    active.room.on(LivekitClient.RoomEvent.DataReceived,(bytes,peer,kind,topic)=>{
      if(topic!=='personal.v1.output' || !isWorker(peer))return;
      const frame=JSON.parse(new TextDecoder().decode(bytes));
      if(frame.type==='text_result')window.noteReceipts.push(frame.metadata?.saved_note??null);
    });
  });
  await send(phone,'整理成两条备忘：周三取快递；周五取回电脑',/备忘草稿/);
  db.exec("CREATE TRIGGER fail_note BEFORE INSERT ON personal_note BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  try { await send(phone,'保存笔记',/没能保存/); }
  finally { db.exec('DROP TRIGGER fail_note'); }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM personal_note').get().n,0);
  await send(phone,'保存笔记',/已保存/);
  await send(phone,'读一下我的备忘',/周三取快递/);
  const committed=db.prepare('SELECT id FROM personal_note').all();
  assert.equal(committed.length,1);
  assert.deepEqual(await phone.evaluate(()=>window.noteReceipts),[null,null,committed[0].id,null]);
  console.log('PASS private RTC note save: draft and failed write have no receipt; only the committed note ID reaches the client; read produces no new receipt');
  await send(phone,'测试单加牛奶',/同名/);await send(phone,'选第一份',/牛奶/);
  assert.deepEqual((await lists()).items.find(v=>v.id===list1).items.map(x=>x.text),['牛奶']);
  for(const p of standby){await p.locator('#connect-text').click();await p.getByRole('dialog').waitFor();assert.equal(await p.locator('#lines li').count(),0);}
  assert.equal(await phone.locator('#compose').isVisible(),true);
  // One device cancels and starts again. Only pressing the positive action submits a claim.
  await standby[0].getByRole('button',{name:'留在原设备'}).click();await standby[0].locator('#connect-text').click();await standby[0].getByRole('dialog').waitFor();
  await Promise.all(standby.map(p=>p.getByRole('button',{name:'接到此设备',exact:true}).click()));
  await until(async()=>(await Promise.all(standby.map(p=>p.locator('#compose').isVisible()))).some(Boolean),'winning client connection');
  const winner=(await standby[0].locator('#compose').isVisible())?standby[0]:standby[1];
  const loser=standby.find(p=>p!==winner);
  await until(async()=>!(await phone.locator('#compose').isVisible()),'old RTC disconnected');
  assert.equal(await loser.locator('#compose').isVisible(),false);
  await send(winner,'另加苹果',/苹果/);
  const rows=(await lists()).items;
  assert.deepEqual(rows.find(v=>v.id===list1).items.map(x=>x.text),['牛奶','苹果']);assert.deepEqual(rows.find(v=>v.id===list2).items,[]);
  assert.equal(db.prepare("SELECT count(*) n FROM personal_handoff_room WHERE phase='open'").get().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM personal_handoff_room WHERE phase='retired'").get().n,1);
  assert.ok(observed.some(e=>e.path.endsWith('/worker-session') && e.status===200));assert.ok(observed.some(e=>e.path.endsWith('/ticket')&&e.status===202));
  assert.equal(await loser.locator('#lines li').count(),0);
  console.log('PASS real LiveKit, compiled Rust Worker, three Chromium pages: explicit consent, race, old RTC disconnect, single new Worker, selected list readback and empty standby history');
  // Reconnect the old page with its still-valid short-lived ticket. An SFU join alone
  // must never grant the former device a new serving Worker or the successor's history.
  assert.ok(oldTicket?.token);
  const before=observed.filter(e=>e.path.endsWith('/worker-session')&&e.status===410).length;
  await phone.evaluate(async ticket=>{
    const room=new LivekitClient.Room();window.rejoinedOld=room;
    await room.connect(ticket.url,ticket.token);
  },oldTicket);
  await until(async()=>observed.filter(e=>e.path.endsWith('/worker-session')&&e.status===410).length>before,'stale dispatch was not rejected');
  assert.equal(await phone.evaluate(()=>window.rejoinedOld.remoteParticipants.size),0);
  assert.equal(db.prepare("SELECT count(*) n FROM personal_handoff_room WHERE phase='open'").get().n,1);
  await phone.evaluate(()=>window.rejoinedOld.disconnect());oldTicket=undefined;
  console.log('PASS former device rejoined the SFU using its original unexpired ticket; old dispatch denied, zero serving participants');
  execFileSync('docker',['kill',testId],{stdio:'ignore'});
  await until(async()=>{try{execFileSync('docker',['inspect',testId],{stdio:'ignore'});return false;}catch{return true;}},'crashed Worker removed');
  await startWorker();
  await loser.locator('#connect-text').click();
  await loser.getByRole('button',{name:'接到此设备',exact:true}).click();
  await loser.locator('#compose').waitFor({state:'visible',timeout:25000});
  assert.equal(await winner.locator('#compose').isVisible(),false);
  await send(loser,'另加梨子',/梨子/);
  const afterCrash=(await lists()).items;
  assert.deepEqual(afterCrash.find(l=>l.id===list1).items.map(i=>i.text),['牛奶','苹果','梨子']);
  assert.deepEqual(afterCrash.find(l=>l.id===list2).items,[]);
  assert.equal(db.prepare("SELECT count(*) n FROM personal_handoff_room WHERE phase='open'").get().n,1);
  console.log('PASS killed the active Worker; explicit takeover closed the original SFU room, fenced its Brain and resumed the same list through a replacement Worker');
}
main().catch(e=>{console.error(e.message);if(process.env.FLOOR_KEEP_DIAGNOSTICS==='1')console.error('Private fixture logs:',dir);process.exitCode=1;})
.finally(async()=>{await browser?.close();db?.close();try{execFileSync('docker',['rm','-f',testId],{stdio:'ignore'});}catch{}
  for(const child of children)child.kill();for(const socket of sockets)socket.destroy();for(const s of servers){s.closeAllConnections();s.close();}
  if(process.env.FLOOR_KEEP_DIAGNOSTICS!=='1')rmSync(dir,{recursive:true,force:true});});
