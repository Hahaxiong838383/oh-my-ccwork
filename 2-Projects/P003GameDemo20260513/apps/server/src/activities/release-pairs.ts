import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { ActivityError, digest, id, thanksgiving, type Archive } from './protocol.js';

const row = z.object({
  release_id:id, activity_id:id, period_id:id, entry_sha256:digest, content_sha256:digest,
}).strict();
type Pair = z.infer<typeof row>;

// Operator-provided snapshot, independent of uploads, API requests and the writable archive directory.
export function loadReleasePairs(path = process.env.ACTIVITIES_RELEASE_PAIRS_FILE): ReadonlyMap<string,Pair> {
  const pairs = new Map<string,Pair>();
  if (path) {
    const rows = z.array(row).min(1).max(4096).parse(JSON.parse(readFileSync(path,'utf8')));
    for (const r of rows) {
      if (pairs.has(r.release_id)) throw new Error('duplicate_release_id');
      pairs.set(r.release_id,r);
    }
  }
  return pairs;
}

export function assertReleasePair(pairs: ReadonlyMap<string,Pair>, d: Pick<Pair,'release_id'|'activity_id'|'period_id'>,
  entry: Archive, content: Archive) {
  // Pre-compatibility archive rows have no format and can only be generic.
  const format = entry.format ?? 'generic';
  if (entry.kind !== 'entry' || content.kind !== 'content' || format !== (content.format ?? 'generic')
    || (d.activity_id === thanksgiving && d.period_id !== 'legacy-20261126')
    || [entry,content].some(f => f.activity_id !== d.activity_id || f.period_id !== d.period_id
      || (f.release_id && f.release_id !== d.release_id))) {
    throw new ActivityError(409,'manifest_mismatch');
  }

  const trusted = pairs.get(d.release_id);
  if (format === 'generic' && !trusted) return;
  // A reserved host release ID cannot be claimed with a pair of generic packages.
  if (format !== 'host' || !trusted || trusted.activity_id !== d.activity_id || trusted.period_id !== d.period_id
    || trusted.entry_sha256 !== entry.sha256 || trusted.content_sha256 !== content.sha256) {
    throw new ActivityError(409,'manifest_mismatch');
  }
}
