import { readFile, stat } from 'node:fs/promises';
import { crc32, createInflateRaw } from 'node:zlib';
import { z } from 'zod';
import { id, type Kind } from './protocol.js';

const MiB = 1024 ** 2;
export const ZIP_LIMITS = {
  entry: { bytes: 2 * MiB, unpacked_bytes: 8 * MiB, files: 64 },
  content: { bytes: 32 * MiB, unpacked_bytes: 96 * MiB, files: 512 },
} as const;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('invalid_archive');
}

// Check cardinality before zod walks each item and allocates validation errors.
function boundedArray<T extends z.ZodTypeAny>(item: T, max: number, min = 1) {
  return z.preprocess(
    value => Array.isArray(value) && value.length <= max ? value : undefined,
    z.array(item).min(min),
  );
}
const text = z.string().min(1).max(4096).refine(s => !!s.trim() && !/(:\/\/|javascript:|data:)/i.test(s));
const common = {
  schema_version: z.literal(1).optional(), activity_id: id, period_id: id, release_id: id.optional(),
};
const image = z.string().regex(/\.(png|webp)$/i);
const audio = z.string().regex(/\.(wav|ogg)$/i);
const unit = z.number().min(0).max(1);
const entries = z.object({
  ...common,
  entries: boundedArray(z.object({
    tank_id: id, image: image.optional(), label: text.optional(), z_index: z.number().int().safe().optional(),
    hotspot: z.tuple([unit, unit, unit, unit]),
  }).strict(), 64),
}).strict();
const activity = z.object({
  ...common,
  primitive: z.enum(['timeline_v1', 'pair_v1']),
  nodes: boundedArray(z.object({
    id, text: text.optional(), image: image.optional(), audio: z.union([audio, boundedArray(audio, 64)]).optional(),
    duration_ms: z.number().int().nonnegative().safe().optional(), next: id.optional(), reward_id: id.optional(),
    pairs: boundedArray(z.tuple([text, text]), 64, 2).optional(), on_match: id.optional(), on_miss: id.optional(),
  }).strict(), 512),
}).strict();

function reachable(start: string[], edges: Map<string, string[]>): number {
  const seen = new Set(start);
  for (const from of seen) {
    for (const to of edges.get(from) ?? []) seen.add(to);
  }
  return seen.size;
}

function checkManifest(raw: unknown, kind: Kind, files: Set<string>): Record<string, unknown> {
  if (kind === 'entry') {
    const data = entries.parse(raw);
    const tanks = new Set<string>();
    for (const e of data.entries) {
      check(!tanks.has(e.tank_id) && (e.image || e.label));
      tanks.add(e.tank_id);
      if (e.image) check(files.has(e.image));
      const [x, y, width, height] = e.hotspot;
      check(width > 0 && height > 0 && x + width <= 1 && y + height <= 1);
    }
    return data;
  }

  const data = activity.parse(raw);
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  const ends: string[] = [];
  check(data.nodes.some(n => n.pairs) === (data.primitive === 'pair_v1'));
  for (const n of data.nodes) {
    check(!forward.has(n.id));
    if (n.image) check(files.has(n.image));
    if (n.audio) {
      for (const clip of Array.isArray(n.audio) ? n.audio : [n.audio]) check(files.has(clip));
    }
    let targets: string[] = [];
    if (n.pairs) {
      check(n.on_match && n.on_miss && n.on_match !== n.on_miss && !n.next);
      for (const side of [0, 1]) check(new Set(n.pairs.map(pair => pair[side])).size === n.pairs.length);
      targets = [n.on_match, n.on_miss];
    } else {
      check(!n.on_match && !n.on_miss && (n.text || n.image || n.audio));
      if (n.next) targets = [n.next];
      else ends.push(n.id);
    }
    forward.set(n.id, targets);
    for (const to of targets) {
      if (!reverse.has(to)) reverse.set(to, []);
      reverse.get(to)!.push(n.id);
    }
  }
  // Only user input can branch. A loop of automatic next edges cannot lead to a terminal.
  for (const to of reverse.keys()) check(forward.has(to));
  check(reachable([data.nodes[0].id], forward) === data.nodes.length);
  check(reachable(ends, reverse) === data.nodes.length);
  return data;
}

// ZIP32 only. Accept timestamp and UID/GID extras, never alternate names or ZIP64 sizes.
function checkExtras(buf: Buffer, offset: number, length: number) {
  const end = offset + length;
  while (offset < end) {
    check(offset + 4 <= end && [0x5455, 0x7875, 0x000a].includes(buf.readUInt16LE(offset)));
    offset += 4 + buf.readUInt16LE(offset + 2);
  }
  check(offset === end);
}

function checkPath(name: string, paths: Map<string, 'directory' | 'file'>, explicit: Set<string>) {
  const directory = name.endsWith('/');
  const parts = (directory ? name.slice(0, -1) : name).normalize('NFC').toLowerCase().split('/');
  let path = '';
  for (const [i, part] of parts.entries()) {
    check(part && !/[\\:\u0000-\u001f\u007f]/.test(part) && !/[ .]$/.test(part));
    path = path ? path + '/' + part : part;
    const type = directory || i < parts.length - 1 ? 'directory' : 'file';
    check(!paths.has(path) || paths.get(path) === type);
    paths.set(path, type);
  }
  check(!explicit.has(path));
  explicit.add(path);
  return directory;
}

