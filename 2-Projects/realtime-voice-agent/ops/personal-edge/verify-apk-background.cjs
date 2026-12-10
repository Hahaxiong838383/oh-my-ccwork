// Disposable web provider and voice test for a search completing during a foreground utterance.
const assert=require('node:assert/strict');
const {appendFileSync,existsSync,readFileSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const sourceUrl='https://example.org/qa/library';
const resultText='资料显示，馆内提供青色书签。';

exports.provider=async function(input,init,dir) {
  const url=new URL(input), body=JSON.parse(init.body);
  assert.equal(url.origin,'https://fixture.invalid');
  if(url.pathname==='/v1/responses') {
    const cases=[
      ['library',/图书馆/,resultText,'图书馆说明'],
      ['birds',/候鸟/,'候鸟资料的回执是红色羽毛。','候鸟研究'],
      ['wetland',/湿地/,'湿地资料的回执是白色水鸟。','湿地观察'],
      ['ocean',/海洋/,'海洋资料的回执是蓝色贝壳。','海洋研究'],
      ['forest',/森林/,'森林资料的回执是绿色树叶。','森林研究']
    ];
    const item=cases.find(row=>row[1].test(body.input));
    assert.ok(item,'unexpected synthetic lookup');
    const [topic,,text,title]=item;
    const mark=event=>appendFileSync(join(dir,'search-provider.jsonl'),JSON.stringify({topic,event,at:Date.now()})+'\n');
    mark('start');
    if(topic==='library') await delay(15000);
    else {
      // Deliberately resolve even after AbortSignal, to test a late upstream success.
      const deadline=Date.now()+45000;
      while(!existsSync(join(dir,'release-'+topic)) && Date.now()<deadline) await delay(40);
      assert.ok(existsSync(join(dir,'release-'+topic)));
    }
    mark('ready');
    return Response.json({status:'completed',output:[
      {type:'web_search_call',status:'completed',action:{type:'search'}},
      {type:'message',role:'assistant',status:'completed',content:[
        {type:'output_text',text,annotations:[{type:'url_citation',title,url:topic==='library'?sourceUrl:'https://example.org/qa/'+topic}]}
      ]}
    ]});
  }
  assert.equal(url.pathname,'/v1/chat/completions');
  assert.ok(body.stream && /下周|时间|安排|事情|决定/.test(body.messages.at(-1).content));
  const chunk={model:'fixture',choices:[{delta:{content:'好，我听到了。'},finish_reason:'stop'}]};
  return new Response('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
};

exports.conversation=async function(page,audioDir,dir,reopen) {
  await page.evaluate(url=>{
    window.backgroundResults=[];window.backgroundFrames=[];
    const proto=LivekitClient.Room.prototype,emit=proto.emit;
    proto.emit=function(event,...args) {
      if(event===LivekitClient.RoomEvent.DataReceived && args[3]==='personal.v1.output' && args[1]?.isAgent) {
        const frame=JSON.parse(new TextDecoder().decode(args[0]));
        if(frame.type==='text_result'||frame.type==='voice_result') {
          backgroundFrames.push({room:this.name,type:frame.type,id:frame.id,text:frame.text||'',sources:frame.metadata?.sources||[]});
        }
        if(frame.type==='voice_result' && frame.metadata?.sources?.some(s=>s.url===url))
          backgroundResults.push({id:frame.id,at:performance.timeOrigin+performance.now()});
      }
      return emit.call(this,event,...args);
    };
  },sourceUrl);
  const say=name=>page.evaluate(w=>speakTestWav(w),readFileSync(join(audioDir,name+'.wav')).toString('base64'));
  const marker=join(dir,'search-provider.jsonl');
  const marks=()=>existsSync(marker)?readFileSync(marker,'utf8').trim().split('\n').map(line=>JSON.parse(line)):[];
  const waitReply=async(user,reply,start)=>{
    await page.waitForFunction(([user,reply,start])=>{
      const t=at=>performance.timeOrigin+at;
      const asr=testState.renders.find(v=>t(v.at)>start && new RegExp(user).test(v.mine));
      const answer=asr&&testState.renders.find(v=>v.at>=asr.at && new RegExp(reply).test(v.reply));
      return answer && testState.audioPeaks.some(at=>at>=answer.at);
    },[user,reply,start],{timeout:30000});
  };
  try {
    const began=Date.now();await say('bg-query');
    await waitReply('图书馆','任务号',began);
    const started=marks()[0];assert.equal(started?.event,'start');
    const clockStart=Date.now();await say('bg-clock');
    await waitReply('几点','北京时间|现在是.*点|现在.*时.*分',clockStart);
    const clockAnswered=Date.now();assert.ok(clockAnswered<started.at+14000,'clock response arrived too late');
    await delay(Math.max(0,started.at+11600-Date.now()));
    await page.evaluate(()=>{backgroundMic.length=0;});
    await say('bg-continue');
    await page.waitForFunction(()=>backgroundResults.length>0,null,{timeout:30000});
    await page.waitForFunction(()=>{
      const result=testState.renders.find(v=>v.reply.includes('青色书签'));
      return result && testState.audioPeaks.some(at=>at>=result.at);
    },null,{timeout:20000});
    await page.getByText('图书馆说明',{exact:false}).first().waitFor({state:'visible',timeout:6000});
    await page.waitForFunction(()=>testState.renders.at(-1)?.phase==='listening' && performance.now()-testState.audioPeaks.at(-1)>1000,null,{timeout:25000});
    await delay(1900);
    const evidence=await page.evaluate(()=>{
      const ms=at=>performance.timeOrigin+at;
      return {mic:backgroundMic,deliveries:backgroundResults,
        captions:testState.renders.filter(v=>v.reply.includes('青色书签')).map(v=>ms(v.at)),
        asr:testState.renders.some(v=>/下周|安排|事情|决定/.test(v.mine)),
        response:testState.renders.some(v=>v.reply.includes('听到了')),
        audio:testState.audioPeaks.map(ms)};
    });
    const times=marks();assert.deepEqual(times.map(v=>v.event),['start','ready']);
    const ready=times[1].at, until=evidence.mic.at(-1),first=evidence.deliveries[0]?.at;
    assert.ok(ready-started.at>=15000);
    assert.ok(evidence.mic.some(t=>Math.abs(t-ready)<180),'no foreground speech near source completion');
    assert.ok(until>ready+700 && first>until && evidence.captions[0]>until,'result overlapped foreground audio');
    assert.ok(evidence.asr && evidence.response,'foreground speech was not recognised and answered');
    assert.equal(evidence.deliveries.length,1);
    const overlap=evidence.audio.filter(at=>at>ready && at<until).length;
    assert.equal(overlap,0,'remote audio overlapped the foreground speech after lookup completed');
    console.log('PASS background voice '+JSON.stringify({providerMs:ready-started.at,clockReplyByMs:clockAnswered-started.at,
      speechAfterReadyMs:Math.round(until-ready),deliveryAfterSpeechMs:Math.round(first-until),overlapSamples:overlap,
      deliveries:evidence.deliveries.length,source:sourceUrl}));
    await verifyBackgroundCommands(page,dir,marks,reopen);
  } catch(error) {
    const trace=await page.evaluate(()=>({replies:[...new Set(testState.renders.map(r=>r.reply))].filter(Boolean).slice(-10),mine:[...new Set(testState.renders.map(r=>r.mine))].filter(Boolean).slice(-8),results:backgroundResults.length}));
    throw Error('background voice fixture '+JSON.stringify({provider:marks(),...trace})+' '+error.message);
  }
};

async function verifyBackgroundCommands(page,dir,marks,reopen) {
  const quiet=()=>page.waitForFunction(()=>testState.renders.at(-1)?.phase==='listening' && performance.now()-(testState.audioPeaks.at(-1)??0)>1200,null,{timeout:25000});
  async function text(question,expected) {
    const start=await page.evaluate(()=>backgroundFrames.length);
    assert.ok(await page.evaluate(q=>Voice.sendText(q,{store:true}),question));
    await page.waitForFunction(([n,re])=>backgroundFrames.slice(n).some(f=>f.type==='text_result' && new RegExp(re).test(f.text)),[start,expected],{timeout:12000});
    return page.evaluate(n=>backgroundFrames.slice(n).find(f=>f.type==='text_result'),start);
  }
  const release=topic=>writeFileSync(join(dir,'release-'+topic),'ready\n');
  async function providerReturned(topic) {
    for(let i=0;i<75;i++){
      if(marks().some(e=>e.topic===topic && e.event==='ready'))return;
      await delay(40);
    }
    throw Error('provider did not return for '+topic);
  }
  async function silenceAfter(at) {
    await delay(3000); // Worker polls the background endpoint at most once per two seconds.
    const counts=await page.evaluate(at=>({
      peaks:testState.audioPeaks.filter(x=>performance.timeOrigin+x>at).length,
      cited:backgroundFrames.filter(f=>f.sources.some(s=>s.url.endsWith('/birds')||s.url.endsWith('/wetland'))).length
    }),at);
    assert.deepEqual(counts,{peaks:0,cited:0});
  }
  await quiet();
  await text('后台帮我查一下候鸟资料','任务号');
  await text('取消后台任务','已取消');
  release('birds');await providerReturned('birds');
  await silenceAfter(marks().find(e=>e.topic==='birds'&&e.event==='ready').at);
  console.log('PASS background cancellation over signed APK RTC: provider returned success after cancellation, no result audio or cited receipt');

  await text('在后台查询湿地资料','任务号');
  const since=await page.evaluate(()=>performance.now());
  await page.waitForFunction(since=>{
    const timeout=testState.renders.find(r=>r.at>since && /后台查询超时/.test(r.reply));
    return timeout && testState.audioPeaks.some(at=>at>=timeout.at);
  },since,{timeout:30000});
  assert.equal(await page.locator('#sources-list a:visible').count(),0);
  await quiet();release('wetland');await providerReturned('wetland');
  await silenceAfter(marks().find(e=>e.topic==='wetland'&&e.event==='ready').at);
  console.log('PASS background timeout over signed APK RTC: audible timeout with no source card, late successful provider response did not play');

  const sea=await text('后台帮我查询海洋资料','任务号'),forest=await text('后台搜索森林资料','任务号');
  const id=reply=>reply.match(/任务号\s*((?:\d\s*){4})/)[1].replace(/\s/g,'');
  const seaId=id(sea.text),forestId=id(forest.text);assert.notEqual(seaId,forestId);
  assert.ok(sea.room && sea.room===forest.room);
  await reopen();
  release('ocean');release('forest');
  await providerReturned('ocean');await providerReturned('forest');
  const anonymous=await text('领取后台任务','没有找到');
  assert.ok(anonymous.room && anonymous.room!==forest.room);
  assert.deepEqual(anonymous.sources,[]);
  const received=await text('领取后台任务'+forestId,'绿色树叶');
  assert.deepEqual(received.sources.map(s=>s.url),['https://example.org/qa/forest']);
  const link=page.locator('#sources-list a:visible');
  assert.equal(await link.count(),1);assert.equal(await link.getAttribute('href'),received.sources[0].url);
  await text('领取后台任务'+forestId,'已经交付');
  const other=await text('领取后台任务'+seaId,'蓝色贝壳');
  assert.deepEqual(other.sources.map(s=>s.url),['https://example.org/qa/ocean']);
  console.log('PASS background collection in a different RTC room: no implicit result, requested forest job only, second claim already delivered, separate ocean job still available');
}
