// Uses the real private chat endpoint and provider parsers. REPORT_LIVE=1 additionally verifies an original article.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const dir=mkdtempSync(join(tmpdir(),'private-evidence-')),key=randomBytes(32).toString('hex');
const headers={authorization:'Bearer '+key,'content-type':'application/json'};
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'evidence-test',BRAIN_WORKER_KEY:key,
  BRAIN_CPA_WEB_SEARCH:'0',BRAIN_UPSTREAM_BASE_URL:'https://fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'mock'});
const listen=Server.prototype.listen,realFetch=globalThis.fetch,clock=Date.now;
const live=process.env.REPORT_LIVE==='1';
const timeOffset=Date.parse('2026-12-05T12:00:00+08:00')-clock();
const story='https://www.stcn.com/article/detail/1234.html',backup='https://finance.eastmoney.com/a/202612049999999999.html';
const title='沪深收盘市场观察';
let service,mode='ok',event='2026年11月27日',external=0;
Server.prototype.listen=function(port,...args){service=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
if(!live){
  Date.now=()=>clock()+timeOffset;
  globalThis.fetch=async (input,opts)=>{
    const u=String(input);external++;
    if(mode==='timeout' && ['www.stcn.com','finance.eastmoney.com'].includes(new URL(u).hostname)) await new Promise((_,reject)=>{
      opts.signal.throwIfAborted();opts.signal.addEventListener('abort',()=>reject(opts.signal.reason),{once:true});
    });
    if(mode==='empty')return new Response('missing',{status:404});
    const stamp=mode==='old'?'2026-11-01':'2026-12-04';
    const sentence=(d,v)=>d+'，上证指数收报'+v+'点，A股当日成交活跃。';
    if(u==='https://www.stcn.com/article/list/gs.html')return new Response('<div class="tt"><a href="/article/detail/1234.html">'+title+'</a></div>');
    if(u===story)return new Response('<div class="detail-title">'+title+'</div><div class="detail-info"><span>'+stamp+' 16:00</span></div><div class="detail-content"><p>'+sentence(event,'3412.50')+'</p></div><div class="detail-content-editor">');
    if(u==='https://finance.eastmoney.com/a/cywjh.html')return new Response('<div class="title"><a href="'+backup+'">'+title+'</a></div>');
    if(u===backup)return new Response('<div id="topbox"><div class="title">'+title+'</div></div><div class="infos"><div class=" item">'+stamp.replace(/(\d+)-(\d+)-(\d+)/,'$1年$2月$3日')+' 16:00</div></div><div class="txtinfos" id="ContentBody"><p>'+sentence(mode==='different'?'2026年11月26日':event,mode==='agree'?'3412.5':'3401.20')+'</p></div><div class="zwothers">');
    if(u.startsWith('https://qt.gtimg.cn/q=')){
      const rows=[['sh000001','上证指数'],['sz399001','深证成指'],['sz399006','创业板指']].map(([id,name])=>{
        const fields=Array(33).fill('');Object.assign(fields,{1:name,2:id.slice(2),3:'3412.50',30:'20261204150000',32:'0.15'});
        return 'v_'+id+'="'+fields.join('~')+'";';
      }).join('\n');
      return new Response(execFileSync('iconv',['-f','UTF-8','-t','GB18030'],{input:rows}));
    }
    throw Error('unexpected test egress');
  };
}
try {
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while(!service.listening) await sleep(5);
  const base='http://127.0.0.1:'+service.address().port;
  const room='pv-'+randomBytes(16).toString('hex');
  const ask=async(text,r=room)=>{
    const res=await realFetch(base+'/v1/chat/completions',{method:'POST',headers:{...headers,'x-personal-session':r},
      body:JSON.stringify({store:true,messages:[{role:'user',content:text}]})});
    assert.equal(res.status,200);
    const result=await res.json();
    return {text:result.choices[0].message.content,sources:result.sources??[]};
  };
  if(live){
    const result=await ask('查一下今天国内股市新闻');
    assert.ok(result.sources.length,'today original unavailable');
    const source=result.sources[0];
    const res=await realFetch(source.url,{redirect:'error',signal:AbortSignal.timeout(6000)});
    assert.ok(res.ok);
    const html=await res.text();assert.ok(html.includes(source.title));
    assert.ok(html.includes(source.published_at.slice(0,10)) || html.includes(source.published_at.slice(0,10).replace(/(\d+)-(\d+)-(\d+)/,'$1年$2月$3日')));
    const cited=result.text.slice(result.text.indexOf('报道，')+3);
    const plain=html.replace(/<[^>]*>/gu,'').replace(/&nbsp;|&#160;/gu,' ').replace(/\s+/gu,' ').trim();
    assert.ok(cited.length>=12 && plain.includes(cited),'voice sentence missing from original article');
    const cn=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    assert.equal(source.published_at.slice(0,10),cn);
    console.log('PASS live original',JSON.stringify({title:source.title,url:source.url,published_at:source.published_at,sentenceMatched:true}));
  }else{
    const initial=await ask('查一下最近国内股市新闻');assert.equal(initial.sources[0].url,story);
    assert.equal(initial.sources[0].published_at,'2026-12-04T16:00:00+08:00');
    assert.equal(initial.sources[0].event_date,'2026-11-27');
    const n=external;assert.match((await ask('这件事是什么时候发生的')).text,/11月27日/);assert.equal(external,n);
    assert.match((await ask('哪天发稿的')).text,/12月4日/);
    assert.match((await ask('哪天发生的','pv-'+randomBytes(16).toString('hex'))).text,/没有可核对/);
    console.log('PASS article URL, event Nov 27 distinct from publication Dec 4, no second fetch or cross-room card');
    const compare='查一下两家媒体的上证指数收盘报道，数字是否一致';
    const conflict=await ask(compare);assert.equal(conflict.sources.length,2);assert.match(conflict.text,/3412.50.+3401.20.+不同/);
    mode='agree';assert.match((await ask(compare)).text,/两份报道一致/);
    mode='different';assert.match((await ask(compare)).text,/无法比较/);
    mode='ok';event='当日';await ask('查一下最近国内股市新闻');
    assert.match((await ask('什么时候发生的')).text,/没有明确给出事件日期.+发稿日期/);
    const quote=await ask('查一下上证指数行情');assert.equal(quote.sources.length,3);
    assert.equal(quote.sources[0].sampled_at,'2026-12-04T15:00:00+08:00');assert.equal(quote.sources[0].published_at,undefined);
    assert.match(quote.text,/12月4日15点/);
    console.log('PASS matching closing figures, disagreement, different trading days, undated event, Friday quote on Saturday');
    for(const fail of ['old','empty','timeout']){
      mode=fail;
      const failed=await ask('查一下最近国内股市新闻');assert.equal(failed.sources.length,0);
      assert.match(failed.text,fail==='timeout'?/超时/:fail==='old'?/早于/:/没有查到/);
      assert.match((await ask('哪天发生的')).text,/没有可核对/);
    }
    const quoteDuringNewsOutage=await ask('查一下上证指数行情');
    assert.equal(quoteDuringNewsOutage.sources.length,3);
    assert.equal(quoteDuringNewsOutage.sources[0].sampled_at,quote.sources[0].sampled_at);
    assert.match(quoteDuringNewsOutage.text,/12月4日15点/);
    const beforeRecovery=external;
    event='2026年12月03日';mode='ok';
    const recovered=await ask('查一下最近国内股市新闻');
    assert.ok(external>beforeRecovery);
    assert.equal(recovered.sources[0].event_date,'2026-12-03');
    assert.equal(recovered.sources[0].url,story);
    assert.match((await ask('哪天发生的')).text,/12月3日/);
    console.log('PASS stale/empty/timeout clear prior citations; independent quote during news outage; fresh Dec 3 event after recovery');
  }
}finally{
  Date.now=clock;globalThis.fetch=realFetch;Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
