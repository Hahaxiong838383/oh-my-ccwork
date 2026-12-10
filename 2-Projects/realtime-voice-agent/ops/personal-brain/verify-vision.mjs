// Two real PNG pixel payloads and a blurred fixture. The cloud provider is replaced by an isolated test reader.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const dir=mkdtempSync(join(tmpdir(),'private-images-')),key=randomBytes(32).toString('hex'),secret=join(dir,'key');
writeFileSync(secret,'local-image-fixture',{mode:0o600});
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'vision-test',BRAIN_WORKER_KEY:key,BRAIN_UPSTREAM_BASE_URL:'https://fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture',BRAIN_PERSONAL_VISION_KEY_FILE:secret});
delete process.env.BRAIN_PERSONAL_VISION_MODEL;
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
Server.prototype.listen=function(port,...args){service=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
globalThis.fetch=async(input,init)=>{
  assert.equal(String(input),'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  const payload=JSON.parse(init.body);assert.equal(payload.model,'vision-fixture');
  const content=payload.messages.at(-1).content;assert.equal(content[1].text,'开关在哪里，字符是什么？');
  assert.equal(content[0].type,'image_url');const b64=content[0].image_url.url.split(',')[1];calls++;
  const text=execFileSync('python3',['-c',reader],{input:Buffer.from(b64,'base64'),encoding:'utf8'}).trim();
  return Response.json({choices:[{finish_reason:'stop',message:{content:text}}]});
};
try{
  await import(pathToFileURL(resolve(process.argv[2])).href);while(!service.listening)await sleep(5);
  const base='http://127.0.0.1:'+service.address().port+'/v1',room='pv-'+randomBytes(16).toString('hex');
  const headers={authorization:'Bearer '+key,'content-type':'application/json','x-personal-session':room};
  const post=async(path,data)=>(await realFetch(base+path,{method:'POST',headers,body:JSON.stringify(data)})).json();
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
  await ask('关闭外部搜索');await inspect(images[1]);
  assert.equal(calls,3);
  console.log('PASS actual PNGs left/K7 and right/Q4, blurred text asks to enlarge, no attachment next turn, disabled/privacy/invalid image zero extra calls (isolated pixel reader; no real cloud image upload)');
}finally{
  globalThis.fetch=realFetch;Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
