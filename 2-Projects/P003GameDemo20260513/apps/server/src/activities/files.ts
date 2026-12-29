import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, lstatSync } from 'node:fs';
import { link, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { inspectArchive, ZIP_LIMITS } from './archive.js';
import { isHostManifest } from './host.js';
import { ActivityError, type Archive, type Kind } from './protocol.js';

export function assertFile(dir: string, file: Archive) {
  const stat = lstatSync(join(dir,file.sha256), { throwIfNoEntry:false });
  if (!stat?.isFile() || stat.size !== file.bytes) throw new ActivityError(503,'unavailable');
}

// Normalize only the metadata. The original ZIP and its client-specific manifest stay intact.
export function archiveMetadata(kind: Kind, manifest: Record<string,unknown>, stats: Pick<Archive,'sha256'|'bytes'|'unpacked_bytes'>): Archive {
  const host = isHostManifest(manifest);
  return {
    kind, ...stats, format:host ? 'host' : 'generic',
    activity_id:manifest.activity_id as string, period_id:manifest.period_id as string,
    release_id:manifest.release_id as string|undefined,
    primitive:(host ? manifest.mechanic : manifest.primitive) as string|undefined,
  };
}

export async function upload(dir: string, kind: Kind, request: Request): Promise<Archive> {
  const limit = ZIP_LIMITS[kind].bytes;
  const declared = request.headers.get('content-length');
  if (Number(declared) > limit) throw new ActivityError(413,'too_large');
  if (!request.body) throw new ActivityError(400,'invalid_request');
  await mkdir(dir,{recursive:true,mode:0o700});
  const tmp = join(dir,'.part-'+randomUUID());
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    await pipeline(Readable.fromWeb(request.body as NodeStream<Uint8Array>), async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > limit) throw new ActivityError(413,'too_large');
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(tmp,{flags:'wx',mode:0o600,flush:true}));
    const sha256 = hash.digest('hex');
    if ((declared !== null && Number(declared) !== bytes)
      || (request.headers.has('x-content-sha256') && request.headers.get('x-content-sha256') !== sha256)) {
      throw new ActivityError(422,'integrity_mismatch');
    }
    const {manifest,unpacked_bytes} = await inspectArchive(tmp,kind).catch((e) => {
      if (e.syscall) throw e;
      throw new ActivityError(422,'invalid_archive');
    });
    const file = archiveMetadata(kind,manifest,{sha256,bytes,unpacked_bytes});
    // Hard links publish complete bytes without replacing an existing immutable digest.
    try { await link(tmp,join(dir,sha256)); }
    catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      assertFile(dir,file);
      const existing = createHash('sha256');
      for await (const chunk of createReadStream(join(dir,sha256))) existing.update(chunk);
      if (existing.digest('hex') !== sha256) throw new ActivityError(503,'unavailable');
    }
    return file;
  } finally {
    await unlink(tmp).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  }
}

function singleRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const a = Number(match[1]), b = Number(match[2]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
  const start = match[1] ? a : Math.max(0,size-b);
  const end = match[1] && match[2] ? Math.min(b,size-1) : size-1;
  return start <= end ? {start,end} : null;
}

export function download(dir: string, file: Archive, request: Request) {
  assertFile(dir,file);
  const size = file.bytes;
  const headers = new Headers({
    'Content-Type':'application/zip', 'Accept-Ranges':'bytes', 'Cache-Control':'private, no-store',
    ETag:'"'+file.sha256+'"', 'X-Content-Type-Options':'nosniff',
  });
  const validator = request.headers.get('if-range');
  const range = validator && validator !== headers.get('etag') ? null : request.headers.get('range');
  const span = range === null ? {start:0,end:size-1} : singleRange(range,size);
  if (!span) return Response.json({error:'invalid_range'},{
    status:416,headers:{'Content-Range':'bytes */'+size,'Cache-Control':'no-store'},
  });
  if (range !== null) headers.set('Content-Range','bytes '+span.start+'-'+span.end+'/'+size);
  headers.set('Content-Length',String(span.end-span.start+1));
  const stream = request.method === 'HEAD' ? null :
    Readable.toWeb(createReadStream(join(dir,file.sha256),span),{
      strategy:{highWaterMark:256*1024,size:chunk => chunk.byteLength},
    }) as ReadableStream<Uint8Array>;
  return new Response(stream,{ status:range === null ? 200 : 206, headers });
}
