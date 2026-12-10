// Exercise selection, versioned evidence and revocation through the same HTTP endpoints used by the worker.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const dir=mkdtempSync(join(tmpdir(),'private-pdf-')), key=randomBytes(32).toString('hex');
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'document-test',BRAIN_WORKER_KEY:key,BRAIN_UPSTREAM_BASE_URL:'https://document-fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture'});
const listen=Server.prototype.listen;
let service;
Server.prototype.listen=function(port,...args){service=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
try{
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while(!service.listening) await delay(5);
  const base='http://127.0.0.1:'+service.address().port+'/v1';
  const room='pv-'+randomBytes(16).toString('hex');
  const headers={authorization:'Bearer '+key,'content-type':'application/json','x-personal-session':room};
  const ask=async (q,r=room)=>{
    const response=await fetch(base+'/chat/completions',{method:'POST',headers:{...headers,'x-personal-session':r},body:JSON.stringify({store:false,messages:[{role:'user',content:q}]})});
    assert.equal(response.status,200);
    return response.json();
  };
  const upload=async body=>{
    const {pages}=body;
    const response=await fetch(base+'/document',{method:'PUT',headers,body:JSON.stringify(body)});
    assert.deepEqual(await response.json(),{version:body.version,pages:pages.length});
    return body;
  };
  const select=(letter,pages)=>upload({version:letter.repeat(64),name:'使用说明.pdf',pages});
  const noEvidence=async question=>{
    const result=await ask(question);
    assert.equal(result.document,undefined,question);
    assert.match(result.choices[0].message.content,/没有查到/,question);
  };
  assert.equal((await fetch(base+'/document',{method:'DELETE'})).status,401);
  const b=await select('b',['封面','','','','请长按复位键 8 秒。']);
  const got=await ask('这份说明书里复位键要按几秒？');
  assert.deepEqual(got.document,{version:b.version,page:5,quote:b.pages[4]});
  const missing=await ask('那电压是多少？');
  assert.equal(missing.document,undefined);
  assert.match(missing.choices[0].message.content,/没有查到/);
  const elsewhere=await ask('说明书怎么复位？','pv-'+randomBytes(16).toString('hex'));
  assert.match(elsewhere.choices[0].message.content,/没有选中/);
  const a=await select('a',['','按住复位键 3 秒。']);
  await fetch(base+'/document',{method:'DELETE',headers:{...headers,'if-match':b.version}});
  assert.deepEqual((await ask('那说明书写的是几秒？')).document,{version:a.version,page:2,quote:a.pages[1]});
  assert.equal((await fetch(base+'/document',{method:'DELETE',headers})).status,200);
  assert.match((await ask('说明书怎么复位？')).choices[0].message.content,/没有选中/);
  const mixed=await select('c',['外接传感器输出电压是 5 V。','风扇\n输入电压：24 V。','双击配网键需要 2 秒。','长按复位键需要 8 秒。']);
  await noEvidence('这份说明书里主机输入电压是多少？');
  await noEvidence('这份说明书里风扇输出电压是多少？');
  await noEvidence('这份说明书里配网键要长按几秒？');
  for(const [q,page] of [['外接传感器输出电压是多少',1],['风扇输入电压是多少',2],['配网键双击几秒',3],['复位键长按几秒',4]]){
    assert.deepEqual((await ask('这份说明书里'+q+'？')).document,{version:mixed.version,page,quote:mixed.pages[page-1]},q);
  }
  console.log('PASS PDF measurements: unrelated subjects, directions and actions have no citation; four addressed facts cite their own pages');
  if(process.argv[3]){
    const name='使用说明.pdf';
    for(const [rev,page,seconds] of [['B',5,8],['A',2,3]]){
      const file=join(process.argv[3],rev,name);
      const version=createHash('sha256').update(readFileSync(file)).digest('hex');
      const pages=execFileSync('pdftotext',['-layout',file,'-'],{encoding:'utf8'}).split('\f');
      assert.equal(pages.pop(),'');
      await upload({version,name,pages});
      const citation=(await ask('这份说明书里复位键要按几秒？')).document;
      assert.equal(citation.version,version);
      assert.equal(citation.page,page);
      assert.ok(pages[page-1].includes(citation.quote));
      assert.match(citation.quote,new RegExp('复位键\\s*'+seconds+'\\s*秒'));
      await noEvidence('这份说明书里配网键要按几秒？');
      await noEvidence('这份说明书里主机输入电压是多少？');
      console.log('PASS real PDF '+rev+' SHA256 '+version+', cited p'+page+' at '+seconds+' seconds and rejected missing part and voltage');
    }
  }
  console.log('PASS PDF: worker auth, B page 5, absent voltage, isolated room, A page 2, stale disconnect, revoke');
}finally{
  Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
