import { z } from 'zod';
import { validateDeviceSn } from '../device-sn.js';

export const thanksgiving = 'thanksgiving-2026';
export const legacyStart = 1795622400000; // 2026-11-26 00:00 UTC+8
export const leaseMs = 86_400_000;
export const id = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,95}$/);
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const channel = z.enum(['beta', 'stable']);
const counter = z.number().int().safe().nonnegative();
const positive = counter.positive();
const unique = (values: unknown[]) => new Set(values).size === values.length;
const snList = z.array(z.string().refine(sn => validateDeviceSn(sn).ok)).max(1000).refine(unique);
const reason = z.string().trim().min(1).max(200);
const build = z.object({
  package_name: id, version_code: positive, version_name: z.string().trim().min(1).max(96),
  build_track: id,
}).strict();

export const resolveRequest = build.extend({
  schema_version: z.literal(1), request_id: id, product_model: id,
  trigger: z.enum(['boot','idle','click','resume','heartbeat','ready']),
  activity_id: id.nullish(), host_api: positive,
  capabilities: z.array(id).max(64).refine(unique),
  known_revision: counter, current_release_id: id.nullable(), running_release_id: id.nullish(),
}).refine(q => !['click','ready'].includes(q.trigger) || q.activity_id != null);

export const reportRequest = z.object({
  schema_version: z.literal(1), event_id: id, release_id: id, revision: positive,
  channel: channel.optional(), // Echo the original offer. Legacy reports must match exactly one channel.
  stage: z.enum(['download','verify','activate','enter','first_screen','exit','rollback','revoke']),
  result: z.enum(['ok','failed','cancelled']),
  reason: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/), duration_ms: counter,
}).strict();

export const draft = z.object({
  release_id: id, activity_id: id, period_id: id, reason,
  entry_sha256: digest, content_sha256: digest,
  host_api_min: positive, host_api_max: positive,
  requires: z.array(z.enum(['timeline_v1','pair_v1'])).min(1).max(2).refine(unique),
  save_schema: positive, readable_save_schemas: z.array(positive).min(1).max(32).refine(unique),
}).strict().refine(r => r.host_api_min <= r.host_api_max && r.readable_save_schemas.includes(r.save_schema)
  && (r.activity_id !== thanksgiving || r.period_id === 'legacy-20261126'));

const commandBase = z.object({
  channel, expected_revision: counter, operation_id: id, reason,
}).strict();
export const command = z.discriminatedUnion('action', [
  commandBase.extend({ action: z.literal('register'), build, sns: snList }),
  commandBase.extend({
    action: z.enum(['publish','rollback']), release_id: id, start_ms: counter.optional(),
    end_ms: positive.nullable().default(null), all: z.boolean(), sns: snList,
  }),
  commandBase.extend({
    action: z.enum(['pause','resume','offline','revoke','restore']), activity_id: id,
  }),
]);

export type Channel = z.infer<typeof channel>;
export type Build = z.infer<typeof build>;
export type Query = z.infer<typeof resolveRequest>;
export type Report = z.infer<typeof reportRequest>;
export type Draft = z.infer<typeof draft>;
export type Command = z.infer<typeof command>;
export type Kind = 'entry' | 'content';
export type Archive = {
  format?: 'generic' | 'host';
  sha256: string; bytes: number; unpacked_bytes: number; kind: Kind;
  activity_id: string; period_id: string; release_id?: string; primitive?: string;
};
export class ActivityError extends Error {
  constructor(public status: 400|403|404|409|410|413|416|422|503, code: string) { super(code); }
}
