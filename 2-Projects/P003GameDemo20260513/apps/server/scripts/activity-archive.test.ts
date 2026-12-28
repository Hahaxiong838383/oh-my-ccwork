import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectArchive, ZIP_LIMITS } from '../src/activities/archive.js';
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