function checkMedia(name: string, head: Buffer) {
  const ascii = head.toString('latin1', 0, 12);
  switch (name.split('.').pop()?.toLowerCase()) {
    case 'png': return check(ascii.startsWith('\x89PNG\r\n\x1a\n'));
    case 'webp': return check(ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP');
    case 'wav': return check(ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WAVE');
    case 'ogg': return check(ascii.startsWith('OggS'));
    default: throw new Error('invalid_archive');
  }
}

// Verify all uncompressed bytes, retaining only the JSON or the first 12 media bytes.
// Never write archive members to the filesystem or allocate the declared expanded size.
async function verify(data: Buffer, method: number, size: number, crc: number, json: boolean) {
  if (method === 0) {
    check(size === data.length && crc32(data) === crc);
    return data;
  }
  const inflater = createInflateRaw();
  const head = Buffer.alloc(json ? size : Math.min(12, size));
  inflater.end(data);
  let actual = 0;
  let checksum = 0;
  for await (const part of inflater) {
    check(actual + part.length <= size);
    checksum = crc32(part, checksum);
    if (actual < head.length) part.copy(head, actual);
    actual += part.length;
  }
  check(actual === size && checksum === crc && inflater.bytesWritten === data.length);
  return head;
}

/** Inspect a private, completed staging file. Local records must cover the exact bytes
 * preceding the central directory, so a streaming reader sees the same package. */
export async function inspectArchive(path: string, kind: Kind): Promise<{
  unpacked_bytes: number; manifest: Record<string, unknown>;
}> {
  const limits = ZIP_LIMITS[kind];
  const file = await stat(path);
  check(file.isFile() && file.size >= 22 && file.size <= limits.bytes);
  const buf = await readFile(path);
  check(buf.length === file.size);
  const end = buf.length - 22; // No ZIP comment or appended bytes.
  check(buf.readUInt32LE(end) === 0x06054b50 && buf.readUInt16LE(end + 20) === 0);
  const count = buf.readUInt16LE(end + 10);
  check(buf.readUInt32LE(end + 4) === 0 && buf.readUInt16LE(end + 8) === count);
  check(count > 0 && count <= limits.files);
  const directory = buf.readUInt32LE(end + 16);
  check(directory + buf.readUInt32LE(end + 12) === end);

  const root = kind === 'entry' ? 'entry.json' : 'activity.json';
  const files = new Set<string>();
  const paths = new Map<string, 'directory' | 'file'>();
  const explicit = new Set<string>();
  let manifest: unknown;
  let unpacked_bytes = 0;
  let local = 0;
  let record = directory;
  for (let i = 0; i < count; i++) {
    check(record + 46 <= end && buf.readUInt32LE(record) === 0x02014b50);
    const flags = buf.readUInt16LE(record + 8);
    const method = buf.readUInt16LE(record + 10);
    const crc = buf.readUInt32LE(record + 16);
    const compressed = buf.readUInt32LE(record + 20);
    const size = buf.readUInt32LE(record + 24);
    const nameLength = buf.readUInt16LE(record + 28);
    const extra = buf.readUInt16LE(record + 30);
    const attrs = buf.readUInt32LE(record + 38);
    const mode = attrs >>> 28;
    check(method === 0 || method === 8);
    check((flags & ~(method === 8 ? 0x80e : 0x800)) === 0);
    check(buf.readUInt32LE(record + 32) === 0 && buf.readUInt32LE(record + 42) === local);
    check(nameLength > 0 && nameLength <= 240 && record + 46 + nameLength + extra <= end);
    const raw = buf.subarray(record + 46, record + 46 + nameLength);
    check((flags & 0x800) || raw.every(byte => byte < 128));
    const name = utf8.decode(raw);
    const isDir = checkPath(name, paths, explicit);
    check(!mode || mode === (isDir ? 4 : 8));
    check(!(attrs & 0x10) || isDir);
    checkExtras(buf, record + 46 + nameLength, extra);
    unpacked_bytes += size;
    check(unpacked_bytes <= limits.unpacked_bytes);
    if (isDir) check(size === 0);
    else if (name === root) check(size > 0 && size <= MiB);
    else check(/\.(png|webp|wav|ogg)$/i.test(name));

    check(local + 30 <= directory && buf.readUInt32LE(local) === 0x04034b50);
    check(buf.readUInt16LE(local + 6) === flags && buf.readUInt16LE(local + 8) === method);
    check(buf.readUInt16LE(local + 26) === nameLength && buf.subarray(local + 30, local + 30 + nameLength).equals(raw));
    const localExtra = buf.readUInt16LE(local + 28);
    const start = local + 30 + nameLength + localExtra;
    check(start + compressed <= directory);
    checkExtras(buf, local + 30 + nameLength, localExtra);
    const sizes = buf.subarray(record + 16, record + 28);
    if (flags & 8) {
      check(buf.subarray(local + 14, local + 26).every(byte => byte === 0));
      local = start + compressed;
      if (buf.readUInt32LE(local) === 0x08074b50) local += 4;
      check(buf.subarray(local, local + 12).equals(sizes));
      local += 12;
    } else {
      check(buf.subarray(local + 14, local + 26).equals(sizes));
      local = start + compressed;
    }
    check(local <= directory);
    const head = await verify(buf.subarray(start, start + compressed), method, size, crc, name === root);
    if (name === root) manifest = JSON.parse(utf8.decode(head));
    else if (!isDir) {
      checkMedia(name, head);
      files.add(name);
    }
    record += 46 + nameLength + extra;
  }
  check(record === end && local === directory);
  return { unpacked_bytes, manifest: checkManifest(manifest, kind, files) };
}
