// Two real PNG pixel payloads and a blurred fixture. The cloud provider is replaced by an isolated test reader.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {request, Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setImmediate as nextTick,setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const dir=mkdtempSync(join(tmpdir(),'private-images-')),key=randomBytes(32).toString('hex'),secret=join(dir,'key');
writeFileSync(secret,'local-image-fixture',{mode:0o600});
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'vision-test',BRAIN_WORKER_KEY:key,BRAIN_UPSTREAM_BASE_URL:'https://fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture',BRAIN_PERSONAL_VISION_KEY_FILE:secret});
delete process.env.BRAIN_PERSONAL_VISION_MODEL;
delete process.env.BRAIN_PERSONAL_VISION_PROVIDER;
const profile=join(dir,'providers.json'),profileKey=randomBytes(32).toString('hex');
process.env.PERSONAL_PROVIDERS_FILE=profile;
process.env.PERSONAL_HANDOFF_ENABLED='1';
const setProfile=model=>writeFileSync(profile,JSON.stringify({version:1,revision:1,
  active:{llm:'selected',asr:null,tts:null},profiles:[{id:'selected',name:'test',kind:'llm',driver:'deepseek',
  config:{DEEPSEEK_MODEL:model},secrets:{DEEPSEEK_API_KEY:profileKey}}]}));
