// Exercise selection, versioned evidence and revocation through the same HTTP endpoints used by the worker.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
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
  const select=async (letter,pages)=>{
    const body={version:letter.repeat(64),name:'使用说明.pdf',pages};
    const response=await fetch(base+'/document',{method:'PUT',headers,body:JSON.stringify(body)});
    assert.deepEqual(await response.json(),{version:body.version,pages:pages.length});
    return body;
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
  console.log('PASS PDF: worker auth, B page 5, absent voltage, isolated room, A page 2, stale disconnect, revoke');
}finally{
  Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
