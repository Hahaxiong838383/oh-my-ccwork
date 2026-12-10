// One writer for the voice command and the owner's existing word panel.
import {createHash, timingSafeEqual} from 'node:crypto';
import {chmodSync, lstatSync, readFileSync, unlinkSync} from 'node:fs';
import {createServer} from 'node:http';
import {connect} from 'node:net';
import {join} from 'node:path';
import {changeRecognition} from './word-publications.ts';

function digest(value:string) { return createHash('sha256').update(value).digest(); }

export async function listenVoiceWords(directory:string, keyFile:string) {
  const socket = join(directory,'voice-words.sock');
  const publication = join(directory,'interaction.json');
  const server = createServer(async (req,res) => {
    const reply = (code:number, body:object) => {
      res.writeHead(code, {'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify(body));
    };
    try {
      const key = readFileSync(keyFile,'utf8').trim();
      if (!/^[a-f0-9]{64}$/.test(key) || !timingSafeEqual(digest(req.headers.authorization??''),digest('Bearer '+key))) {
        return reply(401,{error:'词表授权无效'});
      }
      if (req.method !== 'POST' || req.url !== '/recognition') return reply(404,{error:'无此操作'});
      let size=0; const pieces:Buffer[]=[];
      for await (const piece of req) {
        size+=piece.length;
        if(size>1024) return reply(413,{error:'请求过长'});
        pieces.push(piece);
      }
      let data;
      try { data=JSON.parse(Buffer.concat(pieces).toString()); } catch {return reply(400,{error:'无效请求'});}
      if (!data || !['add','remove'].includes(data.op) || typeof data.word!=='string'
        || data.word!==data.word.trim() || typeof data.id!=='string' || !/^[a-f0-9]{64}$/u.test(data.id))
        return reply(400,{error:'无效词条操作'});
      const result = changeRecognition(publication,data.op,data.word,data.id);
      reply(result.status,result);
    } catch { reply(503,{error:'私人词表暂时不可用'}); }
  });
  const exists = lstatSync(socket,{throwIfNoEntry:false});
  if (exists) {
    if (!exists.isSocket()) throw Error('word socket path occupied');
    const stale = await new Promise<boolean>((resolve,reject)=>{
      const probe=connect(socket);
      probe.once('connect',()=>{probe.destroy();resolve(false);});
      probe.once('error',(e:NodeJS.ErrnoException)=>e.code==='ECONNREFUSED'?resolve(true):reject(e));
    });
    if (!stale) throw Error('word socket already active');
    unlinkSync(socket);
  }
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(socket,()=>{server.off('error',reject);resolve();});
  });
  chmodSync(socket,0o600);
  return server;
}
