// Offline preflight for the client packager. No service import, extraction or persistence.
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { inspectArchive } from '../src/activities/archive.js';
import { id, thanksgiving, type Kind } from '../src/activities/protocol.js';
import { ZodError } from 'zod';

async function inspect(path: string, kind: Kind) {
  const {manifest,unpacked_bytes} = await inspectArchive(path,kind);
  const hash = createHash('sha256');
  for await (const data of createReadStream(path)) hash.update(data);
  return {manifest, stats:{bytes:statSync(path).size,unpacked_bytes,sha256:hash.digest('hex')}};
}

try {
  const [release,entryFile,contentFile] = process.argv.slice(2);
  if (!contentFile) throw new Error('用法：node --import tsx scripts/activity-inspect.ts 版本ID 入口.zip 正文.zip');
  const release_id = id.parse(release);
  const entry = await inspect(entryFile,'entry');
  const content = await inspect(contentFile,'content');
  const {activity_id,period_id,primitive} = content.manifest;
  for (const {manifest} of [entry,content]) {
    if (manifest.activity_id !== activity_id || manifest.period_id !== period_id ||
      (manifest.release_id && manifest.release_id !== release_id) ||
      (activity_id === thanksgiving && period_id !== 'legacy-20261126')) throw new Error('manifest_mismatch');
  }
  console.log(JSON.stringify({release_id,activity_id,period_id,primitive,entry:entry.stats,content:content.stats}));
} catch (error) {
  console.error(error instanceof ZodError ? error.issues.slice(0,5).map(e => [e.path,e.code]) :
    error instanceof Error ? error.message : 'invalid_archive');
  process.exitCode = 1;
}