const locked='deepseek-v4-flash';
process.env.BRAIN_STRICT_LLM_MODEL=locked;
setProfile(locked);
const generator=`from PIL import Image,ImageDraw,ImageFont,ImageFilter
import io,base64,json
font=ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',32)
out=[]
for index,label in enumerate(['K7','Q4','K7']):
    im=Image.new('RGB',(240,96),'white')
    d=ImageDraw.Draw(im); x=12 if index!=1 else 138
    d.rounded_rectangle((x,52,x+90,88),14,fill='#258734')
    d.text((90,2),label,fill='black',font=font)
    if index==2:im=im.filter(ImageFilter.GaussianBlur(15))
    buf=io.BytesIO();im.save(buf,'PNG');out.append(base64.b64encode(buf.getvalue()).decode())
    if index==0:
        buf=io.BytesIO();im.save(buf,'JPEG',quality=95);jpeg=base64.b64encode(buf.getvalue()).decode()
out.append(jpeg)
print(json.dumps(out))`;
const images=JSON.parse(execFileSync('python3',['-c',generator],{encoding:'utf8'}));
const reader=`from PIL import Image,ImageDraw,ImageFont,ImageChops,ImageStat
import sys,io
im=Image.open(io.BytesIO(sys.stdin.buffer.read())).convert('RGB')
green=lambda x: im.getpixel((x,70))[1]-im.getpixel((x,70))[0]
side='左' if green(55)>green(185) else '右'
patch=im.crop((90,2,142,47)).convert('L');font=ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',32)
scores=[]
for code in ['Q4','K7']:
    target=Image.new('L',patch.size,255);ImageDraw.Draw(target).text((0,0),code,font=font,fill=0)
    scores.append((ImageStat.Stat(ImageChops.difference(patch,target)).mean[0],code))
score,code=min(scores); print(('看不清字符，请放大。' if score>15 else side+'侧，字符是'+code+'。'))`;
const listen=Server.prototype.listen,realFetch=globalThis.fetch;let service,calls=0;
let onUpload,reportedModel='deepseek-flash',override;
Server.prototype.listen=function(port,...args){service=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
globalThis.fetch=async(input,init)=>{
  const ds=process.env.BRAIN_PERSONAL_VISION_PROVIDER==='private-deepseek';
  assert.equal(String(input),ds?'https://api.deepseek.com/v1/chat/completions':'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+(ds?profileKey:'local-image-fixture'));
  assert.equal(init.redirect,'error');
  const payload=JSON.parse(init.body);
  assert.equal(payload.model,ds?locked:'vision-fixture');
  assert.deepEqual(payload.thinking,ds?{type:'disabled'}:undefined);
  assert.deepEqual(payload.response_format,ds?{type:'json_object'}:undefined);
  assert.equal(payload.messages.length,2);
  const content=payload.messages.at(-1).content;assert.equal(content[1].text,'开关在哪里，字符是什么？');
  assert.equal(content.length,2);
  assert.equal(content[0].type,'image_url');const b64=content[0].image_url.url.split(',')[1];calls++;
  if(onUpload){const done=onUpload;onUpload=undefined;done(init.signal);await sleep(5000,undefined,{signal:init.signal});}
  const text=execFileSync('python3',['-c',reader],{input:Buffer.from(b64,'base64'),encoding:'utf8'}).trim();
  const result=override??(text.includes('看不清')?{visibility:'unreadable',answer:'没有能辨认的文字。'}:{visibility:'clear',answer:text});
  return Response.json({...(ds?{model:reportedModel}:{}),choices:[{finish_reason:'stop',message:{content:ds?JSON.stringify(result):text}}]});
};
try{
  await import(pathToFileURL(resolve(process.argv[2])).href);while(!service.listening)await sleep(5);
  const base='http://127.0.0.1:'+service.address().port+'/v1',room='pv-'+randomBytes(16).toString('hex');
  const headers={authorization:'Bearer '+key,'content-type':'application/json','x-personal-session':room};
  const submit=async(path,data,extra={})=>(await realFetch(base+path,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(data)})).json();
  const id=()=>randomBytes(16).toString('hex');
  const authorize=(data,requestId=id(),imageId=id())=>({...data,image:{...data.image,id:imageId},requestId,imageApproval:{requestId,imageId}});
  const signed=image=>submit('/vision',image,{'x-personal-request-id':image.requestId});
  const post=(path,data)=>path==='/vision' && process.env.BRAIN_PERSONAL_VISION_PROVIDER==='private-deepseek' ?
    signed(authorize(data)) : submit(path,data);
  const capability=async()=>(await (await realFetch(base+'/vision',{headers})).json()).enabled;
  assert.equal((await post('/handoff',{op:'open'})).state,'open');
  const inspect=async(data)=>post('/vision',{question:'开关在哪里，字符是什么？',image:{mime:'image/png',data_base64:data}});
  const ask=async(q)=>(await post('/chat/completions',{messages:[{role:'user',content:q}],store:true})).choices[0].message.content;
  assert.equal((await realFetch(base+'/vision')).status,401);
  assert.equal((await (await realFetch(base+'/vision',{headers})).json()).enabled,false);
  assert.match((await inspect(images[0])).text,/未启用/);assert.equal(calls,0);
  process.env.BRAIN_PERSONAL_VISION_MODEL='vision-fixture';
  assert.equal((await (await realFetch(base+'/vision',{headers})).json()).enabled,true);
  assert.match((await inspect(images[0])).text,/左侧.+K7/);
  assert.match((await inspect(images[1])).text,/右侧.+Q4/);
  assert.match((await inspect(images[2])).text,/看不清.+放大/);
  assert.match(await ask('现在我的屏幕上显示什么？'),/这轮没有收到截图/);
  assert.match((await inspect(Buffer.from('not an image').toString('base64'))).text,/没有完整收到/);
  assert.equal(calls,3);
  process.env.BRAIN_PERSONAL_VISION_PROVIDER='private-deepseek';
  assert.equal(await capability(),true);
  assert.match((await inspect(images[0])).text,/左侧.+K7/);
  assert.match((await inspect(images[1])).text,/右侧.+Q4/);
  assert.match((await inspect(images[2])).text,/看不清.+放大/);
  assert.equal(calls,6);
  const image={mime:'image/png',data_base64:images[0]},question='开关在哪里，字符是什么？';
  const packet=authorize({image,question},'a'.repeat(32),'F'.repeat(32));
  const header={'x-personal-request-id':packet.requestId};
  const legacy={image,question};
  for(const [candidate,meta] of [
    [legacy,{}], [legacy,header], [packet,{}],
    [{...packet,imageApproval:null},header],
    [{...packet,imageApproval:{...packet.imageApproval,revoked:true}},header],
    [{...packet,requestId:id()},header],
    [{...packet,imageApproval:{...packet.imageApproval,requestId:id()}},header],
    [{...packet,imageApproval:{...packet.imageApproval,imageId:packet.image.id.toLowerCase()}},header],
    [authorize({image,question},packet.requestId,'F'.repeat(31)),header],
    [authorize({image,question},'A'.repeat(32),packet.image.id),{'x-personal-request-id':'A'.repeat(32)}],
  ]){
    assert.match((await submit('/vision',candidate,meta)).text,/本次发送的确认/);
    assert.equal(calls,6);
  }
  for(const invalid of [null,{...image,mime:'image/jpeg'},{...image,data_base64:Buffer.from(images[0],'base64').subarray(0,33).toString('base64')}]){
    assert.match((await post('/vision',{question,image:invalid})).text,/没有完整收到/);
  }
  const corrupt=Buffer.from(images[0],'base64');corrupt[corrupt.length-1]^=1;
  assert.match((await inspect(corrupt.toString('base64'))).text,/没有完整收到/);
  assert.match((await post('/vision',{image,question:'只在本地处理，不要上传截图'})).text,/没有发送/);
  for(const selected of ['off','unknown']){
    process.env.BRAIN_PERSONAL_VISION_PROVIDER=selected;
    assert.equal(await capability(),false);assert.match((await inspect(images[0])).text,/未启用/);
  }
  process.env.BRAIN_PERSONAL_VISION_PROVIDER='private-deepseek';
  for(const [model,lock] of [[locked,''],['deepseek-v4-pro','deepseek-v4-pro'],['deepseek-flash',locked]]){
    setProfile(model);process.env.BRAIN_STRICT_LLM_MODEL=lock;
    assert.equal(await capability(),false);assert.match((await inspect(images[0])).text,/未启用/);
  }
  rmSync(profile);process.env.BRAIN_STRICT_LLM_MODEL=locked;
  assert.equal(await capability(),false);assert.match((await inspect(images[0])).text,/未启用/);
  setProfile(locked);assert.equal(await capability(),true);
  assert.match(await ask('现在我的屏幕上显示什么？'),/这轮没有收到截图/);
  assert.equal(calls,6);
  // Begin an actual chunked POST, then interrupt the room before the image finishes arriving.
  const late=authorize({image,question});
  const body=JSON.stringify(late);
  const receiving=new Promise(resolve=>service.once('request',incoming=>incoming.once('data',resolve)));
  const req=request(base+'/vision',{method:'POST',headers:{...headers,'x-personal-request-id':late.requestId}});
  const lateResult=new Promise((resolve,reject)=>{
    req.on('error',reject);
    req.on('response',response=>{response.resume();response.on('end',()=>resolve(response.statusCode));});
  });
  req.write(body.slice(0,30));await receiving;await nextTick();
  await ask('现在我的屏幕上显示什么？');
  req.end(body.slice(30));assert.equal(await lateResult,409);assert.equal(calls,6);
  assert.match((await signed(late)).text,/已用过/);assert.equal(calls,6);
  // Once the provider has the bytes, the later turn must cancel its request and suppress its reply.
  const started=new Promise(resolve=>{onUpload=resolve;});
  const pending=post('/vision',{image,question});
  const providerSignal=await Promise.race([started,sleep(2500,undefined,{ref:false}).then(()=>{throw Error('image never dispatched');})]);
  // A legacy V23 packet arriving late must not cancel an approved in-flight picture.
  assert.match((await submit('/vision',legacy,header)).text,/本次发送的确认/);
  assert.equal(providerSignal.aborted,false);assert.equal(calls,7);
  await ask('关闭外部搜索');
  assert.equal(providerSignal.aborted,true);assert.equal((await pending).error,'image_cancelled');
  assert.equal(await capability(),false);assert.match((await inspect(images[1])).text,/未启用/);
  assert.equal(calls,7);assert.equal((await post('/handoff',{op:'retire'})).state,'retired');
  const otherRoom='pv-'+randomBytes(16).toString('hex');
  headers['x-personal-session']=otherRoom;
  assert.equal((await post('/handoff',{op:'open'})).state,'open');
  reportedModel='unselected-model';
  assert.match((await inspect(images[0])).text,/没有给出可用结果/);
  assert.equal(calls,8);
  const jpeg=Buffer.from(images[3],'base64'),scan=jpeg.indexOf(Buffer.from([255,218]));assert.ok(scan>0);
  const noScan=Buffer.concat([jpeg.subarray(0,scan),Buffer.from([255,217])]);
  assert.match((await post('/vision',{question,image:{mime:'image/jpeg',data_base64:noScan.toString('base64')}})).text,/没有完整收到/);
  assert.equal(calls,8);
  reportedModel='deepseek-flash';
  assert.match((await post('/vision',{question,image:{mime:'image/jpeg',data_base64:images[3]}})).text,/左侧.+K7/);
  override={visibility:'partial',answer:'左侧有开关，字符看不清。'};
  assert.match((await inspect(images[0])).text,/左侧有开关.+放大/);
  override={visibility:'unknown',answer:'不该送达的猜测'};
  assert.match((await inspect(images[0])).text,/没有给出可用结果/);
  assert.equal(calls,11);override=undefined;
  assert.match((await signed(packet)).text,/左侧.+K7/);
  assert.equal(calls,12);
  assert.match((await signed(packet)).text,/已用过/);assert.equal(calls,12);
  // Another explicit send in the same room may approve the same pixels again.
  assert.match((await signed(authorize({image,question},id(),packet.image.id))).text,/左侧.+K7/);
  assert.equal(calls,13);
  await ask('现在我的屏幕上显示什么？');
  assert.match((await submit('/vision',legacy,header)).text,/本次发送的确认/);
  assert.match((await signed(packet)).text,/已用过/);assert.equal(calls,13);
  assert.equal((await post('/handoff',{op:'retire'})).state,'retired');
  console.log('PASS legacy DashScope, explicitly locked DeepSeek, reversed images and blur, missing/invalid/private/offline zero extra uploads, pre/post-dispatch cancellation and room retirement');
}finally{
  globalThis.fetch=realFetch;Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
