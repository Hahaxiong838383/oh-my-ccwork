import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectArchive, ZIP_LIMITS } from '../src/activities/archive.js';
import { hostBase, slot, hostEntry, matching, timelineRoot, hostTimeline } from './activity-host-fixture.js';
import { zipJson, zipMembers, type ZipMember } from './activity-zip-fixture.js';

const common = { activity_id: 'demo', period_id: 'p1' };
const entry = { tank_id: 'default', label: '进入', hotspot: [0.1, 0.2, 0.3, 0.4] };
const entryManifest = { ...common, entries: [entry] };
const timeline = { ...common, primitive: 'timeline_v1', nodes: [
  { id: 'a', text: '开始', duration_ms: 100, next: 'end' },
  { id: 'end', text: '结束' },
] };
const pair = { ...common, primitive: 'pair_v1', nodes: [
  { id: 'pair', pairs: [['甲', 'A'], ['乙', 'B']], on_match: 'ok', on_miss: 'retry' },
  { id: 'retry', text: '重选', next: 'pair' },
  { id: 'ok', text: '成功' },
] };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const root = { name: 'entry.json', body: JSON.stringify(entryManifest), store: true };

async function inspect(zip: Buffer, kind: 'entry' | 'content' = 'entry') {
  const dir = await mkdtemp(join(tmpdir(), 'g2-archive-'));
  try {
    const path = join(dir, 'test.zip');
    await writeFile(path, zip);
    return await inspectArchive(path, kind);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('STORE + DEFLATE + JVM descriptor, UTF-8 asset name, directory, measured bytes', async () => {
  const image = '图像/入口.png';
  const manifest = { ...entryManifest, entries: [{ ...entry, image }] };
  const body = JSON.stringify(manifest);
  const zip = zipMembers([{ ...root, body }, { name: '图像/', body: '', mode: 0o40755 }, { name: image, body: png }]);
  assert.deepEqual(await inspect(zip), { manifest, unpacked_bytes: Buffer.byteLength(body) + png.length });
});

test('text-only manifests including pair selection and retry, no image/audio requirement', async () => {
  for (const manifest of [timeline, pair]) {
    const zip = zipJson('activity.json', manifest);
    assert.deepEqual(await inspect(zip, 'content'), { manifest, unpacked_bytes: Buffer.byteLength(JSON.stringify(manifest)) });
    await assert.rejects(inspect(zip));
  }
  assert.deepEqual((await inspect(zipJson('entry.json', entryManifest))).manifest, entryManifest);
});

test('synthetic 12 nodes with 15 local narration references; every clip must exist', async () => {
  const wav = Buffer.from('524946462600000057415645666d74201000000001000100401f0000401f00000100080064617461020000008080', 'hex');
  const clips = Array.from({ length: 15 }, (_, i) => ({ name: '旁白/' + i + '.wav', body: wav }));
  const nodes = Array.from({ length: 12 }, (_, i) => ({
    id: 'node' + i, ...(i < 11 ? { next: 'node' + (i + 1) } : {}),
    audio: i < 3 ? [clips[i].name, clips[i + 12].name] : clips[i].name,
  }));
  const manifest = { ...timeline, nodes };
  const data = { name: 'activity.json', body: JSON.stringify(manifest) };
  assert.deepEqual((await inspect(zipMembers([data, ...clips]), 'content')).manifest, manifest);
  await assert.rejects(inspect(zipMembers([data, ...clips.slice(0, -1)]), 'content'));
});

test('T04 paths, collisions, symlink, non-data files and fake media', async () => {
  const bad: ZipMember[][] = [
    ...['../x.png', '/x.png', 'C:/x.png', 'x\\y.png', 'a//b.png', 'a/./b.png', 'x\0.png',
      'game.gd', 'game.pck', 'file.dll', 'activity.json'].map(name => [{ name, body: png }]),
    [{ name: 'x.png', body: png, mode: 0o120777 }],
    [{ name: 'x.png', body: '#!shell' }],
    [{ name: 'x.png', body: png }, { name: 'X.png', body: png }],
    [{ name: 'x.png/a.png', body: png }, { name: 'x.png', body: png }],
    [{ name: '提é.png', body: png }, { name: '提e\u0301.png', body: png }],
    [root],
  ];
  for (const extra of bad) {
    await assert.rejects(inspect(zipMembers([root, ...extra])), extra[0].name);
  }
});

test('T04 malformed headers, gaps, descriptor, CRC and measured expansion', async () => {
  const zip = zipJson('entry.json', entryManifest);
  const central = zip.readUInt32LE(zip.length - 6);
  for (const offset of [0, 6, 8, 30, 42, central - 12, central, central + 8, central + 16,
    central + 42, zip.length - 6]) {
    const copy = Buffer.from(zip);
    copy[offset] ^= 1;
    await assert.rejects(inspect(copy), 'corrupted offset ' + offset);
  }
  const crc = zipMembers([root]);
  const crcOffset = crc.readUInt32LE(crc.length - 6) + 16;
  crc[14] ^= 1;
  crc[crcOffset] ^= 1;
  await assert.rejects(inspect(crc));
  const understated = Buffer.from(zip);
  understated.writeUInt32LE(2, central + 24);
  understated.writeUInt32LE(2, central - 4);
  await assert.rejects(inspect(understated));
  await assert.rejects(inspect(zip.subarray(0, -1)));
  await assert.rejects(inspect(Buffer.concat([zip, Buffer.alloc(1)])));
});

test('T04 ZIP buckets bound compressed, inflated, JSON and file count', async () => {
  const limits = ZIP_LIMITS.entry;
  await assert.rejects(inspect(Buffer.alloc(limits.bytes + 1)));
  await assert.rejects(inspect(zipMembers([root, { name: 'x.png', body: Buffer.concat([png, Buffer.alloc(limits.unpacked_bytes)]) }])));
  await assert.rejects(inspect(zipMembers([{ ...root, body: root.body + ' '.repeat(1024 ** 2), store: false }])));
  await assert.rejects(inspect(zipMembers([root, ...Array.from({ length: limits.files }, (_, i) => ({ name: i + '.png', body: png }))])));
});

test('entry metadata, unknown fields, outside assets, duplicate tanks and geometry fail closed', async () => {
  for (const manifest of [
    { entries: [entry] }, { ...entryManifest, schema_version: 2 }, { ...entryManifest, script: 'run' },
    { ...common, entries: [entry, entry] }, { ...common, entries: [{ ...entry, image: 'missing.png' }] },
    { ...common, entries: [{ ...entry, image: 'https://invalid.test/x.png' }] },
    ...[[1, 0, 1, 1], [0, 0, 0, 1], [-1, 0, 1, 1]].map(hotspot => ({ ...common, entries: [{ ...entry, hotspot }] })),
  ]) await assert.rejects(inspect(zipJson('entry.json', manifest)));
  await assert.rejects(inspect(zipMembers([{ ...root, body: '{' }])));
});

test('graph validation rejects unknown primitives, missing branches, duplicate IDs and nonterminating paths', async () => {
  for (const manifest of [
    { ...timeline, primitive: 'script' }, { ...timeline, nodes: [timeline.nodes[0]] },
    { ...timeline, nodes: [timeline.nodes[0], timeline.nodes[0]] },
    { ...timeline, nodes: [...timeline.nodes, { id: 'unused', text: 'unused' }] },
    { ...timeline, nodes: [{ id: 'a', text: 'loop', next: 'a' }] },
    { ...timeline, nodes: [{ id: 'a', audio: 'missing.wav' }] },
    { ...timeline, primitive: 'pair_v1' }, { ...pair, primitive: 'timeline_v1' },
    { ...pair, nodes: [pair.nodes[0], { id: 'retry', text: 'loop', next: 'retry' }, pair.nodes[2]] },
    { ...pair, nodes: [{ ...pair.nodes[0], on_match: 'retry' }, pair.nodes[1]] },
    { ...pair, nodes: [{ ...pair.nodes[0], on_miss: 'missing' }, ...pair.nodes.slice(1)] },
  ]) await assert.rejects(inspect(zipJson('activity.json', manifest), 'content'));
});

test('宿主入口绘制与命中可不同，要求各自在画内、有交集、图片存在、槽位唯一且不混格式',async () => {
  const root = {...hostBase,entries:[slot,{...slot,tank:3,rect:[720,432,80,48],hit:[799,479,1,1]}]};
  assert.deepEqual((await inspect(hostEntry(root))).manifest,root);
  for (const bad of [
    {...root,schema_version:undefined}, {...root,schema_version:2}, {...root,entries:[slot,slot]},
    {...root,entries:[slot,entry]}, {...root,entries:[entry,slot]},
    ...[{tank:-1},{tank:4},{tank:0.5},{image:undefined},{image:'other.png'},entry,
      {hit:[80,0,10,10]},{hit:[0,0,1,481]},{rect:[0,0,801,1]},{hit:[0,0,0,1]},{rect:[-1,0,4,4]}]
      .map(fields=>({...root,entries:[{...slot,...fields}]})),
  ]) await assert.rejects(inspect(hostEntry(bad)));
});

test('宿主配对只接受 2–6 对稳定 ID 和各自无重复的左右项，拒绝通用字段',async () => {
  const read = (root:unknown) => inspect(zipJson('activity.json',root),'content');
  assert.deepEqual((await read(matching)).manifest,matching);
  const [a,b] = matching.config.pairs;
  for (const pairs of [[a],Array.from({length:7},(_,i)=>({id:String(i),left:String(i),right:String(i)})),
    [a,{...b,id:a.id}],[a,{...b,id:''}],[a,{...b,left:a.left}],[a,{...b,right:a.right}],[a,{...b,next:'x'}]]) {
    await assert.rejects(read({...matching,config:{...matching.config,pairs}}));
  }
  for (const bad of [{...matching,...pair},{...pair,config:matching.config},{...matching,mechanic:'other'},
    {...matching,config:{...matching.config,title:' '}}]) await assert.rejects(read(bad));
});

test('宿主时间线保留 4+5+3 节点、相对坐标、小数图层和同图多标识，核对摘要及资源引用',async () => {
  const read = (root:unknown) => inspect(hostTimeline(root),'content');
  const root = timelineRoot();
  assert.deepEqual((await read(root)).manifest,root);
  for (const mutate of [
    (r:any)=>r.config.plays[1].node_ids[0]=r.config.plays[0].node_ids[0],
    (r:any)=>r.config.plays[0].threshold_ms[2]=1,
    (r:any)=>r.config.plays[0].reveal_counts.pop(),
    (r:any)=>r.config.plays[0].voice.pop(),
    (r:any)=>r.config.event_id='other',
    (r:any)=>r.catalog.assets.alias.sha256='0'.repeat(64),
    (r:any)=>r.catalog.assets.pic.sha256=r.catalog.assets.alias.sha256='0'.repeat(64),
    (r:any)=>r.catalog.assets.pic.path='missing.png',
    (r:any)=>r.catalog.scenes.home.layers[0].asset='missing',
    (r:any)=>r.catalog.play_art.p0.nodes[0].states.locked.layers[0].asset='missing',
    (r:any)=>r.catalog.play_art.p0.intro_audio_path='missing.ogg',
    (r:any)=>r.catalog.play_art.p0.animations[0].audio_path='x.png',
    (r:any)=>r.catalog.play_art.p0.reveals[0].scene_asset='missing',
    (r:any)=>r.catalog.play_art.p0.animations[0].actors[0].asset='missing',
    (r:any)=>r.catalog.play_art.p0.animations[0].actors=[],
    (r:any)=>r.catalog.play_art.p2.animations[0].scene='missing',
    (r:any)=>r.catalog.play_art.p0.animations[0].scene='home',
    (r:any)=>r.catalog.play_art.p0.final_timeline='missing',
    (r:any)=>r.catalog.play_art.p0.nodes[0].script='unknown',
    (r:any)=>r.catalog.play_art.p0.animations[0].actors=Array(65).fill({asset:'alias',rect:[1,1,1,1],track:'static'}),
  ]) {
    const copy = JSON.parse(JSON.stringify(root));
    mutate(copy);
    await assert.rejects(read(copy),String(mutate));
  }
});
