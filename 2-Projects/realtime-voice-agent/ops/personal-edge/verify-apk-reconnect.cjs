// Use a disposable list for a write test, or a non-storing conversion on the live service.
const assert = require('node:assert/strict');

module.exports = async function verifyApkReconnect(page, lists) {
  const listName='重连验收清单';
  const write=typeof lists==='function';
  const question=write?'帮我创建一份'+listName:'350华氏度是多少摄氏度';
  const expected=write?listName:'176.7';
  const sockets=[];
  const observeSocket = socket => sockets.push(new URL(socket.url()).pathname);
  page.on('websocket',observeSocket);
  try {
    await page.evaluate(async ({question,store})=>{
      const id=crypto.randomUUID().replaceAll('-','');
      const state=window.reconnectProbe={id,writes:[],results:[],reconnected:false};
      const room=LivekitClient.Room.prototype;
      const originalEmit=room.emit;
      const participant=LivekitClient.LocalParticipant.prototype;
      const originalPublish=participant.publishData;
      const decode=bytes=>JSON.parse(new TextDecoder().decode(bytes));
      room.emit=function(event,...args) {
        if(event===LivekitClient.RoomEvent.DataReceived && args[3]==='personal.v1.output') {
          const value=decode(args[0]);
          if(value.id===id && value.type==='text_result') {
            state.results.push(value.text);
            if(state.results.length===1){state.room=this;return false;}
          }
        }
        if(event===LivekitClient.RoomEvent.Reconnected)state.reconnected=true;
        return originalEmit.call(this,event,...args);
      };
      participant.publishData=function(bytes,options) {
        if(options?.topic==='personal.v1.input') {
          const frame=decode(bytes);
          if(frame.type==='text' && frame.id===id) {
            state.writes.push(frame.id);
            state.probeChangedText=text=>originalPublish.call(this,new TextEncoder().encode(JSON.stringify({...frame,text})),options);
          }
        }
        return originalPublish.call(this,bytes,options);
      };
      state.restore=()=>{room.emit=originalEmit;participant.publishData=originalPublish;};
      if(!await Voice.sendText(question,{store,requestId:id}))throw Error('write did not start');
    },{question,store:write});
    await page.waitForFunction(()=>reconnectProbe.results.length===1,null,{timeout:15000});
    if(write)assert.equal((await lists()).items.filter(row=>row.name===listName).length,1);
    assert.ok(!((await page.locator('#reply-text').textContent())||'').includes(expected));
    // The SDK tears down the signal connection and negotiates a new WebSocket with the SFU.
    await page.evaluate(()=>reconnectProbe.room.simulateScenario('signal-reconnect'));
    try {
      await page.waitForFunction(()=>reconnectProbe.reconnected && reconnectProbe.results.length>=2,null,{timeout:20000});
    } catch {
      const state=await page.evaluate(()=>({rtcReconnected:reconnectProbe.reconnected,sends:reconnectProbe.writes.length,receipts:reconnectProbe.results.length}));
      throw Error('lost write reply after RTC reconnect: '+JSON.stringify({...state,newSignalSockets:sockets.length}));
    }
    assert.ok(sockets.includes('/rtc') || sockets.includes('/rtc/v1'),'new signal connection');
    const trace=await page.evaluate(()=>({id:reconnectProbe.id,writes:reconnectProbe.writes,results:reconnectProbe.results}));
    assert.deepEqual(trace.writes,[trace.id,trace.id]);assert.equal(trace.results.length,2);
    assert.equal(trace.results[1],trace.results[0]);assert.ok(trace.results[1].includes(expected));
    await page.waitForFunction(name=>document.querySelector('#reply-text')?.textContent.includes(name),expected);
    if(write)assert.equal((await lists()).items.filter(row=>row.name===listName).length,1);
    // An ID reused for a different command may neither mutate it nor disclose the previous answer.
    const otherName='错误重放清单';
    await page.evaluate(async changed=>{
      await reconnectProbe.probeChangedText(changed);
      if(!await Voice.sendText('375华氏度是多少摄氏度',{store:false}))throw Error('following request failed to start');
    },write?'帮我创建一份'+otherName:'200华氏度是多少摄氏度');
    await page.waitForFunction(()=>document.querySelector('#reply-text')?.textContent.includes('190.6'));
    assert.equal(await page.evaluate(()=>reconnectProbe.results.length),2);
    if(write)assert.equal((await lists()).items.filter(row=>row.name===otherName).length,0);
    console.log(write
      ? 'PASS signed APK RTC reconnect: dropped committed write receipt, same request ID sent twice, one SQLite list; original receipt displayed; changed text with the same ID ignored'
      : 'PASS public signed APK RTC reconnect: lost conversion receipt restored after new signal socket; changed text with the same ID ignored; subsequent conversion correct');
  } finally {
    page.off('websocket',observeSocket);
    await page.evaluate(()=>window.reconnectProbe?.restore?.()).catch(()=>{});
  }
};
