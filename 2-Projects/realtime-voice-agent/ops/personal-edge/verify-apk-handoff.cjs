// Exercise the pages extracted from both signed APKs against the disposable handoff stack.
// Only the Android bridge and hardware microphone are supplied by the harness.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

module.exports = async function verifyApkHandoff({browser,origin,ticketPort,deviceKeys,web,standby,lists,testId,audioDir,backgroundDir,interrupt,modalities}) {
  const observations = [];
  async function handset(version, key) {
    const page = await browser.newPage({ignoreHTTPSErrors:true});
    const failures=[];
    page.on('requestfailed',req=>failures.push({path:new URL(req.url()).pathname,error:req.failure()?.errorText}));
    page.on('websocket',ws=>ws.on('socketerror',msg=>failures.push({socket:new URL(ws.url()).pathname,code:String(msg).match(/net::ERR_\w+|code: \d+|handshake|closed|failed|certificate/gi)})));
    page.on('pageerror',err=>failures.push({pageError:err.name}));
    page.testFailures=failures;
    page.on('response',res=>{const path=new URL(res.url()).pathname;if(path.startsWith('/rtc'))failures.push({path,status:res.status()});});
    page.on('console',msg=>{const codes=msg.text().match(/net::ERR_[A-Z_]+|response code: \d+|mixed content|connect-src|Content Security Policy/gi);if(codes)failures.push({codes});});
    await page.exposeFunction('testTicket',async(generation,claim)=>{
      const headers = {authorization:'Bearer '+key};
      if(generation) {
        headers['X-Personal-Handoff-Generation']=generation;
        headers['X-Personal-Handoff-Id']=claim;
      }
      const response=await fetch('http://127.0.0.1:'+ticketPort+'/api/voice/ticket',{method:'POST',headers});
      observations.push({status:response.status,claim:!!claim});
      return response.json();
    });
    await page.addInitScript(()=>{
      window.testState={renders:[],audioPeaks:[],events:[]};
      const ticket=(id,generation,claim)=>window.testTicket(generation,claim)
        .then(result=>Voice.onTicket(id,result)).catch(()=>Voice.onTicket(id,{error:'test-network'}));
      window.NightHost={paired:()=>true,setCall(){},event:e=>testState.events.push(e),
        micPermission:id=>queueMicrotask(()=>Voice.onPermission(id,true)),ticket,handoffTicket:ticket};
      const input=new AudioContext(), mic=input.createMediaStreamDestination();
      navigator.mediaDevices.getUserMedia=async()=>{
        await input.resume();
        const stream=mic.stream.clone();
        if(window.observeBackgroundMic) window.observeBackgroundMic(input,stream);
        return stream;
      };
      window.speakTestWav=async encoded=>{
        const bytes=Uint8Array.from(atob(encoded),s=>s.charCodeAt(0));
        const sample=await input.decodeAudioData(bytes.buffer);
        const source=input.createBufferSource();source.buffer=sample;source.connect(mic);
        source.start();
      };
      // Observe the actual element the APK uses for playback, after mute/volume controls.
      window.observeApkAudio=async()=>{
        const element=document.querySelector('audio');
        const ctx=new AudioContext();await ctx.resume();
        const analyser=ctx.createAnalyser();ctx.createMediaStreamSource(element.srcObject).connect(analyser);
        const buf=new Float32Array(analyser.fftSize);
        const sample=()=>{if (!element.isConnected){void ctx.close();return;}
          analyser.getFloatTimeDomainData(buf);
          if(!element.paused&&!element.muted && element.volume>0 && buf.some(value=>Math.abs(value)>.025))
            testState.audioPeaks.push(performance.now());
          requestAnimationFrame(sample);
        };sample();
      };
    });
    const doc=await page.goto(origin+'/night-app/'+version+'/index.html');
    assert.equal(await doc.headerValue('x-fixture-id'),testId);
    await page.evaluate(()=>{
      const render=NightView.render;
      NightView.render=s=>{
        testState.renders.push({at:performance.now(),active:s.active,phase:s.phase,mine:s.mine||'',reply:s.reply||''});
        return render(s);
      };
    });
    return page;
  }
  async function voiceReady(page) {
    try{await page.waitForFunction(()=>testState.renders.at(-1)?.phase==='listening' && document.querySelector('audio')?.srcObject,null,{timeout:35000});}
    catch(error){const phase=await page.locator('#status-text').textContent();throw Error('APK connection: '+phase+'; '+JSON.stringify(page.testFailures)+'; ticket statuses '+JSON.stringify(observations));}
    await page.evaluate(()=>observeApkAudio());
  }
  async function speak(page,file,userPattern,replyPattern) {
    const start=await page.evaluate(()=>performance.now());
    await page.evaluate(wav=>speakTestWav(wav),readFileSync(join(audioDir,file)).toString('base64'));
    await page.waitForFunction(([start,userPattern,replyPattern])=>{
      const asr=testState.renders.find(r=>r.at>start&&new RegExp(userPattern).test(r.mine));
      const answer=asr&&testState.renders.find(r=>r.at>=asr.at&&new RegExp(replyPattern).test(r.reply));
      return answer && testState.audioPeaks.some(at=>at>=answer.at);
    },[start,userPattern,replyPattern],{timeout:45000});
  }
  const ended = page=>page.waitForFunction(()=>testState.renders.at(-1)?.active===false,null,{timeout:20000});
  async function webText(text,answer,store=false){
    await web.locator('#store').setChecked(store);
    const baseline=await web.locator('#lines li').count();
    await web.locator('#message').fill(text);await web.locator('#send').click();
    await web.waitForFunction(([n,s])=>{const lines=document.querySelectorAll('#lines li');return lines.length>=n+2&&lines[lines.length-1].textContent.includes(s);},[baseline,answer],{timeout:20000});
  }
  if (modalities) {
    const phone = await handset('candidate', deviceKeys.phone);
    const newPhone = () => handset('candidate', deviceKeys.phone);
    await require('./verify-apk-modalities.cjs')({phone, newPhone, voiceReady, speak, ended, observations, audioDir});
    return;
  }
  if (interrupt) {
    const phone = await handset('candidate',deviceKeys.phone);
    await phone.locator('#btn-call').click();
    await voiceReady(phone);
    await require('./verify-apk-interrupt.cjs')(phone,audioDir);
    await phone.locator('#btn-call').click();
    await ended(phone);
    return;
  }
  if (backgroundDir) {
    const candidate=await handset('candidate',deviceKeys.phone);
    await candidate.evaluate(()=>{
      window.backgroundMic=[];
      window.observeBackgroundMic=(ctx,stream)=>{
        const track=stream.getAudioTracks()[0], analyser=ctx.createAnalyser();
        const tap=ctx.createMediaStreamSource(stream);
        tap.connect(analyser);analyser.fftSize=1024;
        const buffer=new Float32Array(analyser.fftSize);
        function sample(){
          if(track.readyState==='ended'){tap.disconnect();return;}
          analyser.getFloatTimeDomainData(buffer);
          if(track.enabled && buffer.some(v=>Math.abs(v)>.025)) backgroundMic.push(performance.timeOrigin+performance.now());
          requestAnimationFrame(sample);
        }
        sample();
      };
    });
    await candidate.locator('#btn-call').click();
    await voiceReady(candidate);
    const reopen=async()=>{
      await candidate.evaluate(()=>Voice.stop());
      await ended(candidate);
      await candidate.locator('#btn-call').click();
      await voiceReady(candidate);
    };
    return require('./verify-apk-background.cjs').conversation(candidate,audioDir,backgroundDir,reopen);
  }
  const old=await handset('previous',deviceKeys.phone);
  const newer=await handset('candidate',deviceKeys.phone);
  const day=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'long',day:'numeric'}).format(new Date());
  await old.locator('#btn-call').click();
  await voiceReady(old);
  await web.locator('#connect-text').click();
  await web.getByRole('button',{name:'留在原设备'}).click();
  assert.ok(await old.evaluate(()=>testState.renders.at(-1)?.active));
  await speak(old,'date.wav','几号|几日',day);
  assert.equal(await web.locator('#lines li').count(),0);
  await web.locator('#connect-text').click();
  await web.getByRole('button',{name:'接到此设备',exact:true}).click();
  await web.locator('#compose').waitFor({state:'visible'});await ended(old);
  await webText('350华氏度是多少摄氏度','176.7');
  const position=observations.length;
  await old.locator('#btn-call').click();
  await ended(old);
  assert.ok(observations.slice(position).some(entry=>entry.status===409&&!entry.claim),'old APK gets a busy response');
  await webText('改成375','190.6');
  console.log('PASS previous signed APK voice and remote PCM with handoff enabled; cancel leaves the call running; occupied legacy retry leaves the web conversation intact');

  await newer.locator('#btn-call').click();
  await newer.getByRole('button',{name:'接到此设备',exact:true}).click();
  await voiceReady(newer);
  await web.locator('#compose').waitFor({state:'hidden'});
  assert.equal(await standby.locator('#lines li').count(),0);
  await require('./verify-apk-reconnect.cjs')(newer,lists);
  if (process.env.APK_DOCUMENT_FIXTURES) {
    const askAboutReset = () => speak(newer, 'pdf-question.wav', '说明书|复位键', '8\\s*秒|八秒');
    await require('./verify-apk-document.cjs')(newer, process.env.APK_DOCUMENT_FIXTURES, askAboutReset);
  }
  const previousAudio=await old.evaluate(()=>testState.audioPeaks.length);
  await speak(newer,'create.wav','旅行清单','已创建|建好|新建了');
  assert.equal(await old.evaluate(()=>testState.audioPeaks.length),previousAudio);
  for (const observer of [web,standby]) {
    assert.equal(await observer.locator('audio').evaluateAll(elements=>elements.filter(e=>e.srcObject?.active && !e.paused && !e.muted).length),0);
  }
  const created=(await lists()).items.filter(item=>item.name==='旅行清单');
  assert.equal(created.length,1);assert.deepEqual(created[0].items,[]);
  await web.locator('#connect-text').click();
  await web.getByRole('button',{name:'接到此设备',exact:true}).click();
  await web.locator('#compose').waitFor({state:'visible'});await ended(newer);
  await webText('另加苹果','苹果',true);
  const after=(await lists()).items.filter(item=>item.name==='旅行清单');
  assert.equal(after.length,1);assert.equal(after[0].id,created[0].id);
  assert.deepEqual(after[0].items.map(i=>i.text),['苹果']);
  assert.equal(await standby.locator('#lines li').count(),0);
  await web.locator('#end').click();await web.locator('#compose').waitFor({state:'hidden'});
  console.log('PASS candidate signed APK accepts an explicit web handoff, creates a list by voice, plays its reply, releases to the web and appends once to the same list ID; the two inactive clients have no playing remote track');
};
