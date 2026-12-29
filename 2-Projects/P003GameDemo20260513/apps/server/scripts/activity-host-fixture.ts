// Synthetic data only. Reuse one tiny image, with distinct IDs and relative node layers.
import { createHash } from 'node:crypto';
import { zipJson, zipMembers } from './activity-zip-fixture.js';
import { thanksgiving } from '../src/activities/protocol.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const path = 'x.png';
const asset = {path,sha256:createHash('sha256').update(png).digest('hex'),size:[1,1]};
const layer = {asset:'pic',rect:[-79,-79,158,142]};
const scene = {layers:[layer]};
const animation = {actors:[{...layer,track:'static'}],duration_ms:100};
const audio = (name:string) => name+'.ogg';
const range = (n:number) => Array.from({length:n},(_,i)=>i);
export const hostBase = {schema_version:1,activity_id:thanksgiving,period_id:'legacy-20261126'};
export const slot = {tank:0,rect:[0,0,80,48],hit:[20,10,90,50],image:path};
export const matching = {schema_version:1,activity_id:'pair',period_id:'p1',mechanic:'pair_v1',
  config:{title:'配对',pairs:[{id:'a',left:'甲',right:'A'},{id:'b',left:'乙',right:'B'}]}};

export function hostEntry(root:unknown) {
  return zipMembers([{name:'entry.json',body:JSON.stringify(root)},{name:path,body:png}]);
}

export function timelineRoot(tip='提示') {
  const plays = [4,5,3].map((n,k) => ({
    id:'p'+k, title:'玩法',intro:'介绍',tip,voice:range(n).map(i=>'提示'+i),
    node_ids:range(n).map(i=>'n'+k+'-'+i),threshold_ms:range(n).map(i=>1000*i),reveal_counts:range(n).map(i=>i+1),
  }));
  const play_art = Object.fromEntries(plays.map(({id,node_ids}) => {
    const centers = node_ids.map((_,i)=>[i,1.25]);
    return [id,{
      centers,layouts:[centers,...node_ids.map(()=>centers)],intro_audio_path:audio(id),back_asset:'alias',
      track_rect:[0,0,1,1],final_timeline:'finish',
      nodes:node_ids.map(()=>({states:{accumulating:scene,clickable:scene,locked:scene,completed:scene}})),
      animations:node_ids.map(name=>({...animation,audio_path:audio(name),
        ...(id==='p2' ? {actors:[],scene:'finish'} : {})})),
      ...(id==='p0' ? {reveals:node_ids.map(()=>({...animation,background_alpha:0.5,background_color:'#112233',
        background_fade_with_actor:0,scene_asset:'pic',source_nodes:['1:1']}))} : {}),
    }];
  }));
  return {...hostBase,mechanic:'timeline_v1',
    config:{schema_version:1,enabled:true,event_id:hostBase.activity_id,start_day_cst:'2026-11-26',end_day_cst:null,
      max_tick_gap_ms:30000,popup_days:7,plays},
    catalog:{schema_version:1,assets:{pic:asset,alias:{...asset}},play_art,
      scenes:{home:{layers:[{asset:'alias',rect:[0,1.2,2.5,4]}]},finish:scene},
      home_counters:{centers_x:[1,2,3],locked_opacity:0.5,source_font:'demo',source_font_size:12,
        source_stroke_align:'OUTSIDE',source_stroke_width:1,top:0},presentation_timing:{reward_popup_ms:100}},
  };
}

export function hostTimeline(root:unknown) {
  const clips = timelineRoot().config.plays.flatMap(p=>[p.id,...p.node_ids]);
  return zipMembers([{name:'activity.json',body:JSON.stringify(root)}, {name:path,body:png},
    ...clips.map(name=>({name:audio(name),body:'OggS'}))]);
}

export function hostPackages(version:string) {
  const {activity_id,period_id} = version==='b' ? matching : hostBase;
  return {
    entry:hostEntry({schema_version:1,activity_id,period_id,entries:[{...slot,tank:version==='a2' ? 1 : 0}]}),
    content:version==='b' ? zipJson('activity.json',matching) : hostTimeline(timelineRoot('提示'+version)),
  };
}
