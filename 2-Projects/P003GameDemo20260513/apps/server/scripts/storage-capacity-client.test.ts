import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createActorRng} from './storage-capacity-client.js';

test('per-actor RNG is deterministic, independent of consumption order, and non-degenerate when seed===actor',()=>{
 const a1=createActorRng(17,0),a2=createActorRng(17,0);
 const b1=createActorRng(17,1),b2=createActorRng(17,1);
 // Interleave a1/b1 in one order, a2/b2 in another order
 const seqA1=[a1(),a1(),a1(),a1(),a1()];
 const seqB1=[b1(),b1(),b1(),b1(),b1()];
 const seqB2=[b2()];
 const seqA2=[a2(),a2()];
 seqB2.push(b2(),b2(),b2(),b2());
 seqA2.push(a2(),a2(),a2());
 assert.deepEqual(seqA1,seqA2);
 assert.deepEqual(seqB1,seqB2);
 assert.notDeepEqual(seqA1,seqB1);

 // seed === actor (17 ^ 17 === 0) must NOT collapse to 0 or collide with actor 16 (17 ^ 16 === 1)
 const eq=createActorRng(17,17),adj=createActorRng(17,16);
 const eqSeq=Array.from({length:10},()=>eq());
 const adjSeq=Array.from({length:10},()=>adj());
 assert.ok(eqSeq.every(v=>Number.isFinite(v)&&v>=0&&v<1));
 assert.ok(new Set(eqSeq).size===10,'seed===actor must produce distinct values');
 assert.notDeepEqual(eqSeq,adjSeq,'seed===actor must not collide with actor^1');

 // All 50 actors with default seed=17 produce 50 distinct initial draws
 const firstDraws=new Set(Array.from({length:50},(_,actor)=>createActorRng(17,actor)()));
 assert.equal(firstDraws.size,50);
});
