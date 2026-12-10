import assert from 'node:assert/strict';
import test from 'node:test';
import {PersonalHome} from './personal-home.ts';

test('same named lamps, explicit choice, write readback and unrelated controls',async()=>{
  const devices=['书房','客厅'].map((area,i)=>({id:'switch.room'+i,name:'灯',area,aliases:['照明灯'],write:true}));
  let mode='ok',sent=0,reads=0;
  const config=()=>({devices,base:'http://home-hub:8095',token:'fixture'});
  const home=new PersonalHome(config,async(input,options)=>{
    const url=new URL(String(input));const b=JSON.parse(String(options?.body));
    assert.equal(url.hostname,'home-hub');
    if(url.pathname==='/api/v1/assist/execute'){
      reads++;assert.equal(b.area,'书房');assert.equal(b.live_status,true);
      return Response.json({status:'read',entity:{entity_id:devices[0].id,online:mode!=='offline',state:0,
        synced_at:mode==='cached'?'2020-01-01T00:00:00Z':new Date().toISOString()}});
    }
    sent++;assert.equal(b.entity_id,devices[0].id);assert.equal(url.pathname,'/api/v1/services/switch/turn_off');
    if(mode==='confirm' && !b.confirmed)return Response.json({status:'needs_confirmation'});
    return Response.json({status:mode==='pending'?'pending':'confirmed_cloud',entity_id:b.entity_id,
      requested:0,after:mode==='mismatch'?1:0,tx_id:'test-readback',readback_attempts:2});
  });
  const signal=new AbortController().signal;
  const say=(t:string,r='a')=>home.handle(r,t,signal);
  assert.match((await say('关灯'))!.text,/指定房间/);assert.equal(sent,0);
  assert.equal(await say('书房','other'),undefined);assert.equal(sent,0);
  assert.equal((await say('书房'))!.verified,true);assert.equal(sent,1);
  assert.equal((await say('书房灯开着吗'))!.verified,true);
  mode='cached';assert.equal((await say('书房灯开着吗'))!.verified,false);
  mode='offline';assert.equal((await say('书房灯开着吗'))!.verified,false);
  assert.equal(reads,3);
  mode='pending';assert.equal((await say('关书房灯'))!.verified,false);
  mode='mismatch';assert.equal((await say('关书房灯'))!.verified,false);
  const before=sent;
  assert.equal((await say('关厨房灯'))!.verified,false);
  assert.equal(await say('如果关掉书房灯会怎样'),undefined);
  devices[0].write=false;assert.equal((await say('关书房灯'))!.verified,false);
  assert.equal(sent,before);
  devices[0].write=true;mode='confirm';assert.match((await say('关书房灯'))!.text,/请确认/);
  assert.equal(await say('确认','other'),undefined);assert.equal((await say('确认关闭'))!.verified,true);
  await say('关书房灯');await say('换话题');assert.equal(await say('确认'),undefined);
});
