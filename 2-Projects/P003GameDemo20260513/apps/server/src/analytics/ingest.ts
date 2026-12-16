import { sameJsonContent } from './structure.js';
import { randomUUID } from 'node:crypto';
import { AnalyticsStore,cstDay,analysisDay } from './store.js';
import {canonicalJson,digest,validateAnalyticsEvent,type AnalyticsBatch,type AnalyticsBatchAck,type AnalyticsEvent,type RejectReason} from './contracts.js';
import type { AnalyticsDeviceContext } from './device-context.js';
import {recordAnalyticsTransport,type AnalyticsTransport} from './transport.js';
import {eventTier,authorizeDiagnostic,type AnalyticsTier} from './tiers.js';
const SEMANTIC_KEYS=['command','error_code','logical_day','tank_id','stage_id','state','kind','source_kind','status','gm_override','used_makeup_card','interactive'] as const;
type PreparedEntry=
  | {ok:false;id:string;idHash:string;reason:RejectReason}
  | {ok:true;id:string;idHash:string;event:AnalyticsEvent;tier:AnalyticsTier;hash:string;encodedBytes:number;contextJson:string;propertiesJson:string;sessionDigest:string;semanticJson:string};
export function settleAnalyticsBatch(store:AnalyticsStore,context:AnalyticsDeviceContext,batch:AnalyticsBatch,requestId:string,receivedAt=Date.now(),transport?:AnalyticsTransport):AnalyticsBatchAck{
  const started=performance.now();
  const grouped=new Map<string,unknown[]>();
  for(const raw of batch.events){const id=(raw as {client_event_id:string}).client_event_id;let items=grouped.get(id);if(!items){items=[];grouped.set(id,items);}items.push(raw);}
  const attempt=randomUUID();
  // Hoist pure CPU structural checks, canonical serialization and SHA-256 digests outside BEGIN IMMEDIATE.
  let precomputedClientJson:string|undefined;
  try{precomputedClientJson=canonicalJson(batch.client);}catch{}
  const prepared:PreparedEntry[]=[];
  for(const [id,items] of grouped){
    const idHash=digest(String(id));
    let reason:RejectReason|null=null;
    if(items.length>1&&items.some(item=>!sameJsonContent(items[0],item)))reason='client_event_id_conflict';
    const validated=validateAnalyticsEvent(items[0]);
    if(!reason&&!validated.ok)reason=validated.reason;
    if(reason||!validated.ok){prepared.push({ok:false,id,idHash,reason:reason??'invalid_event'});continue;}
    const event=validated.event,tier=eventTier(event.event_name),encoded=canonicalJson(event);
    // A v375 sample keeps its ID across requests; only its routing context/session changes.
    // Preserve the source payload identity while excluding request-specific transport metadata.
    const hash=digest(tier==='diagnostic'?canonicalJson({...event,context:{analytics_tier:event.context.analytics_tier},session_id:'diagnostic'}):encoded);
    const contextJson=canonicalJson(event.context),propertiesJson=canonicalJson(event.properties),encodedBytes=Buffer.byteLength(encoded);
    let sessionDigest='',semanticJson='';
    if(tier==='raw'){
      const semantic:Record<string,unknown>={};
      for(const key of SEMANTIC_KEYS)if(Object.hasOwn(event.properties,key))semantic[key]=event.properties[key];
      if(typeof event.properties.reward_instance_id==='string')semantic.reward_instance_digest=digest(event.properties.reward_instance_id);
      sessionDigest=digest(event.session_id);
      semanticJson=canonicalJson(semantic);
    }
    prepared.push({ok:true,id,idHash,event,tier,hash,encodedBytes,contextJson,propertiesJson,sessionDigest,semanticJson});
  }
  return store.transaction(()=>{
    const clientJson=precomputedClientJson??canonicalJson(batch.client);
    const statements=store.ingest;
    const ack:AnalyticsBatchAck={ok:true,request_id:requestId,accepted_event_ids:[],duplicated_event_ids:[],rejected:[],retry_after_ms:0};
    const settlements:{idHash:string;outcome:string;reason:RejectReason|null}[]=[];
    const metrics=new Map<string,{tier:string;source:string;records:number;count:number;bytes:number}>();
    const receivedDay=cstDay(receivedAt);
    for(const item of prepared){
      if(!item.ok){ack.rejected.push({client_event_id:item.id,reason:item.reason});settlements.push({idHash:item.idHash,outcome:'rejected',reason:item.reason});continue;}
      const {id,idHash,event,tier,hash,encodedBytes,contextJson,propertiesJson,sessionDigest,semanticJson}=item;
      const seen=statements.seen.get(context.deviceKey,idHash) as {event_hash:string}|undefined;
      if(seen){
        if(seen.event_hash===hash){ack.duplicated_event_ids.push(id);settlements.push({idHash,outcome:'duplicated',reason:null});}
        else {ack.rejected.push({client_event_id:id,reason:'client_event_id_conflict'});settlements.push({idHash,outcome:'rejected',reason:'client_event_id_conflict'});}
        continue;
      }
      // A bucket is a final count, never a live snapshot. Check the authoritative
      // receipt clock after replay detection so an accepted ID remains settled.
      if(tier==='aggregate'&&(event.properties.period_end_ms as number)>receivedAt){
        ack.rejected.push({client_event_id:id,reason:'invalid_properties'});settlements.push({idHash,outcome:'rejected',reason:'invalid_properties'});continue;
      }
      if(tier==='diagnostic'){
        const denied=authorizeDiagnostic(statements,context,event,receivedAt);
        if(denied){ack.rejected.push({client_event_id:id,reason:denied});settlements.push({idHash,outcome:'rejected',reason:denied});continue;}
      }
      const occurredDay=analysisDay(event.occurred_at_ms,receivedAt),clockSuspicious=occurredDay===null?1:0;
      const values=[context.deviceKey,id,event.event_name,event.occurred_at_ms,receivedAt,event.session_id,event.sequence,event.priority,contextJson,propertiesJson,attempt,occurredDay,receivedDay,clockSuspicious];
      const source=tier==='raw'?event.event_name:event.properties.source_event_name as string,count=tier==='aggregate'?event.properties.count as number:1;
      if(tier==='raw')statements.event.run(...values);
      else statements.tierEvent.run(...values,tier,source,count,tier==='diagnostic'?event.context.request_id as string:null);
      statements.remember.run(context.deviceKey,idHash,hash,receivedAt);
      const metricKey=tier+':'+source,metric=metrics.get(metricKey)??{tier,source,records:0,count:0,bytes:0};metric.records++;metric.count+=count;metric.bytes+=encodedBytes;metrics.set(metricKey,metric);
      if(tier==='raw'){
        statements.fact.run('received',receivedDay,context.deviceKey,idHash,event.event_name,sessionDigest,clockSuspicious,semanticJson,receivedAt);
        if(occurredDay)statements.fact.run('occurred',occurredDay,context.deviceKey,idHash,event.event_name,sessionDigest,clockSuspicious,semanticJson,receivedAt);
        // The fact trigger marks dirty and advances its source revision atomically.
      }
      ack.accepted_event_ids.push(id);settlements.push({idHash,outcome:'accepted',reason:null});
    }
    for(const m of metrics.values())statements.tierDay.run(receivedDay,context.deviceKey,m.tier,m.source,m.records,m.count,m.bytes);
    statements.batch.run(attempt,requestId,batch.batch_id,context.deviceKey,receivedAt,batch.sent_at_ms,clientJson,ack.accepted_event_ids.length,ack.duplicated_event_ids.length,ack.rejected.length,200,Math.ceil(performance.now()-started));
    recordAnalyticsTransport(statements,attempt,receivedDay,context.deviceKey,transport);
    const insert=statements.settlement;
    for(const s of settlements)insert.run(attempt,s.idHash,s.outcome,s.reason);
    return ack;
  });
}
