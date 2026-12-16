import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stripParenAsides } from './paren-filter.js';

export type ConversationRole = 'user' | 'assistant';

export type ConversationItem = {
  id: string;
  account_id: string | null;
  session_id: string;
  role: ConversationRole;
  text: string;
  ts: number;
  tokens: number;
  memory_excluded?: boolean;
  turn_key?: string | null;
  generated_text?: string | null;
  interrupted?: boolean;
};

export type ConversationAddInput = {
  account_id: string | null;
  session_id: string;
  role: ConversationRole;
  text: string;
  ts?: number;
  tokens?: number;
  memory_excluded?: boolean;
  turn_key?: string | null;
  generated_text?: string | null;
  interrupted?: boolean;
};

export type ConversationListOptions = {
  accountId?: string | null;
  sessionId?: string | null;
  limit?: number | null;
};

export type TurnLedgerState = 'completed' | 'truncated' | 'deleted_unheard' | 'retracted' | 'excluded_feedback';

export type PersistTurnByKeyInput = {
  accountId: string;
  sessionId?: string;
  turnKey?: unknown;
  specReqId?: string | null;
  isSyntheticTurnKey?: boolean;
  recordZeroFeedbackDecision?: boolean;
  userText: string;
  assistantText: string;
  generatedText?: string | null;
  memoryExcluded?: boolean;
  deferSideEffectsClaim?: boolean;
};

export type PersistTurnByKeyResult = {
  persisted: boolean;
  effectiveAssistant: string;
  userMsgId?: string;
  assistantMsgId?: string;
  terminalBlocked: boolean;
  shouldRunSideEffects: boolean;
  effectiveState?: TurnLedgerState;
  effectiveGeneratedText?: string | null;
  targetUserId?: string;
  targetAssistantId?: string;
  stateSeq?: number;
  needsMemoryReconcile?: boolean;
};

export type ReconcileInterruptedInput = {
  accountId: string;
  sessionId?: string;
  turnKey: string;
  specReqId?: string | null;
  isSyntheticTurnKey?: boolean;
  recordZeroFeedbackDecision?: boolean;
  userText: string;
  spokenText: string;
  generatedText?: string | null;
  clientGeneratedText?: string | null;
  turnTsMs?: number | null;
  memoryExcluded?: boolean;
  allowInsertIfMissing?: boolean;
  retractTurn?: boolean;
  maxAgeMs?: number;
};

export type ReconcileInterruptedResult = {
  ok: boolean;
  action:
    | 'truncated'
    | 'deleted_unheard'
    | 'inserted_partial'
    | 'inserted_interrupted_turn'
    | 'retracted_turn'
    | 'unchanged'
    | 'already_absent'
    | 'invalid_input';
  userId?: string;
  assistantId?: string;
  previousChars?: number;
  spokenChars?: number;
  effectiveState?: TurnLedgerState;
  effectiveSpokenText?: string;
  effectiveGeneratedText?: string | null;
  targetUserId?: string;
  targetAssistantId?: string;
  stateSeq?: number;
  needsMemoryReconcile?: boolean;
};

type ConversationRow = {
  id: string;
  account_id: string | null;
  session_id: string;
  role: string;
  text: string;
  ts: number;
  tokens: number;
  memory_excluded: number;
  turn_key?: string | null;
  generated_text?: string | null;
  interrupted?: number;
};

type TurnStateRow = {
  account_id: string;
  turn_key: string;
  state: TurnLedgerState;
  spoken_text: string;
  generated_text: string | null;
  user_msg_id: string | null;
  assistant_msg_id: string | null;
  last_user_msg_id: string | null;
  last_assistant_msg_id: string | null;
  state_seq: number;
  mem_reconciled_seq: number;
  side_effects_claimed: number;
  updated_at: number;
};

const DEFAULT_DB_PATH = './data/conversation.db';
const CONVERSATION_COLUMNS = [
  'id',
  'account_id',
  'session_id',
  'role',
  'text',
  'ts',
  'tokens',
  'memory_excluded',
  'turn_key',
  'generated_text',
  'interrupted',
] as const;
const SELECT_COLS = CONVERSATION_COLUMNS.join(', ');
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1_000;

function resolveDbPath(): string {
  const raw = process.env.CONVERSATION_DB_PATH?.trim() || DEFAULT_DB_PATH;
  return resolve(process.cwd(), raw);
}

function toConversationItem(row: ConversationRow | null | undefined): ConversationItem | null {
  if (!row) return null;
  if (row.role !== 'user' && row.role !== 'assistant') return null;
  return {
    id: row.id,
    account_id: row.account_id,
    session_id: row.session_id,
    role: row.role,
    text: row.text,
    ts: row.ts,
    tokens: Number(row.tokens) || 0,
    memory_excluded: !!row.memory_excluded,
    ...(row.turn_key ? { turn_key: row.turn_key } : {}),
    ...(row.generated_text ? { generated_text: row.generated_text } : {}),
    ...(row.interrupted ? { interrupted: true } : {}),
  };
}

function normalizeLimit(limit: number | null | undefined): number {
  if (!Number.isFinite(limit) || !limit) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT);
}

export function isValidTurnKey(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const k = raw.trim();
  return Boolean(k && k.length <= 160 && /^[\x21-\x7e]+$/.test(k));
}

function validTurnKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const k = raw.trim();
  if (!k || k.length > 160 || !/^[\x21-\x7e]+$/.test(k)) return '';
  return k;
}

function serializeNonStringTurnKey(raw: unknown, seen = new WeakSet<object>(), depth = 0): string | null {
  if (depth > 8) return null;
  if (raw === null) return 'null';
  if (raw === undefined) return 'undef';
  const t = typeof raw;
  if (t === 'string') return `str:${JSON.stringify(raw)}`;
  if (t === 'number') {
    if (!Number.isFinite(raw)) return null;
    return `num:${Object.is(raw, -0) ? '-0' : String(raw)}`;
  }
  if (t === 'boolean') return `bool:${raw ? '1' : '0'}`;
  if (t === 'bigint') return `big:${(raw as bigint).toString()}`;
  if (t !== 'object') return null;

  const obj = raw as object;
  if (seen.has(obj)) return null;
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (obj.length > 64) return null;
      // P2-05 Round-7: 使用 Reflect.ownKeys 一次性审计全部自有键（含不可枚举属性与 Symbol），
      // 严禁 Object.defineProperty([], 'n', { value: 1 }) 等不可枚举附加属性与空数组 [] 哈希碰撞。
      const allOwn = Reflect.ownKeys(obj);
      if (allOwn.length !== obj.length + 1) return null;
      for (const k of allOwn) {
        if (typeof k !== 'string') return null;
        if (k === 'length') continue;
        const idx = Number(k);
        if (!Number.isInteger(idx) || idx < 0 || idx >= obj.length || String(idx) !== k) return null;
      }
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        const desc = Object.getOwnPropertyDescriptor(obj, i);
        if (!desc || !desc.enumerable || !('value' in desc)) return null;
        const sub = serializeNonStringTurnKey(desc.value, seen, depth + 1);
        if (sub === null) return null;
        parts.push(sub);
      }
      return `arr:[${parts.join(',')}]`;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== null && proto !== Object.prototype) return null;
    const allOwn = Reflect.ownKeys(obj);
    if (allOwn.length > 64) return null;
    const keys: string[] = [];
    for (const k of allOwn) {
      if (typeof k !== 'string') return null;
      const desc = Object.getOwnPropertyDescriptor(obj, k);
      if (!desc || !desc.enumerable || !('value' in desc)) return null;
      keys.push(k);
    }
    keys.sort();
    const parts: string[] = [];
    for (const k of keys) {
      const desc = Object.getOwnPropertyDescriptor(obj, k)!;
      const sub = serializeNonStringTurnKey(desc.value, seen, depth + 1);
      if (sub === null) return null;
      parts.push(`${JSON.stringify(k)}:${sub}`);
    }
    return `obj:{${parts.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * 持久化入口键归一（P2-05 Round-5 闭环）：
 * 1) 仅 undefined/null/纯空白字符串视为旧版无键兼容；
 * 2) 合法字符串原样保留，超长/特殊字符字符串按 SHA-256 折叠；
 * 3) 非字符串值绝不调 String(raw)（防止 {n:1}/{n:2} 碰撞为 "[object Object]" 或 {toString:null} 抛异常），
 *    纯数据对象/数组/数值做无原型调用的确定性结构序列化哈希；不透明实例/循环引用/函数/Symbol 在写入入口显式拒绝。
 */
function normalizePersistTurnKey(raw: unknown, opts?: { throwOnUnsupported?: boolean }): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    const tag = serializeNonStringTurnKey(raw);
    if (tag === null) {
      if (opts?.throwOnUnsupported) {
        throw new TypeError('invalid unsupported non-string turnKey');
      }
      return '';
    }
    return `sha256:${createHash('sha256').update(`typed:${tag}`).digest('hex')}`;
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const valid = validTurnKey(trimmed);
  if (valid) return valid;
  return `sha256:${createHash('sha256').update(`str:${trimmed}`).digest('hex')}`;
}

function isEffectiveRealFeedbackClaim(claimedKey: string | null | undefined, flag: number | null | undefined): boolean {
  if (!claimedKey) return false;
  if ((flag ?? 0) !== 0) return true;
  return !claimedKey.includes('\t');
}

/**
 * 对齐 Rust Worker textproc::strip_stage_directions (MAX_INNER = 16) + 控制标记清洗：
 * 保证 Brain 侧落库 spoken_text / conversation.text 与 Rust TTS 实际播报正文完全一致，
 * 同时在 generated_text 中保留原始完整模型输出（含舞台指示）。
 */
export function stripUnspokenStageDirectionsForHistory(raw: string): string {
  if (!raw) return '';
  const withoutDev = stripParenAsides(
    raw
      .replace(/\[\[DEV:[^\]]*\]\]/gi, '')
      .replace(/\[EXIT\]/gi, ''),
  );
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['（', '）'],
    ['(', ')'],
    ['【', '】'],
    ['[', ']'],
    ['*', '*'],
  ];
  const chars = [...withoutDev];
  let out = '';
  let i = 0;
  while (i < chars.length) {
    const c = chars[i]!;
    const pair = pairs.find(([open]) => open === c);
    if (pair) {
      const close = pair[1];
      let off = -1;
      for (let k = 0; k <= 16 && i + 1 + k < chars.length; k += 1) {
        if (chars[i + 1 + k] === close) {
          off = k;
          break;
        }
      }
      if (off >= 0 && (c !== '*' || off > 0)) {
        i += off + 2;
        continue;
      }
    }
    out += c;
    i += 1;
  }
  return out.trim();
}

const SQL_IS_REAL_FEEDBACK_CLAIM_F =
  '(f.claimed_key_is_real = 1 OR (f.claimed_turn_key IS NOT NULL AND instr(f.claimed_turn_key, char(9)) = 0))';

function encodeSyntheticSpecClaimKey(specReqId: string): string {
  return `spec\t${specReqId}`;
}

function normalizeFeedbackClaimKey(raw: unknown, hasRealTurnKey: boolean): string {
  if (hasRealTurnKey) {
    return normalizePersistTurnKey(raw);
  }
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('\t')) return trimmed;
  if (trimmed.startsWith('spec:')) return `spec\t${trimmed.slice(5)}`;
  if (trimmed.startsWith('anon:')) return `anon\t${trimmed.slice(5)}`;
  if (trimmed.startsWith('chat:')) return `chat\t${trimmed.slice(5)}`;
  return `synth\t${trimmed}`;
}

function normalizeExistingFeedbackClaimKeyForLookup(raw: unknown): string {
  if (typeof raw === 'string' && raw.includes('\t')) {
    return raw.trim();
  }
  return normalizePersistTurnKey(raw);
}

function normalizeSpokenLineageCore(raw: string): string {
  const clean = stripUnspokenStageDirectionsForHistory(raw);
  return clean
    .replace(/[\s，,。！!？?、；;：:“”"‘’'（）()【】\[\]—\-~～·…]/g, '')
    .trim();
}

const WORKER_FILLER_WORDS = [
  '让我想一想',
  '让我想想',
  '我想想',
  '这个嘛',
  '好的',
  '好嘞',
  '好呀',
  '好啊',
] as const;
const WORKER_FILLER_SINGLE = new Set(['哈', '唔', '好', '行']);
const WORKER_FILLER_RUN = new Set(['嗯', '哦']);
const WORKER_FILLER_PUNCT = new Set([',', '，', '。', '、', '…', '～', '~', '!', '！', '?', '？']);

type ReferenceCleanVariant = {
  clean: string;
  utf16OffsetInBaseClean: number;
};

function collectWorkerLeadingFillerVariantsWithOffset(cleanRaw: string): ReferenceCleanVariant[] {
  const trimmed = cleanRaw.trim();
  if (!trimmed) return [];
  const leadTrimOffset = cleanRaw.indexOf(trimmed);
  const baseOffset = leadTrimOffset >= 0 ? leadTrimOffset : 0;
  const out: ReferenceCleanVariant[] = [{ clean: trimmed, utf16OffsetInBaseClean: baseOffset }];
  let chars = [...trimmed];
  let consumedUtf16 = 0;
  for (let stripCount = 0; stripCount < 3; stripCount += 1) {
    let wordLen = 0;
    for (const w of WORKER_FILLER_WORDS) {
      const wc = [...w];
      if (chars.length >= wc.length && wc.every((ch, idx) => chars[idx] === ch)) {
        wordLen = wc.length;
        break;
      }
    }
    if (wordLen === 0 && chars.length > 0 && WORKER_FILLER_RUN.has(chars[0]!)) {
      const runCh = chars[0]!;
      while (wordLen < chars.length && chars[wordLen] === runCh) {
        wordLen += 1;
      }
    }
    if (wordLen === 0 && chars.length > 0 && WORKER_FILLER_SINGLE.has(chars[0]!)) {
      wordLen = 1;
    }
    if (wordLen === 0) break;
    let i = wordLen;
    while (i < chars.length && /\s/.test(chars[i]!)) i += 1;
    const punctStart = i;
    while (i < chars.length && WORKER_FILLER_PUNCT.has(chars[i]!)) i += 1;
    if (i === punctStart) break;
    while (i < chars.length && /\s/.test(chars[i]!)) i += 1;
    if (i >= chars.length) break;
    const drainedUtf16 = chars.slice(0, i).join('').length;
    consumedUtf16 += drainedUtf16;
    chars = chars.slice(i);
    const nextStr = chars.join('').trim();
    if (!nextStr) break;
    if (!out.some((x) => x.clean === nextStr)) {
      out.push({ clean: nextStr, utf16OffsetInBaseClean: baseOffset + consumedUtf16 });
    }
  }
  return out;
}

function collectWorkerLeadingFillerVariants(raw: string): string[] {
  const variants = collectWorkerLeadingFillerVariantsWithOffset(raw).map((v) => v.clean);
  return variants.length > 0 ? variants : [''];
}

function buildAllowedReferenceCleanVariants(referenceTextRaw: string): ReferenceCleanVariant[] {
  const clean = stripUnspokenStageDirectionsForHistory(referenceTextRaw);
  if (!clean) return [];
  return collectWorkerLeadingFillerVariantsWithOffset(clean);
}

const RUST_SEGMENTER_SENTENCE_ENDINGS = new Set(['。', '！', '？', '；', '!', '?', ';', '…', '~', '～', '\n']);
const SPOKEN_LINEAGE_PUNCT_CHAR_RE = /^[\s，,。！!？?、；;：:“”"‘’'（）()【】\[\]—\-~～·…]$/;

function alignCorePrefixEndUtf16(candCore: string, refVariant: string): number {
  const cChars = [...candCore];
  if (cChars.length === 0) return -1;
  const rChars = [...refVariant];
  let cIdx = 0;
  let utf16Pos = 0;
  for (let rIdx = 0; rIdx < rChars.length; rIdx += 1) {
    const rCh = rChars[rIdx]!;
    if (SPOKEN_LINEAGE_PUNCT_CHAR_RE.test(rCh)) {
      utf16Pos += rCh.length;
      continue;
    }
    if (rCh !== cChars[cIdx]) return -1;
    utf16Pos += rCh.length;
    cIdx += 1;
    if (cIdx === cChars.length) return utf16Pos;
  }
  return -1;
}

/**
 * 对齐 Rust Worker `segmenter.rs` + `pipeline.rs` 的确定性分段对齐器：
 * - 首段（!flushedAny）允许在累计 >= 4 字的 `，` / `：` / `——` 或任意句末标点切分；
 * - 后续分段仅允许在 `RUST_SEGMENTER_SENTENCE_ENDINGS` 切分（绝不在单破折号 `—`、顿号 `、` 或第 2+ 段逗号切分）；
 * - 每段支持完整播出、0 字节跳过、或 `1..L-1` 半句合成失败前缀续播，并返回实播末尾在 `refVariant` 中的精确 UTF-16 偏移。
 */
function alignSegmenterPlayoutEndUtf16(candClean: string, refVariant: string): number {
  const candTrim = candClean.trim();
  if (!candTrim || !refVariant) return -1;
  const C = [...candTrim];
  const R = [...refVariant];
  const M = C.length;
  const N = R.length;
  if (M === 0 || N === 0) return -1;

  const rUtf16: number[] = new Array(N + 1);
  rUtf16[0] = 0;
  for (let i = 0; i < N; i += 1) {
    rUtf16[i + 1] = rUtf16[i]! + R[i]!.length;
  }

  const skipWsR = (idx: number): number => {
    let p = idx;
    while (p < N && /\s/.test(R[p]!)) p += 1;
    return p;
  };
  const skipWsC = (idx: number): number => {
    let p = idx;
    while (p < M && /\s/.test(C[p]!)) p += 1;
    return p;
  };

  const visited = new Set<string>();
  const search = (cPos: number, rStartRaw: number, flushedAny: boolean, hadGap: boolean, sawFullSeg: boolean): number => {
    const rStart = skipWsR(rStartRaw);
    if (cPos >= M) return rUtf16[rStart]!;
    if (rStart >= N) return -1;
    const stateKey = `${cPos}:${rStart}:${flushedAny ? 1 : 0}:${hadGap ? 1 : 0}:${sawFullSeg ? 1 : 0}`;
    if (visited.has(stateKey)) return -1;
    visited.add(stateKey);

    const segEnds: number[] = [];
    for (let p = rStart; p < N; p += 1) {
      const ch = R[p]!;
      const segLen = p - rStart + 1;
      const isSentEnd = RUST_SEGMENTER_SENTENCE_ENDINGS.has(ch);
      const isFirstClauseEnd =
        !flushedAny &&
        segLen >= 4 &&
        (ch === '，' || ch === '：' || (ch === '—' && p > rStart && R[p - 1] === '—'));
      if (isSentEnd || isFirstClauseEnd || p + 1 === N) {
        segEnds.push(p + 1);
        if (isSentEnd && p + 1 < N && /^[”"’'）)]$/.test(R[p + 1]!)) {
          segEnds.push(p + 2);
        }
      }
    }

    for (const segEnd of segEnds) {
      let ts = rStart;
      let te = segEnd;
      while (ts < te && /\s/.test(R[ts]!)) ts += 1;
      while (te > ts && /\s/.test(R[te - 1]!)) te -= 1;
      const L = te - ts;
      const nextR = skipWsR(segEnd);
      if (L <= 0) continue;

      let maxK = 0;
      const lim = Math.min(L, M - cPos);
      while (maxK < lim && C[cPos + maxK] === R[ts + maxK]) {
        maxK += 1;
      }

      // 1) 完整播完本段
      if (maxK === L) {
        const cNext = nextR > segEnd ? skipWsC(cPos + L) : cPos + L;
        if (cNext === M) {
          if (!hadGap || sawFullSeg || M >= 2) {
            return rUtf16[te]!;
          }
        } else if (nextR < N) {
          const hit = search(cNext, nextR, true, hadGap, true);
          if (hit >= 0) return hit;
        }
      }

      // 2) 在本段中途被打断结束（后续不再续播其他段）
      if (maxK >= 1 && maxK < L && cPos + maxK === M) {
        if (!hadGap || sawFullSeg || M >= 2) {
          return rUtf16[ts + maxK]!;
        }
      }

      // 3) 本段 TTS 半句报错（播出 1..min(maxK, L-1) 字前缀）后继续播后续段
      if (nextR < N && maxK >= 1) {
        const maxPart = Math.min(maxK, L - 1);
        for (let k = maxPart; k >= 1; k -= 1) {
          const hit = search(cPos + k, nextR, true, true, sawFullSeg);
          if (hit >= 0) return hit;
        }
      }
    }

    // 4) 本段 0 字节合成失败跳过，续播后续段
    for (const segEnd of segEnds) {
      const nextR = skipWsR(segEnd);
      if (nextR < N) {
        const hit = search(cPos, nextR, true, true, sawFullSeg);
        if (hit >= 0) return hit;
      }
    }

    return -1;
  };

  return search(0, 0, false, false, false);
}

export function alignSpokenToReferenceEndUtf16(candidateSpokenRaw: string, referenceTextRaw: string): number {
  const candClean = stripUnspokenStageDirectionsForHistory(candidateSpokenRaw);
  if (!candClean) return 0;
  const variants = buildAllowedReferenceCleanVariants(referenceTextRaw);
  if (!variants.length) return -1;
  for (const v of variants) {
    const segHit = alignSegmenterPlayoutEndUtf16(candClean, v.clean);
    if (segHit >= 0) return v.utf16OffsetInBaseClean + segHit;
  }
  const candCore = normalizeSpokenLineageCore(candClean);
  if (candCore) {
    for (const v of variants) {
      const vCore = normalizeSpokenLineageCore(v.clean);
      if (vCore && vCore.startsWith(candCore)) {
        const prefHit = alignCorePrefixEndUtf16(candCore, v.clean);
        if (prefHit >= 0) return v.utf16OffsetInBaseClean + prefHit;
      }
    }
  }
  return -1;
}

function isSameReplySpokenSubstring(candidateSpokenRaw: string, referenceTextRaw: string): boolean {
  if (!candidateSpokenRaw.trim() || !referenceTextRaw.trim()) return true;
  const candClean = stripUnspokenStageDirectionsForHistory(candidateSpokenRaw);
  const refClean = stripUnspokenStageDirectionsForHistory(referenceTextRaw);
  if (!candClean) return true;
  if (!refClean) return false;
  return alignSpokenToReferenceEndUtf16(candidateSpokenRaw, referenceTextRaw) >= 0;
}

function isSameReplyClientGeneratedLineage(clientGenRaw: string, referenceGenRaw: string): boolean {
  const clientTrim = clientGenRaw.trim();
  const refTrim = referenceGenRaw.trim();
  if (!clientTrim || !refTrim) return true;
  const clientClean = stripUnspokenStageDirectionsForHistory(clientTrim);
  const refClean = stripUnspokenStageDirectionsForHistory(refTrim);
  const clientCore = normalizeSpokenLineageCore(clientTrim);
  const refCore = normalizeSpokenLineageCore(refTrim);
  if (!clientCore && !refCore) return true;
  if (!clientCore || !refCore) {
    return Boolean(
      clientClean &&
        refClean &&
        (refClean.startsWith(clientClean) || clientClean.startsWith(refClean)),
    );
  }
  if (refCore.startsWith(clientCore) || clientCore.startsWith(refCore)) return true;
  const clientVariants = buildAllowedReferenceCleanVariants(clientTrim);
  const refVariants = buildAllowedReferenceCleanVariants(refTrim);
  for (const cv of clientVariants) {
    const cvCore = normalizeSpokenLineageCore(cv.clean);
    if (!cvCore) continue;
    for (const rv of refVariants) {
      const rvCore = normalizeSpokenLineageCore(rv.clean);
      if (!rvCore) continue;
      if (rvCore.startsWith(cvCore) || cvCore.startsWith(rvCore)) return true;
    }
  }
  if (isCompatibleGeneratedLineage('', refTrim, clientTrim, false)) return true;
  return false;
}

export function isCompatibleGeneratedLineage(
  spokenPrefixRaw: string,
  existingGenRaw: string | null | undefined,
  candidateGenRaw: string,
  requireExactCleanMatch = false,
): boolean {
  const cand = candidateGenRaw.trim();
  if (!cand) return false;
  const candClean = stripUnspokenStageDirectionsForHistory(cand);
  const spk = spokenPrefixRaw.trim();
  const ex = typeof existingGenRaw === 'string' ? existingGenRaw.trim() : '';
  if (spk) {
    if (requireExactCleanMatch) {
      if (candClean !== spk && cand !== spk) return false;
      if (ex && ex !== spk && !cand.startsWith(ex)) return false;
      return true;
    }
    if (!candClean.startsWith(spk) && !cand.startsWith(spk) && !isSameReplySpokenSubstring(spk, cand)) {
      return false;
    }
  }
  if (ex) {
    if (cand.startsWith(ex)) return true;
    const exClean = stripUnspokenStageDirectionsForHistory(ex);
    if (ex === exClean && candClean.startsWith(exClean)) return true;
    if (ex === exClean && collectWorkerLeadingFillerVariants(candClean).some((v) => v.startsWith(exClean))) {
      return true;
    }
    const exTail =
      spk && ex.startsWith(spk)
        ? ex.slice(spk.length)
        : spk && exClean.startsWith(spk)
          ? exClean.slice(spk.length)
          : ex;
    const candTail =
      spk && cand.startsWith(spk)
        ? cand.slice(spk.length)
        : spk && candClean.startsWith(spk)
          ? candClean.slice(spk.length)
          : candClean;
    if (
      ex !== exClean ||
      /[。！？!?；;\n，,、：:]/.test(exTail) ||
      [...exTail].length > 3 ||
      (exTail.length > 0 &&
        (() => {
          const exChars = [...exTail];
          const candChars = [...candTail];
          let common = 0;
          while (common < exChars.length && common < candChars.length && exChars[common] === candChars[common]) {
            common += 1;
          }
          return common < Math.max(1, exChars.length - 1);
        })())
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 在已有 generated_text 与新到候选之间择优：必须长于当前 spokenText（0 字删除/回撤轮只需非空），
 * 且必须满足同源前缀/舞台指示投影一致性（严禁不同回复重放跨轮串写），同源更长完整原文自动升级覆盖流式短片段。
 */
export function pickBetterGeneratedText(
  existingGen: string | null | undefined,
  candidateGen: string | null | undefined,
  spokenText: string,
  lineageSpokenPrefix = spokenText,
  requireExactCleanMatch = false,
): string | null {
  const spokenLen = [...spokenText.trim()].length;
  const norm = (s: string | null | undefined): string | null => {
    const t = typeof s === 'string' ? s.trim() : '';
    if (!t) return null;
    return [...t].length > spokenLen ? t : null;
  };
  const a = norm(existingGen);
  const bRaw = norm(candidateGen);
  const b =
    bRaw && isCompatibleGeneratedLineage(lineageSpokenPrefix, a, bRaw, requireExactCleanMatch) ? bRaw : null;
  if (!a) return b;
  if (!b) return a;
  return [...b].length > [...a].length ? b : a;
}

class ConversationStore {
  private readonly db: DatabaseSync;

  constructor() {
    const dbPath = resolveDbPath();
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversation (
        id TEXT PRIMARY KEY,
        account_id TEXT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        text TEXT NOT NULL,
        ts INTEGER NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_conversation_account_ts
      ON conversation (account_id, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_conversation_session_ts
      ON conversation (session_id, ts);
      CREATE TABLE IF NOT EXISTS conversation_turn_state (
        account_id TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('completed', 'truncated', 'deleted_unheard', 'retracted', 'excluded_feedback')),
        spoken_text TEXT NOT NULL DEFAULT '',
        generated_text TEXT,
        user_msg_id TEXT,
        assistant_msg_id TEXT,
        last_user_msg_id TEXT,
        last_assistant_msg_id TEXT,
        state_seq INTEGER NOT NULL DEFAULT 0,
        mem_reconciled_seq INTEGER NOT NULL DEFAULT 0,
        side_effects_claimed INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, turn_key)
      );
      CREATE TABLE IF NOT EXISTS feedback_gen_claim (
        account_id TEXT NOT NULL,
        feedback_gen INTEGER NOT NULL,
        turn_key TEXT NOT NULL,
        feedback_recorded INTEGER NOT NULL DEFAULT 0,
        claimed_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, feedback_gen)
      );
      CREATE TABLE IF NOT EXISTS feedback_arm_ledger (
        gen INTEGER PRIMARY KEY,
        account_id TEXT NOT NULL,
        armed_at INTEGER NOT NULL,
        expire_at INTEGER NOT NULL,
        consumed_at INTEGER,
        claimed_turn_key TEXT,
        claimed_key_is_real INTEGER NOT NULL DEFAULT 0,
        spec_req_id TEXT,
        feedback_recorded INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_feedback_arm_ledger_account
      ON feedback_arm_ledger (account_id, gen DESC);
      CREATE INDEX IF NOT EXISTS idx_feedback_arm_ledger_claim
      ON feedback_arm_ledger (account_id, claimed_turn_key);
      CREATE TABLE IF NOT EXISTS feedback_spec_binding (
        account_id TEXT NOT NULL,
        spec_req_id TEXT NOT NULL,
        feedback_gen INTEGER NOT NULL,
        raw_generated_text TEXT,
        forwarded_assistant_text TEXT,
        raw_gen_instance_id TEXT,
        settled_turn_key TEXT,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, spec_req_id)
      );
      CREATE TABLE IF NOT EXISTS feedback_turn_decision (
        account_id TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        feedback_gen INTEGER NOT NULL,
        decided_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, turn_key)
      );
      CREATE TABLE IF NOT EXISTS feedback_spec_settlement (
        account_id TEXT NOT NULL,
        spec_req_id TEXT NOT NULL,
        feedback_gen INTEGER NOT NULL,
        settled_turn_key TEXT,
        settled_key_is_synthetic INTEGER NOT NULL DEFAULT 0,
        raw_generated_text TEXT,
        forwarded_assistant_text TEXT,
        raw_gen_instance_id TEXT,
        decided_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, spec_req_id)
      );
      CREATE TABLE IF NOT EXISTS conversation_turn_msg_history (
        account_id TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        role TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        PRIMARY KEY (account_id, turn_key, msg_id)
      );
    `);
    const stateCols = this.db.prepare('PRAGMA table_info(conversation_turn_state)').all() as Array<{ name: string }>;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const fbLedgerCols = this.db.prepare('PRAGMA table_info(feedback_arm_ledger)').all() as Array<{ name: string }>;
      if (!fbLedgerCols.some((c) => c.name === 'claimed_key_is_real')) {
        this.db.exec('ALTER TABLE feedback_arm_ledger ADD COLUMN claimed_key_is_real INTEGER NOT NULL DEFAULT 1');
      }
      // P1-07-C Round-14: 原子迁移事务 + 每次启动幂等自愈修复（即使外部进程在旧版 ALTER TABLE DEFAULT 0 后、UPDATE 前崩溃退出，重启也自动将全部非 \t 键恢复为 1）
      this.db.exec(
        'UPDATE feedback_arm_ledger SET claimed_key_is_real = 1 WHERE claimed_turn_key IS NOT NULL AND claimed_key_is_real = 0 AND instr(claimed_turn_key, char(9)) = 0',
      );
      this.db.exec(
        'UPDATE feedback_arm_ledger SET claimed_key_is_real = 0 WHERE claimed_turn_key IS NULL OR (claimed_key_is_real != 0 AND instr(claimed_turn_key, char(9)) > 0)',
      );
      if (!fbLedgerCols.some((c) => c.name === 'spec_req_id')) {
        this.db.exec('ALTER TABLE feedback_arm_ledger ADD COLUMN spec_req_id TEXT');
      }
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_feedback_arm_ledger_spec ON feedback_arm_ledger (account_id, spec_req_id)',
      );
      const fbSpecCols = this.db.prepare('PRAGMA table_info(feedback_spec_binding)').all() as Array<{ name: string }>;
      if (!fbSpecCols.some((c) => c.name === 'raw_generated_text')) {
        this.db.exec('ALTER TABLE feedback_spec_binding ADD COLUMN raw_generated_text TEXT');
      }
      if (!fbSpecCols.some((c) => c.name === 'forwarded_assistant_text')) {
        this.db.exec('ALTER TABLE feedback_spec_binding ADD COLUMN forwarded_assistant_text TEXT');
      }
      if (!fbSpecCols.some((c) => c.name === 'raw_gen_instance_id')) {
        this.db.exec('ALTER TABLE feedback_spec_binding ADD COLUMN raw_gen_instance_id TEXT');
      }
      if (!fbSpecCols.some((c) => c.name === 'settled_turn_key')) {
        this.db.exec('ALTER TABLE feedback_spec_binding ADD COLUMN settled_turn_key TEXT');
      }
      const fbSettleCols = this.db.prepare('PRAGMA table_info(feedback_spec_settlement)').all() as Array<{ name: string }>;
      if (!fbSettleCols.some((c) => c.name === 'forwarded_assistant_text')) {
        this.db.exec('ALTER TABLE feedback_spec_settlement ADD COLUMN forwarded_assistant_text TEXT');
      }
      // P1-02 Round-29: 启动幂等回填既有非吐槽轮次的零代次决策，防止历史存量正常轮缺失决策记录
      this.db.exec(
        `INSERT OR IGNORE INTO feedback_turn_decision (account_id, turn_key, feedback_gen, decided_at)
         SELECT account_id, turn_key, 0, updated_at
         FROM conversation_turn_state
         WHERE state != 'excluded_feedback'`,
      );
      this.db.exec('COMMIT');
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
    if (!stateCols.some((c) => c.name === 'last_user_msg_id')) {
      this.db.exec('ALTER TABLE conversation_turn_state ADD COLUMN last_user_msg_id TEXT');
    }
    if (!stateCols.some((c) => c.name === 'last_assistant_msg_id')) {
      this.db.exec('ALTER TABLE conversation_turn_state ADD COLUMN last_assistant_msg_id TEXT');
    }
    if (!stateCols.some((c) => c.name === 'state_seq')) {
      this.db.exec('ALTER TABLE conversation_turn_state ADD COLUMN state_seq INTEGER NOT NULL DEFAULT 0');
    }
    if (!stateCols.some((c) => c.name === 'mem_reconciled_seq')) {
      this.db.exec('ALTER TABLE conversation_turn_state ADD COLUMN mem_reconciled_seq INTEGER NOT NULL DEFAULT 0');
    }
    if (!stateCols.some((c) => c.name === 'side_effects_claimed')) {
      this.db.exec('ALTER TABLE conversation_turn_state ADD COLUMN side_effects_claimed INTEGER NOT NULL DEFAULT 0');
    }
    const cols = this.db.prepare('PRAGMA table_info(conversation)').all() as Array<{ name: string }>;
    if (!cols.some((col) => col.name === 'memory_excluded')) {
      this.db.exec('ALTER TABLE conversation ADD COLUMN memory_excluded INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.some((col) => col.name === 'tokens')) {
      this.db.exec('ALTER TABLE conversation ADD COLUMN tokens INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.some((col) => col.name === 'turn_key')) {
      this.db.exec('ALTER TABLE conversation ADD COLUMN turn_key TEXT');
    }
    if (!cols.some((col) => col.name === 'generated_text')) {
      this.db.exec('ALTER TABLE conversation ADD COLUMN generated_text TEXT');
    }
    if (!cols.some((col) => col.name === 'interrupted')) {
      this.db.exec('ALTER TABLE conversation ADD COLUMN interrupted INTEGER NOT NULL DEFAULT 0');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_conversation_turn_key ON conversation (account_id, turn_key)');
  }

  add(input: ConversationAddInput): ConversationItem {
    const sessionId = input.session_id.trim();
    const text = input.text.trim();
    const accountId = typeof input.account_id === 'string' && input.account_id.trim() ? input.account_id.trim() : null;
    const turnKey = validTurnKey(input.turn_key) || null;
    const generatedText =
      typeof input.generated_text === 'string' && input.generated_text.trim() ? input.generated_text.trim() : null;
    const interrupted = !!input.interrupted;
    const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) && input.ts > 0 ? Math.trunc(input.ts) : Date.now();
    const item: ConversationItem = {
      id: randomUUID(),
      account_id: accountId,
      session_id: sessionId,
      role: input.role,
      text,
      ts,
      tokens: input.tokens ?? 0,
      memory_excluded: !!input.memory_excluded,
      ...(turnKey ? { turn_key: turnKey } : {}),
      ...(generatedText ? { generated_text: generatedText } : {}),
      ...(interrupted ? { interrupted: true } : {}),
    };

    this.db
      .prepare(`INSERT INTO conversation (${SELECT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) `)
      .run(
        item.id,
        item.account_id,
        item.session_id,
        item.role,
        item.text,
        item.ts,
        item.tokens,
        item.memory_excluded ? 1 : 0,
        turnKey,
        generatedText,
        interrupted ? 1 : 0,
      );
    if (accountId && turnKey) {
      this.db
        .prepare(
          'INSERT OR IGNORE INTO conversation_turn_msg_history (account_id, turn_key, role, msg_id) VALUES (?, ?, ?, ?)',
        )
        .run(accountId, turnKey, item.role, item.id);
    }

    return item;
  }

  getById(id: string): ConversationItem | null {
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (!trimmed) return null;
    const row = this.db
      .prepare(
        `SELECT ${SELECT_COLS} FROM conversation c
         WHERE c.id = ?
           AND (
             c.account_id IS NULL OR c.turn_key IS NULL OR c.turn_key = '' OR NOT EXISTS (
               SELECT 1 FROM feedback_arm_ledger f
               WHERE f.account_id = c.account_id AND ${SQL_IS_REAL_FEEDBACK_CLAIM_F} AND f.claimed_turn_key = c.turn_key
             )
           )
         LIMIT 1`,
      )
      .get(trimmed) as ConversationRow | undefined;
    return toConversationItem(row);
  }

  list(opts: ConversationListOptions = {}): ConversationItem[] {
    const accountId = typeof opts.accountId === 'string' && opts.accountId.trim() ? opts.accountId.trim() : null;
    const sessionId = typeof opts.sessionId === 'string' && opts.sessionId.trim() ? opts.sessionId.trim() : null;
    const limit = normalizeLimit(opts.limit);
    const where: string[] = [
      `(account_id IS NULL OR turn_key IS NULL OR turn_key = '' OR NOT EXISTS (
        SELECT 1 FROM feedback_arm_ledger f
        WHERE f.account_id = conversation.account_id AND ${SQL_IS_REAL_FEEDBACK_CLAIM_F} AND f.claimed_turn_key = conversation.turn_key
      ))`,
    ];
    const params: (string | number)[] = [];

    if (accountId) {
      where.push('account_id = ?');
      params.push(accountId);
    }
    if (sessionId) {
      where.push('session_id = ?');
      params.push(sessionId);
    }

    const whereSql = ` WHERE ${where.join(' AND ')}`;
    // rowid DESC 次排序保证同毫秒补写的 (user, assistant) 在 list().reverse() 后恒保持 user 在前、assistant 在后
    const rows = this.db
      .prepare(`SELECT ${SELECT_COLS} FROM conversation${whereSql} ORDER BY ts DESC, rowid DESC LIMIT ?`)
      .all(...params, limit) as ConversationRow[];

    return rows
      .map((row) => toConversationItem(row))
      .filter((item): item is ConversationItem => item !== null);
  }

  hasTurnState(accountId: string, turnKeyRaw: unknown): boolean {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const turnKey = normalizePersistTurnKey(turnKeyRaw);
    if (!acct || !turnKey) return false;
    const row = this.db
      .prepare('SELECT 1 AS ok FROM conversation_turn_state WHERE account_id = ? AND turn_key = ? LIMIT 1')
      .get(acct, turnKey) as { ok: number } | undefined;
    return Boolean(row);
  }

  isTurnExcludedFeedback(accountId: string, turnKeyRaw: string | null | undefined): boolean {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const turnKey = normalizePersistTurnKey(turnKeyRaw);
    if (!acct || !turnKey) return false;
    const row = this.db
      .prepare('SELECT state FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
      .get(acct, turnKey) as { state: TurnLedgerState } | undefined;
    if (row?.state === 'excluded_feedback') return true;
    const claimed = this.db
      .prepare(
        'SELECT 1 AS ok FROM feedback_arm_ledger WHERE account_id = ? AND (claimed_key_is_real = 1 OR instr(claimed_turn_key, char(9)) = 0) AND claimed_turn_key = ? LIMIT 1',
      )
      .get(acct, turnKey) as { ok: number } | undefined;
    return Boolean(claimed);
  }

  /**
   * 确认跨库（profile.db memory_item）撤回补偿已追平到指定 stateSeq。
   * 若 memory_item 撤回中途抛错未调用本方法，相同请求重试时 needsMemoryReconcile 仍为 true，可继续完成补偿。
   */
  ackTurnMemoryReconciled(accountId: string, turnKeyRaw: unknown, stateSeq: number): void {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const turnKey = normalizePersistTurnKey(turnKeyRaw);
    if (!acct || !turnKey || !Number.isFinite(stateSeq) || stateSeq <= 0) return;
    this.db
      .prepare(
        'UPDATE conversation_turn_state SET mem_reconciled_seq = MAX(mem_reconciled_seq, ?) WHERE account_id = ? AND turn_key = ?',
      )
      .run(Math.trunc(stateSeq), acct, turnKey);
  }

  /**
   * P1-07 Round-7: 跨进程/跨重启 SQLite 持久化吐槽开关（arm）、投机请求绑定与唯一轮次认领：
   * 1) arm 代次在 SQLite `BEGIN IMMEDIATE` 事务中按 `MAX(MAX(gen)+1, Date.now()*100)` 严格单调递增落库，
   *    即使跨进程启动、进程退出或时钟冻结（mock Date.now）也绝不重号、绝不丢状态；
   * 2) 投机预热 `(account_id, spec_req_id) -> feedback_gen` 绑定同步落库，子进程预热退出后父/新进程结算照常命中；
   * 3) `feedback_recorded` 仅在 `feedbackStore.add` 真正落盘成功后置 1，若中途 `SQLITE_BUSY` 抛错返回 500，重试可幂等补写且不重不漏。
   */
  armFeedbackInDb(accountId: string, ttlMs = 60_000): number {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    if (!acct) throw new Error('accountId required for armFeedback');
    const now = Date.now();
    const floorGen = Math.max(100_000_000_000_000, Math.trunc(now) * 100);
    const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.trunc(ttlMs) : 60_000;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(gen), 0) AS max_gen FROM feedback_arm_ledger')
        .get() as { max_gen: number } | undefined;
      const nextGen = Math.max((Number(maxRow?.max_gen) || 0) + 1, floorGen);
      this.db
        .prepare(
          `INSERT INTO feedback_arm_ledger (gen, account_id, armed_at, expire_at, consumed_at, claimed_turn_key, feedback_recorded)
           VALUES (?, ?, ?, ?, NULL, NULL, 0)`,
        )
        .run(nextGen, acct, now, now + effectiveTtl);
      this.db.exec('COMMIT');
      return nextGen;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  isIssuedFeedbackArmGenInDb(accountId: string, gen: number): boolean {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    if (!acct || !Number.isSafeInteger(gen) || gen <= 0) return false;
    const row = this.db
      .prepare('SELECT 1 AS ok FROM feedback_arm_ledger WHERE gen = ? AND account_id = ? LIMIT 1')
      .get(gen, acct) as { ok: number } | undefined;
    return Boolean(row);
  }

  peekFeedbackArmGenInDb(accountId: string): number | null {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    if (!acct) return null;
    const latest = this.db
      .prepare(
        `SELECT gen, expire_at, consumed_at, claimed_turn_key
         FROM feedback_arm_ledger
         WHERE account_id = ?
         ORDER BY gen DESC
         LIMIT 1`,
      )
      .get(acct) as
      | { gen: number; expire_at: number; consumed_at: number | null; claimed_turn_key: string | null }
      | undefined;
    if (!latest) return null;
    if (latest.consumed_at !== null || latest.claimed_turn_key !== null) return null;
    if (Number(latest.expire_at) <= Date.now()) return null;
    return Number(latest.gen);
  }

  consumeFeedbackArmByGenInDb(
    accountId: string,
    expectedGen: number,
  ): { matched: boolean; newlyConsumed: boolean } {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    if (!acct || !Number.isSafeInteger(expectedGen) || expectedGen <= 0) {
      return { matched: false, newlyConsumed: false };
    }
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT consumed_at FROM feedback_arm_ledger WHERE gen = ? AND account_id = ?')
        .get(expectedGen, acct) as { consumed_at: number | null } | undefined;
      if (!row) {
        this.db.exec('COMMIT');
        return { matched: false, newlyConsumed: false };
      }
      if (row.consumed_at === null) {
        this.db
          .prepare('UPDATE feedback_arm_ledger SET consumed_at = ? WHERE gen = ? AND account_id = ? AND consumed_at IS NULL')
          .run(now, expectedGen, acct);
        this.db.exec('COMMIT');
        return { matched: true, newlyConsumed: true };
      }
      this.db.exec('COMMIT');
      return { matched: true, newlyConsumed: false };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  bindSpecFeedbackStateInDb(accountId: string, specReqId: string, gen: number, ttlMs = 5 * 60_000): void {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const reqId = typeof specReqId === 'string' ? specReqId.trim() : '';
    if (!acct || !reqId || !isValidTurnKey(reqId) || !Number.isSafeInteger(gen) || gen < 0) return;
    const now = Date.now();
    this.db.prepare('DELETE FROM feedback_spec_binding WHERE expires_at <= ?').run(now);
    // P1-07-A Round-10 + P1-04 Round-27: 首次非空投机请求一旦绑定 feedback_gen（0 或 >0），在有效期内固定保持首次决策，
    // 既不允许后续空白 gen=0 抹掉已绑定的正整数代次，也不允许同一 spec_req_id 重试抢占晚于本轮新开启的吐槽开关！
    this.db
      .prepare(
        `INSERT INTO feedback_spec_binding (account_id, spec_req_id, feedback_gen, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (account_id, spec_req_id) DO UPDATE SET
           expires_at = excluded.expires_at`,
      )
      .run(acct, reqId, gen, now + ttlMs);
    this.db
      .prepare(
        `INSERT INTO feedback_spec_settlement (account_id, spec_req_id, feedback_gen, decided_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (account_id, spec_req_id) DO UPDATE SET
           feedback_gen = CASE
             WHEN feedback_spec_settlement.feedback_gen < 0 THEN excluded.feedback_gen
             ELSE feedback_spec_settlement.feedback_gen
           END`,
      )
      .run(acct, reqId, gen, now);
  }

  lookupTurnFeedbackDecision(accountId: string, turnKeyRaw: string): number | null {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const tk = normalizePersistTurnKey(turnKeyRaw);
    if (!acct || !tk) return null;
    const row = this.db
      .prepare('SELECT feedback_gen FROM feedback_turn_decision WHERE account_id = ? AND turn_key = ?')
      .get(acct, tk) as { feedback_gen: number } | undefined;
    return row ? Number(row.feedback_gen) : null;
  }

  recordTurnZeroFeedbackDecision(accountId: string, turnKeyRaw: string): void {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const tk = normalizePersistTurnKey(turnKeyRaw);
    if (!acct || !tk) return;
    this.db
      .prepare(
        'INSERT OR IGNORE INTO feedback_turn_decision (account_id, turn_key, feedback_gen, decided_at) VALUES (?, ?, 0, ?)',
      )
      .run(acct, tk, Date.now());
  }

  private reconcileSpecTurnKeyAliasInTx(
    accountId: string,
    realTurnKey: string,
    specReqIdRaw: string | null | undefined,
  ): { conflictTurnKey: string | null } {
    const reqId = typeof specReqIdRaw === 'string' ? specReqIdRaw.trim() : '';
    if (!accountId || !realTurnKey || !reqId || !isValidTurnKey(reqId)) {
      return { conflictTurnKey: null };
    }
    if (this.hasSpecRealTurnKeyConflict(accountId, realTurnKey, reqId)) {
      return { conflictTurnKey: 'spec_instance_conflict' };
    }
    const row = this.db
      .prepare(
        'SELECT settled_turn_key, settled_key_is_synthetic FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?',
      )
      .get(accountId, reqId) as { settled_turn_key: string | null; settled_key_is_synthetic: number } | undefined;
    if (!row || !row.settled_turn_key || row.settled_turn_key === realTurnKey) {
      return { conflictTurnKey: null };
    }
    if (row.settled_key_is_synthetic !== 0) {
      const synthKey = row.settled_turn_key;
      const synthState = this.db
        .prepare('SELECT * FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
        .get(accountId, synthKey) as TurnStateRow | undefined;
      const synthUserId = synthState?.user_msg_id ?? synthState?.last_user_msg_id ?? null;
      const synthAsstId = synthState?.assistant_msg_id ?? synthState?.last_assistant_msg_id ?? null;
      if (synthUserId) {
        this.db
          .prepare(
            'INSERT OR IGNORE INTO conversation_turn_msg_history (account_id, turn_key, role, msg_id) VALUES (?, ?, ?, ?)',
          )
          .run(accountId, realTurnKey, 'user', synthUserId);
      }
      if (synthAsstId) {
        this.db
          .prepare(
            'INSERT OR IGNORE INTO conversation_turn_msg_history (account_id, turn_key, role, msg_id) VALUES (?, ?, ?, ?)',
          )
          .run(accountId, realTurnKey, 'assistant', synthAsstId);
      }
      this.db
        .prepare(
          `INSERT OR IGNORE INTO conversation_turn_msg_history (account_id, turn_key, role, msg_id)
           SELECT account_id, ?, role, msg_id FROM conversation_turn_msg_history
           WHERE account_id = ? AND turn_key = ?`,
        )
        .run(realTurnKey, accountId, synthKey);
      this.db
        .prepare('DELETE FROM conversation_turn_msg_history WHERE account_id = ? AND turn_key = ?')
        .run(accountId, synthKey);
      const realExists = this.db
        .prepare('SELECT 1 AS ok FROM conversation_turn_state WHERE account_id = ? AND turn_key = ? LIMIT 1')
        .get(accountId, realTurnKey) as { ok: number } | undefined;
      if (!realExists) {
        this.db
          .prepare('UPDATE conversation SET turn_key = ? WHERE account_id = ? AND turn_key = ?')
          .run(realTurnKey, accountId, synthKey);
        this.db
          .prepare('UPDATE conversation_turn_state SET turn_key = ? WHERE account_id = ? AND turn_key = ?')
          .run(realTurnKey, accountId, synthKey);
        this.db.prepare('DELETE FROM feedback_turn_decision WHERE account_id = ? AND turn_key = ?').run(accountId, synthKey);
      } else {
        if (synthState?.user_msg_id) this.db.prepare('DELETE FROM conversation WHERE id = ?').run(synthState.user_msg_id);
        if (synthState?.assistant_msg_id) this.db.prepare('DELETE FROM conversation WHERE id = ?').run(synthState.assistant_msg_id);
        this.db.prepare('DELETE FROM conversation WHERE account_id = ? AND turn_key = ?').run(accountId, synthKey);
        this.db.prepare('DELETE FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?').run(accountId, synthKey);
        this.db.prepare('DELETE FROM feedback_turn_decision WHERE account_id = ? AND turn_key = ?').run(accountId, synthKey);
        this.db
          .prepare(
            `UPDATE conversation_turn_state
             SET last_user_msg_id = COALESCE(last_user_msg_id, user_msg_id, ?),
                 last_assistant_msg_id = COALESCE(last_assistant_msg_id, assistant_msg_id, ?),
                 state_seq = state_seq + 1
             WHERE account_id = ? AND turn_key = ?`,
          )
          .run(synthUserId, synthAsstId, accountId, realTurnKey);
      }
      this.db
        .prepare(
          'UPDATE feedback_spec_settlement SET settled_turn_key = ?, settled_key_is_synthetic = 0 WHERE account_id = ? AND spec_req_id = ?',
        )
        .run(realTurnKey, accountId, reqId);
      this.db
        .prepare(
          'UPDATE feedback_spec_binding SET settled_turn_key = ? WHERE account_id = ? AND spec_req_id = ? AND (settled_turn_key IS NULL OR settled_turn_key = ?)',
        )
        .run(realTurnKey, accountId, reqId, synthKey);
      return { conflictTurnKey: null };
    }
    return { conflictTurnKey: row.settled_turn_key };
  }

  private recordNonFeedbackSettlementInTx(
    accountId: string,
    turnKey: string,
    specReqIdRaw: string | null | undefined,
    recordZeroDecision: boolean,
    now: number,
    isSyntheticTurnKey = false,
    ttlMs = 5 * 60_000,
  ): void {
    if (!accountId || !turnKey) return;
    if (recordZeroDecision) {
      this.db
        .prepare(
          'INSERT OR IGNORE INTO feedback_turn_decision (account_id, turn_key, feedback_gen, decided_at) VALUES (?, ?, 0, ?)',
        )
        .run(accountId, turnKey, now);
    }
    const reqId = typeof specReqIdRaw === 'string' ? specReqIdRaw.trim() : '';
    if (reqId && isValidTurnKey(reqId)) {
      const insertGen = recordZeroDecision ? 0 : -1;
      this.db
        .prepare(
          `INSERT INTO feedback_spec_settlement (
             account_id, spec_req_id, feedback_gen, settled_turn_key, settled_key_is_synthetic, decided_at
           )
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (account_id, spec_req_id) DO UPDATE SET
             feedback_gen = CASE
               WHEN excluded.feedback_gen = 0 AND feedback_spec_settlement.feedback_gen <= 0 THEN 0
               ELSE feedback_spec_settlement.feedback_gen
             END,
             settled_turn_key = CASE
               WHEN feedback_spec_settlement.settled_turn_key IS NULL THEN excluded.settled_turn_key
               WHEN feedback_spec_settlement.settled_key_is_synthetic != 0 AND excluded.settled_key_is_synthetic = 0 AND excluded.settled_turn_key != feedback_spec_settlement.settled_turn_key THEN excluded.settled_turn_key
               ELSE feedback_spec_settlement.settled_turn_key
             END,
             settled_key_is_synthetic = CASE
               WHEN feedback_spec_settlement.settled_turn_key IS NULL THEN excluded.settled_key_is_synthetic
               WHEN feedback_spec_settlement.settled_key_is_synthetic != 0 AND excluded.settled_key_is_synthetic = 0 AND excluded.settled_turn_key != feedback_spec_settlement.settled_turn_key THEN 0
               ELSE feedback_spec_settlement.settled_key_is_synthetic
             END`,
        )
        .run(accountId, reqId, insertGen, turnKey, isSyntheticTurnKey ? 1 : 0, now);
      if (recordZeroDecision) {
        this.db
          .prepare(
            `INSERT INTO feedback_spec_binding (account_id, spec_req_id, feedback_gen, settled_turn_key, expires_at)
             VALUES (?, ?, 0, ?, ?)
             ON CONFLICT (account_id, spec_req_id) DO UPDATE SET
               settled_turn_key = CASE
                 WHEN feedback_spec_binding.settled_turn_key IS NULL THEN excluded.settled_turn_key
                 ELSE feedback_spec_binding.settled_turn_key
               END,
               expires_at = MAX(feedback_spec_binding.expires_at, excluded.expires_at)`,
          )
          .run(accountId, reqId, isSyntheticTurnKey ? null : turnKey, now + ttlMs);
      } else if (!isSyntheticTurnKey) {
        this.db
          .prepare(
            `UPDATE feedback_spec_binding
             SET settled_turn_key = COALESCE(settled_turn_key, ?)
             WHERE account_id = ? AND spec_req_id = ?`,
          )
          .run(turnKey, accountId, reqId);
      }
    }
  }

  lookupSpecSettledTurnKey(accountId: string, specReqIdRaw?: string | null): string | null {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const reqId = typeof specReqIdRaw === 'string' ? specReqIdRaw.trim() : '';
    if (!acct || !reqId || !isValidTurnKey(reqId)) return null;
    const durable = this.db
      .prepare(
        'SELECT settled_turn_key, settled_key_is_synthetic FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?',
      )
      .get(acct, reqId) as { settled_turn_key: string | null; settled_key_is_synthetic: number } | undefined;
    if (durable && durable.settled_turn_key) {
      if (durable.settled_key_is_synthetic !== 0) return null;
      return durable.settled_turn_key.trim() || null;
    }
    const row = this.db
      .prepare('SELECT settled_turn_key, expires_at FROM feedback_spec_binding WHERE account_id = ? AND spec_req_id = ?')
      .get(acct, reqId) as { settled_turn_key: string | null; expires_at: number } | undefined;
    if (!row) return null;
    if (Number(row.expires_at) <= Date.now()) {
      this.db.prepare('DELETE FROM feedback_spec_binding WHERE account_id = ? AND spec_req_id = ?').run(acct, reqId);
      return null;
    }
    return typeof row.settled_turn_key === 'string' && row.settled_turn_key.trim() ? row.settled_turn_key.trim() : null;
  }

  listTurnHistoricalMsgIds(accountId: string, turnKeyRaw: unknown): { userIds: string[]; assistantIds: string[] } {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const tk = normalizePersistTurnKey(turnKeyRaw);
    if (!acct || !tk) return { userIds: [], assistantIds: [] };
    const rows = this.db
      .prepare('SELECT role, msg_id FROM conversation_turn_msg_history WHERE account_id = ? AND turn_key = ?')
      .all(acct, tk) as Array<{ role: string; msg_id: string }>;
    const st = this.db
      .prepare(
        'SELECT user_msg_id, assistant_msg_id, last_user_msg_id, last_assistant_msg_id FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?',
      )
      .get(acct, tk) as
      | {
          user_msg_id: string | null;
          assistant_msg_id: string | null;
          last_user_msg_id: string | null;
          last_assistant_msg_id: string | null;
        }
      | undefined;
    const userSet = new Set<string>();
    const asstSet = new Set<string>();
    for (const r of rows) {
      if (r.role === 'user' && r.msg_id) userSet.add(r.msg_id);
      else if (r.role === 'assistant' && r.msg_id) asstSet.add(r.msg_id);
    }
    if (st?.user_msg_id) userSet.add(st.user_msg_id);
    if (st?.last_user_msg_id) userSet.add(st.last_user_msg_id);
    if (st?.assistant_msg_id) asstSet.add(st.assistant_msg_id);
    if (st?.last_assistant_msg_id) asstSet.add(st.last_assistant_msg_id);
    return { userIds: [...userSet], assistantIds: [...asstSet] };
  }

  getTurnLiveMsgIds(accountId: string, turnKeyRaw: unknown): { liveUserId: string | null; liveAssistantId: string | null } {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const tk = normalizePersistTurnKey(turnKeyRaw);
    if (!acct || !tk) return { liveUserId: null, liveAssistantId: null };
    const st = this.db
      .prepare('SELECT user_msg_id, assistant_msg_id FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
      .get(acct, tk) as { user_msg_id: string | null; assistant_msg_id: string | null } | undefined;
    const isLive = (id: string | null | undefined): string | null => {
      if (!id) return null;
      const row = this.db.prepare('SELECT 1 AS ok FROM conversation WHERE id = ? LIMIT 1').get(id) as
        | { ok: number }
        | undefined;
      return row ? id : null;
    };
    return {
      liveUserId: isLive(st?.user_msg_id),
      liveAssistantId: isLive(st?.assistant_msg_id),
    };
  }

  getTurnSummary(accountId: string, turnKeyRaw: unknown): { exists: boolean; spokenChars: number; state?: TurnLedgerState } {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const tk = normalizePersistTurnKey(turnKeyRaw);
    if (!acct || !tk) return { exists: false, spokenChars: 0 };
    const row = this.db
      .prepare('SELECT state, spoken_text FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
      .get(acct, tk) as { state: TurnLedgerState; spoken_text: string } | undefined;
    if (!row) return { exists: false, spokenChars: 0 };
    return { exists: true, spokenChars: [...row.spoken_text].length, state: row.state };
  }

  private lookupStrictPinnedLineagesInTx(
    accountId: string,
    turnKey: string,
    specReqIdRaw: string | null | undefined,
  ): { rawPinned: string | null; forwardedPinned: string | null } {
    const keys: string[] = [];
    if (turnKey) keys.push(`tk\t${turnKey}`);
    const reqId = typeof specReqIdRaw === 'string' ? specReqIdRaw.trim() : '';
    if (reqId && isValidTurnKey(reqId)) keys.push(reqId);
    for (const k of keys) {
      const row = this.db
        .prepare(
          'SELECT raw_generated_text, forwarded_assistant_text, raw_gen_instance_id FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?',
        )
        .get(accountId, k) as
        | {
            raw_generated_text: string | null;
            forwarded_assistant_text: string | null;
            raw_gen_instance_id: string | null;
          }
        | undefined;
      if (row?.raw_gen_instance_id) {
        const rawPinned = row.raw_generated_text?.trim() || null;
        const forwardedPinned = row.forwarded_assistant_text?.trim() || null;
        if (rawPinned || forwardedPinned) return { rawPinned, forwardedPinned };
      }
    }
    if (turnKey) {
      const rowByTurn = this.db
        .prepare(
          `SELECT raw_generated_text, forwarded_assistant_text, raw_gen_instance_id FROM feedback_spec_settlement
           WHERE account_id = ? AND settled_turn_key = ? AND raw_gen_instance_id IS NOT NULL
           ORDER BY decided_at DESC LIMIT 1`,
        )
        .get(accountId, turnKey) as
        | {
            raw_generated_text: string | null;
            forwarded_assistant_text: string | null;
            raw_gen_instance_id: string | null;
          }
        | undefined;
      if (rowByTurn?.raw_gen_instance_id) {
        const rawPinned = rowByTurn.raw_generated_text?.trim() || null;
        const forwardedPinned = rowByTurn.forwarded_assistant_text?.trim() || null;
        if (rawPinned || forwardedPinned) return { rawPinned, forwardedPinned };
      }
    }
    return { rawPinned: null, forwardedPinned: null };
  }

  hasSpecRealTurnKeyConflict(accountId: string, turnKeyRaw: string | null | undefined, specReqIdRaw?: string | null): boolean {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const tk = normalizePersistTurnKey(turnKeyRaw);
    const reqId = typeof specReqIdRaw === 'string' ? specReqIdRaw.trim() : '';
    if (!acct || !tk || !reqId || !isValidTurnKey(reqId)) return false;
    const settled = this.db
      .prepare(
        `SELECT settled_turn_key, settled_key_is_synthetic, raw_gen_instance_id, raw_generated_text, forwarded_assistant_text
         FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?`,
      )
      .get(acct, reqId) as
      | {
          settled_turn_key: string | null;
          settled_key_is_synthetic: number;
          raw_gen_instance_id: string | null;
          raw_generated_text: string | null;
          forwarded_assistant_text: string | null;
        }
      | undefined;
    if (settled && settled.settled_key_is_synthetic === 0 && settled.settled_turn_key && settled.settled_turn_key !== tk) {
      return true;
    }
    const fbRows = this.db
      .prepare(
        'SELECT claimed_turn_key, claimed_key_is_real FROM feedback_arm_ledger WHERE account_id = ? AND spec_req_id = ?',
      )
      .all(acct, reqId) as Array<{ claimed_turn_key: string | null; claimed_key_is_real: number }>;
    for (const r of fbRows) {
      if (r.claimed_turn_key && isEffectiveRealFeedbackClaim(r.claimed_turn_key, r.claimed_key_is_real) && r.claimed_turn_key !== tk) {
        return true;
      }
    }
    // 反向绑定核查：tk 已绑定到其他非本 reqId 的投机请求或反馈认领时，严禁把未结算/异源 reqId 串绑到 tk！
    const tkOtherSpec = this.db
      .prepare(
        `SELECT 1 AS ok FROM feedback_spec_settlement
         WHERE account_id = ? AND settled_key_is_synthetic = 0 AND settled_turn_key = ?
           AND spec_req_id != ? AND spec_req_id != ? LIMIT 1`,
      )
      .get(acct, tk, reqId, `tk\t${tk}`) as { ok: number } | undefined;
    if (tkOtherSpec) return true;
    const tkOtherFb = this.db
      .prepare(
        `SELECT 1 AS ok FROM feedback_arm_ledger
         WHERE account_id = ? AND (claimed_key_is_real = 1 OR instr(claimed_turn_key, char(9)) = 0)
           AND claimed_turn_key = ? AND spec_req_id IS NOT NULL AND spec_req_id != '' AND spec_req_id != ? LIMIT 1`,
      )
      .get(acct, tk, reqId) as { ok: number } | undefined;
    if (tkOtherFb) return true;

    const alreadyBoundSameTurn = Boolean(settled && settled.settled_key_is_synthetic === 0 && settled.settled_turn_key === tk);
    if (!alreadyBoundSameTurn) {
      const tkSettle = this.db
        .prepare(
          'SELECT raw_gen_instance_id FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?',
        )
        .get(acct, `tk\t${tk}`) as { raw_gen_instance_id: string | null } | undefined;
      if (tkSettle?.raw_gen_instance_id && settled?.raw_gen_instance_id !== tkSettle.raw_gen_instance_id) {
        return true;
      }
      if (settled) {
        const existingTurn = this.db
          .prepare('SELECT spoken_text, generated_text FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
          .get(acct, tk) as { spoken_text: string; generated_text: string | null } | undefined;
        const existingFull = (existingTurn?.generated_text || existingTurn?.spoken_text || '').trim();
        if (existingFull) {
          const specFwd = settled.forwarded_assistant_text?.trim() || '';
          const specRaw = settled.raw_generated_text?.trim() || '';
          if (
            (specFwd || specRaw) &&
            !(specFwd && isSameReplyClientGeneratedLineage(specFwd, existingFull)) &&
            !(specRaw && isSameReplyClientGeneratedLineage(specRaw, existingFull))
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private resolveServerPinnedGenInTx(
    accountId: string,
    turnKey: string,
    specReqIdRaw: string | null | undefined,
    candidateGen: string | null,
  ): string | null {
    const pickEffectivePinned = (rawText: string | null, fwdText: string | null): string => {
      const r = rawText?.trim() || '';
      const f = fwdText?.trim() || '';
      if (f && (!r || !isSameReplyClientGeneratedLineage(f, r))) {
        return f;
      }
      return r || f;
    };
    const keys: string[] = [];
    if (turnKey) keys.push(`tk\t${turnKey}`);
    const reqId = typeof specReqIdRaw === 'string' ? specReqIdRaw.trim() : '';
    if (reqId && isValidTurnKey(reqId)) keys.push(reqId);
    for (const k of keys) {
      const row = this.db
        .prepare(
          'SELECT raw_generated_text, forwarded_assistant_text, raw_gen_instance_id FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?',
        )
        .get(accountId, k) as
        | {
            raw_generated_text: string | null;
            forwarded_assistant_text: string | null;
            raw_gen_instance_id: string | null;
          }
        | undefined;
      const pinned = row?.raw_gen_instance_id
        ? pickEffectivePinned(row.raw_generated_text, row.forwarded_assistant_text)
        : '';
      if (pinned) {
        if (candidateGen && candidateGen.startsWith(pinned) && [...candidateGen].length > [...pinned].length) {
          return candidateGen;
        }
        return pinned;
      }
    }
    if (turnKey) {
      const rowByTurn = this.db
        .prepare(
          `SELECT raw_generated_text, forwarded_assistant_text, raw_gen_instance_id FROM feedback_spec_settlement
           WHERE account_id = ? AND settled_turn_key = ? AND raw_gen_instance_id IS NOT NULL
           ORDER BY decided_at DESC LIMIT 1`,
        )
        .get(accountId, turnKey) as
        | {
            raw_generated_text: string | null;
            forwarded_assistant_text: string | null;
            raw_gen_instance_id: string | null;
          }
        | undefined;
      const pinned = rowByTurn?.raw_gen_instance_id
        ? pickEffectivePinned(rowByTurn.raw_generated_text, rowByTurn.forwarded_assistant_text)
        : '';
      if (pinned) {
        if (candidateGen && candidateGen.startsWith(pinned) && [...candidateGen].length > [...pinned].length) {
          return candidateGen;
        }
        return pinned;
      }
    }
    return candidateGen;
  }

  private backfillSettledTurnRawGenInTx(accountId: string, turnKey: string, candidateRawGen: string, now: number): void {
    if (!accountId || !turnKey || !candidateRawGen) return;
    const existing = this.db
      .prepare('SELECT * FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
      .get(accountId, turnKey) as TurnStateRow | undefined;
    if (!existing || existing.state === 'excluded_feedback') return;
    const mustExceedSpoken =
      existing.state === 'deleted_unheard' || existing.state === 'retracted' ? '' : existing.spoken_text;
    const isCompleted = existing.state === 'completed';
    const upgraded = pickBetterGeneratedText(
      existing.generated_text,
      candidateRawGen,
      mustExceedSpoken,
      existing.spoken_text,
      isCompleted,
    );
    if (!upgraded || upgraded === existing.generated_text) return;
    if (existing.assistant_msg_id) {
      this.db
        .prepare('UPDATE conversation SET generated_text = ? WHERE id = ?')
        .run(upgraded, existing.assistant_msg_id);
    }
    this.db
      .prepare('UPDATE conversation_turn_state SET generated_text = ?, updated_at = ? WHERE account_id = ? AND turn_key = ?')
      .run(upgraded, now, accountId, turnKey);
  }

  saveSpecRawGeneratedText(
    accountId: string,
    specReqIdRaw: string | null | undefined,
    turnKeyRaw: string | null | undefined,
    rawGenerated: string,
    genInstanceIdRaw?: string | null,
    forwardedOrTtl?: string | number | null,
    ttlMsArg = 5 * 60_000,
  ): void {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const rawText = typeof rawGenerated === 'string' ? rawGenerated.trim() : '';
    const fwdText =
      typeof forwardedOrTtl === 'string' && forwardedOrTtl.trim() ? forwardedOrTtl.trim() : null;
    const ttlMs = typeof forwardedOrTtl === 'number' ? forwardedOrTtl : ttlMsArg;
    if (!acct || (!rawText && !fwdText)) return;
    const effectiveRawText = rawText || fwdText!;
    const keys: string[] = [];
    const reqId = typeof specReqIdRaw === 'string' ? specReqIdRaw.trim() : '';
    if (reqId && isValidTurnKey(reqId)) keys.push(reqId);
    const tk = normalizePersistTurnKey(turnKeyRaw);
    if (reqId && tk && this.hasSpecRealTurnKeyConflict(acct, tk, reqId)) return;
    if (tk) keys.push(`tk\t${tk}`);
    const instId = typeof genInstanceIdRaw === 'string' && genInstanceIdRaw.trim() ? genInstanceIdRaw.trim() : null;
    if (!keys.length && !tk) return;
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM feedback_spec_binding WHERE expires_at <= ?').run(now);
      if (reqId && isValidTurnKey(reqId)) {
        const existingSpecDurable = this.db
          .prepare(
            'SELECT raw_gen_instance_id, settled_turn_key, settled_key_is_synthetic FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?',
          )
          .get(acct, reqId) as
          | { raw_gen_instance_id: string | null; settled_turn_key: string | null; settled_key_is_synthetic: number }
          | undefined;
        if (existingSpecDurable) {
          if (
            tk &&
            existingSpecDurable.settled_key_is_synthetic === 0 &&
            existingSpecDurable.settled_turn_key &&
            existingSpecDurable.settled_turn_key !== tk
          ) {
            this.db.exec('COMMIT');
            return;
          }
          if (existingSpecDurable.raw_gen_instance_id && existingSpecDurable.raw_gen_instance_id !== instId) {
            this.db.exec('COMMIT');
            return;
          }
        }
        const existingSpecBind = this.db
          .prepare('SELECT raw_gen_instance_id FROM feedback_spec_binding WHERE account_id = ? AND spec_req_id = ?')
          .get(acct, reqId) as { raw_gen_instance_id: string | null } | undefined;
        if (existingSpecBind?.raw_gen_instance_id && existingSpecBind.raw_gen_instance_id !== instId) {
          this.db.exec('COMMIT');
          return;
        }
      }
      const settledKeys = new Set<string>();
      if (tk) settledKeys.add(tk);
      for (const k of keys) {
        const durableRow = this.db
          .prepare(
            'SELECT raw_generated_text, forwarded_assistant_text, raw_gen_instance_id, settled_turn_key FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?',
          )
          .get(acct, k) as
          | {
              raw_generated_text: string | null;
              forwarded_assistant_text: string | null;
              raw_gen_instance_id: string | null;
              settled_turn_key: string | null;
            }
          | undefined;
        if (!durableRow) {
          this.db
            .prepare(
              `INSERT INTO feedback_spec_settlement (
                 account_id, spec_req_id, feedback_gen, raw_generated_text, forwarded_assistant_text, raw_gen_instance_id, decided_at
               )
               VALUES (?, ?, -1, ?, ?, ?, ?)`,
            )
            .run(acct, k, effectiveRawText, fwdText, instId, now);
        } else {
          if (durableRow.settled_turn_key) settledKeys.add(durableRow.settled_turn_key);
          const sameDurableInst =
            !durableRow.raw_gen_instance_id || (instId !== null && durableRow.raw_gen_instance_id === instId);
          if (!sameDurableInst) {
            continue;
          }
          const canUpgradeDurableRaw =
            Boolean(rawText) &&
            (!durableRow.raw_generated_text ||
              ([...rawText].length > [...durableRow.raw_generated_text].length &&
                isCompatibleGeneratedLineage('', durableRow.raw_generated_text, rawText)));
          const canUpgradeDurableFwd =
            Boolean(fwdText) &&
            (!durableRow.forwarded_assistant_text ||
              ([...fwdText!].length > [...durableRow.forwarded_assistant_text].length &&
                isCompatibleGeneratedLineage('', durableRow.forwarded_assistant_text, fwdText!)));
          if (canUpgradeDurableRaw || canUpgradeDurableFwd) {
            const nextRaw = canUpgradeDurableRaw ? rawText : durableRow.raw_generated_text;
            const nextFwd = canUpgradeDurableFwd ? fwdText : durableRow.forwarded_assistant_text;
            this.db
              .prepare(
                `UPDATE feedback_spec_settlement
                 SET raw_generated_text = ?,
                     forwarded_assistant_text = ?,
                     raw_gen_instance_id = COALESCE(raw_gen_instance_id, ?)
                 WHERE account_id = ? AND spec_req_id = ?`,
              )
              .run(nextRaw, nextFwd, instId, acct, k);
            for (const stk of settledKeys) {
              if (canUpgradeDurableRaw) this.backfillSettledTurnRawGenInTx(acct, stk, rawText, now);
              if (canUpgradeDurableFwd && fwdText) this.backfillSettledTurnRawGenInTx(acct, stk, fwdText, now);
            }
          }
        }
        const row = this.db
          .prepare(
            'SELECT raw_generated_text, forwarded_assistant_text, raw_gen_instance_id, settled_turn_key FROM feedback_spec_binding WHERE account_id = ? AND spec_req_id = ?',
          )
          .get(acct, k) as
          | {
              raw_generated_text: string | null;
              forwarded_assistant_text: string | null;
              raw_gen_instance_id: string | null;
              settled_turn_key: string | null;
            }
          | undefined;
        if (!row) {
          this.db
            .prepare(
              `INSERT INTO feedback_spec_binding (
                 account_id, spec_req_id, feedback_gen, raw_generated_text, forwarded_assistant_text, raw_gen_instance_id, expires_at
               )
               VALUES (?, ?, 0, ?, ?, ?, ?)`,
            )
            .run(acct, k, effectiveRawText, fwdText, instId, now + ttlMs);
          continue;
        }
        if (row.settled_turn_key) settledKeys.add(row.settled_turn_key);
        // P1-03 Round-29: 同一投机 ID 首次生成实例（raw_gen_instance_id）一旦锁定，后续重放产生的新实例严禁覆盖首次原文缓存！
        const sameInstance = !row.raw_gen_instance_id || (instId !== null && row.raw_gen_instance_id === instId);
        if (!sameInstance) {
          continue;
        }
        const canUpgradeRaw =
          Boolean(rawText) &&
          (!row.raw_generated_text ||
            ([...rawText].length > [...row.raw_generated_text].length &&
              isCompatibleGeneratedLineage('', row.raw_generated_text, rawText)));
        const canUpgradeFwd =
          Boolean(fwdText) &&
          (!row.forwarded_assistant_text ||
            ([...fwdText!].length > [...row.forwarded_assistant_text].length &&
              isCompatibleGeneratedLineage('', row.forwarded_assistant_text, fwdText!)));
        if (canUpgradeRaw || canUpgradeFwd) {
          const nextRaw = canUpgradeRaw ? rawText : row.raw_generated_text;
          const nextFwd = canUpgradeFwd ? fwdText : row.forwarded_assistant_text;
          this.db
            .prepare(
              `UPDATE feedback_spec_binding
               SET raw_generated_text = ?,
                   forwarded_assistant_text = ?,
                   raw_gen_instance_id = COALESCE(raw_gen_instance_id, ?),
                   expires_at = MAX(expires_at, ?)
               WHERE account_id = ? AND spec_req_id = ?`,
            )
            .run(nextRaw, nextFwd, instId, now + ttlMs, acct, k);
          for (const stk of settledKeys) {
            if (canUpgradeRaw) this.backfillSettledTurnRawGenInTx(acct, stk, rawText, now);
            if (canUpgradeFwd && fwdText) this.backfillSettledTurnRawGenInTx(acct, stk, fwdText, now);
          }
        }
      }
      if (!keys.length && tk) {
        if (rawText) this.backfillSettledTurnRawGenInTx(acct, tk, rawText, now);
        if (fwdText) this.backfillSettledTurnRawGenInTx(acct, tk, fwdText, now);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  lookupSpecRawGeneratedText(
    accountId: string,
    specReqIdRaw?: string | null,
    turnKeyRaw?: string | null,
    preferredSpokenRaw?: string | null,
  ): string | null {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    if (!acct) return null;
    const pref = typeof preferredSpokenRaw === 'string' ? preferredSpokenRaw.trim() : '';
    const pickBest = (rawCol: string | null, fwdCol: string | null): string | null => {
      const r = typeof rawCol === 'string' ? rawCol.trim() : '';
      const f = typeof fwdCol === 'string' ? fwdCol.trim() : '';
      if (r && f) {
        if (pref && !isCompatibleGeneratedLineage(pref, null, r, false) && isCompatibleGeneratedLineage(pref, null, f, false)) {
          return f;
        }
        if (!isSameReplyClientGeneratedLineage(f, r)) {
          return f;
        }
        return r;
      }
      return r || f || null;
    };
    const keys: string[] = [];
    const reqId = typeof specReqIdRaw === 'string' ? specReqIdRaw.trim() : '';
    if (reqId && isValidTurnKey(reqId)) keys.push(reqId);
    const tk = normalizePersistTurnKey(turnKeyRaw);
    if (tk) keys.push(`tk\t${tk}`);
    const now = Date.now();
    for (const k of keys) {
      const durable = this.db
        .prepare(
          'SELECT raw_generated_text, forwarded_assistant_text FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?',
        )
        .get(acct, k) as { raw_generated_text: string | null; forwarded_assistant_text: string | null } | undefined;
      if (durable) {
        const picked = pickBest(durable.raw_generated_text, durable.forwarded_assistant_text);
        if (picked) return picked;
      }
      const row = this.db
        .prepare(
          'SELECT raw_generated_text, forwarded_assistant_text, expires_at FROM feedback_spec_binding WHERE account_id = ? AND spec_req_id = ?',
        )
        .get(acct, k) as
        | { raw_generated_text: string | null; forwarded_assistant_text: string | null; expires_at: number }
        | undefined;
      if (!row) continue;
      if (Number(row.expires_at) <= now) {
        this.db.prepare('DELETE FROM feedback_spec_binding WHERE account_id = ? AND spec_req_id = ?').run(acct, k);
        continue;
      }
      const picked = pickBest(row.raw_generated_text, row.forwarded_assistant_text);
      if (picked) return picked;
    }
    return null;
  }

  lookupSpecFeedbackStateInDb(accountId: string, specReqId: string): number | null {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const reqId = typeof specReqId === 'string' ? specReqId.trim() : '';
    if (!acct || !reqId) return null;
    const durable = this.db
      .prepare('SELECT feedback_gen FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?')
      .get(acct, reqId) as { feedback_gen: number } | undefined;
    if (durable && Number(durable.feedback_gen) >= 0) {
      return Number(durable.feedback_gen);
    }
    const row = this.db
      .prepare('SELECT feedback_gen, expires_at FROM feedback_spec_binding WHERE account_id = ? AND spec_req_id = ?')
      .get(acct, reqId) as { feedback_gen: number; expires_at: number } | undefined;
    if (!row) return null;
    if (Number(row.expires_at) <= Date.now()) {
      this.db.prepare('DELETE FROM feedback_spec_binding WHERE account_id = ? AND spec_req_id = ?').run(acct, reqId);
      return null;
    }
    return Number(row.feedback_gen);
  }

  clearSpecFeedbackStateInDb(accountId: string, specReqId: string, gen: number): void {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const reqId = typeof specReqId === 'string' ? specReqId.trim() : '';
    if (!acct || !reqId || !Number.isSafeInteger(gen) || gen < 0) return;
    this.db
      .prepare('DELETE FROM feedback_spec_binding WHERE account_id = ? AND spec_req_id = ? AND feedback_gen = ?')
      .run(acct, reqId, gen);
  }

  findClaimedFeedbackGenForTurn(
    accountId: string,
    turnKeyRaw: string,
    specReqIdRaw?: string | null,
    hasRealTurnKey = typeof turnKeyRaw === 'string' && turnKeyRaw.trim() !== '' && !turnKeyRaw.includes('\t'),
  ): { gen: number; feedbackRecorded: boolean; claimedTurnKey: string; isRealTurnKey: boolean } | null {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const claimKey = turnKeyRaw ? normalizeFeedbackClaimKey(turnKeyRaw, hasRealTurnKey) : '';
    const specReqId = typeof specReqIdRaw === 'string' && isValidTurnKey(specReqIdRaw) ? specReqIdRaw.trim() : '';
    if (!acct || (!claimKey && !specReqId)) return null;
    if (claimKey) {
      const row = this.db
        .prepare(
          `SELECT gen, claimed_turn_key, claimed_key_is_real, feedback_recorded FROM feedback_arm_ledger
           WHERE account_id = ? AND claimed_turn_key = ?
           ORDER BY gen DESC LIMIT 1`,
        )
        .get(acct, claimKey) as
        | { gen: number; claimed_turn_key: string; claimed_key_is_real: number; feedback_recorded: number }
        | undefined;
      if (row && isEffectiveRealFeedbackClaim(row.claimed_turn_key, row.claimed_key_is_real) === hasRealTurnKey) {
        return {
          gen: Number(row.gen),
          feedbackRecorded: row.feedback_recorded !== 0,
          claimedTurnKey: row.claimed_turn_key,
          isRealTurnKey: hasRealTurnKey,
        };
      }
    }
    if (specReqId) {
      const specClaimKey = encodeSyntheticSpecClaimKey(specReqId);
      const rowBySpec = this.db
        .prepare(
          `SELECT gen, claimed_turn_key, claimed_key_is_real, feedback_recorded FROM feedback_arm_ledger
           WHERE account_id = ? AND (spec_req_id = ? OR claimed_turn_key = ?)
           ORDER BY gen DESC LIMIT 1`,
        )
        .get(acct, specReqId, specClaimKey) as
        | { gen: number; claimed_turn_key: string | null; claimed_key_is_real: number; feedback_recorded: number }
        | undefined;
      if (rowBySpec && rowBySpec.claimed_turn_key) {
        const rowIsReal = isEffectiveRealFeedbackClaim(rowBySpec.claimed_turn_key, rowBySpec.claimed_key_is_real);
        if (hasRealTurnKey && rowIsReal && rowBySpec.claimed_turn_key !== claimKey) {
          return null;
        }
        return {
          gen: Number(rowBySpec.gen),
          feedbackRecorded: rowBySpec.feedback_recorded !== 0,
          claimedTurnKey: rowBySpec.claimed_turn_key,
          isRealTurnKey: rowIsReal,
        };
      }
    }
    return null;
  }

  /**
   * P1-07 Round-9: 非投机 /chat/completions 入口单事务原子「恢复本轮已有认领 或 探测并认领当前活跃开关」：
   * 彻底消除请求 A 与同 turn_key 请求 B 并发交错时，A 先读到无墓碑/无认领、B 认领后写墓碑失败、A 再 peek 看到开关已被占而误降级为普通对话的竞态！
   */
  resolveOrClaimLiveFeedbackForTurn(
    accountId: string,
    claimKeyRaw: string,
    turnKeyRaw: string,
  ): {
    status: 'claimed_new' | 'same_turn' | 'already_excluded' | 'none';
    gen: number | null;
    feedbackRecorded: boolean;
  } {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const turnKey = normalizePersistTurnKey(turnKeyRaw);
    const claimKey = turnKey || normalizeFeedbackClaimKey(claimKeyRaw, false);
    if (!acct || !claimKey) {
      return { status: 'none', gen: null, feedbackRecorded: false };
    }
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const checkItems: Array<{ key: string; isReal: number }> =
        turnKey && turnKey !== claimKey
          ? [
              { key: turnKey, isReal: 1 },
              { key: claimKey, isReal: 0 },
            ]
          : [{ key: claimKey, isReal: turnKey ? 1 : 0 }];
      for (const ck of checkItems) {
        const existingClaim = this.db
          .prepare(
            `SELECT gen, claimed_turn_key, claimed_key_is_real, feedback_recorded FROM feedback_arm_ledger
             WHERE account_id = ? AND claimed_turn_key = ?
             ORDER BY gen DESC LIMIT 1`,
          )
          .get(acct, ck.key) as
          | { gen: number; claimed_turn_key: string; claimed_key_is_real: number; feedback_recorded: number }
          | undefined;
        if (
          existingClaim &&
          isEffectiveRealFeedbackClaim(existingClaim.claimed_turn_key, existingClaim.claimed_key_is_real) ===
            Boolean(ck.isReal)
        ) {
          if (ck.isReal && existingClaim.claimed_key_is_real === 0) {
            this.db
              .prepare('UPDATE feedback_arm_ledger SET claimed_key_is_real = 1 WHERE gen = ? AND account_id = ?')
              .run(existingClaim.gen, acct);
          }
          this.db.exec('COMMIT');
          return {
            status: 'same_turn',
            gen: Number(existingClaim.gen),
            feedbackRecorded: existingClaim.feedback_recorded !== 0,
          };
        }
      }

      if (turnKey) {
        const st = this.db
          .prepare('SELECT state FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
          .get(acct, turnKey) as { state: TurnLedgerState } | undefined;
        if (st?.state === 'excluded_feedback') {
          this.db.exec('COMMIT');
          return { status: 'already_excluded', gen: null, feedbackRecorded: true };
        }
        if (st) {
          // P1-04 Round-27: 该 turn_key 已作为普通非吐槽轮落库（completed/truncated/deleted_unheard/retracted），
          // 后续任何相同 turn_key 重试严禁抢占新开启的吐槽开关或反向删除已有正常历史！
          this.db
            .prepare(
              'INSERT OR IGNORE INTO feedback_turn_decision (account_id, turn_key, feedback_gen, decided_at) VALUES (?, ?, 0, ?)',
            )
            .run(acct, turnKey, now);
          this.db.exec('COMMIT');
          return { status: 'none', gen: null, feedbackRecorded: false };
        }
        const priorDec = this.db
          .prepare('SELECT feedback_gen FROM feedback_turn_decision WHERE account_id = ? AND turn_key = ?')
          .get(acct, turnKey) as { feedback_gen: number } | undefined;
        if (priorDec && Number(priorDec.feedback_gen) === 0) {
          this.db.exec('COMMIT');
          return { status: 'none', gen: null, feedbackRecorded: false };
        }
      }

      const latest = this.db
        .prepare(
          `SELECT gen, expire_at, consumed_at, claimed_turn_key
           FROM feedback_arm_ledger
           WHERE account_id = ?
           ORDER BY gen DESC LIMIT 1`,
        )
        .get(acct) as
        | { gen: number; expire_at: number; consumed_at: number | null; claimed_turn_key: string | null }
        | undefined;
      if (
        latest &&
        latest.consumed_at === null &&
        latest.claimed_turn_key === null &&
        Number(latest.expire_at) > now
      ) {
        const gen = Number(latest.gen);
        const isReal = turnKey ? 1 : 0;
        this.db
          .prepare(
            'UPDATE feedback_arm_ledger SET claimed_turn_key = ?, claimed_key_is_real = ? WHERE gen = ? AND account_id = ?',
          )
          .run(claimKey, isReal, gen, acct);
        if (turnKey) {
          this.db
            .prepare(
              'INSERT OR REPLACE INTO feedback_turn_decision (account_id, turn_key, feedback_gen, decided_at) VALUES (?, ?, ?, ?)',
            )
            .run(acct, turnKey, gen, now);
        }
        this.db.exec('COMMIT');
        return { status: 'claimed_new', gen, feedbackRecorded: false };
      }

      if (turnKey) {
        this.db
          .prepare(
            'INSERT OR IGNORE INTO feedback_turn_decision (account_id, turn_key, feedback_gen, decided_at) VALUES (?, ?, 0, ?)',
          )
          .run(acct, turnKey, now);
      }
      this.db.exec('COMMIT');
      return { status: 'none', gen: null, feedbackRecorded: false };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  claimFeedbackGenForTurn(
    accountId: string,
    feedbackGen: number,
    turnKeyRaw: string,
    specReqIdRaw?: string | null,
    hasRealTurnKey = typeof turnKeyRaw === 'string' && turnKeyRaw.trim() !== '' && !turnKeyRaw.includes('\t'),
  ): {
    status: 'claimed_new' | 'same_turn' | 'other_turn' | 'invalid_gen';
    feedbackRecorded: boolean;
    gen?: number;
    effectiveClaimKey?: string;
    effectiveRealTurnKey?: string;
  } {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const claimKey = normalizeFeedbackClaimKey(turnKeyRaw, hasRealTurnKey);
    const specReqId = typeof specReqIdRaw === 'string' && isValidTurnKey(specReqIdRaw) ? specReqIdRaw.trim() : '';
    const specFallbackKey = specReqId ? encodeSyntheticSpecClaimKey(specReqId) : '';
    if (!acct || !claimKey) {
      return { status: 'invalid_gen', feedbackRecorded: false };
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      type LedgerClaimRow = {
        gen: number;
        claimed_turn_key: string | null;
        claimed_key_is_real: number;
        spec_req_id: string | null;
        feedback_recorded: number;
      };
      const reconcileMatchedRow = (
        row: LedgerClaimRow,
        rowGen: number,
      ): {
        matched: boolean;
        effectiveClaimKey: string;
        effectiveRealTurnKey: string;
      } => {
        const existingKey = row.claimed_turn_key ?? '';
        const existingIsReal = isEffectiveRealFeedbackClaim(existingKey, row.claimed_key_is_real);
        const specMatches =
          specReqId !== '' &&
          (row.spec_req_id === specReqId || (!existingIsReal && existingKey === specFallbackKey));

        // Case A: 完全相同认领键且同命名空间（真实键与含 \t 的合成键物理正交，严禁碰撞！）
        if (existingKey === claimKey && existingIsReal === hasRealTurnKey) {
          if ((existingIsReal && row.claimed_key_is_real === 0) || (specReqId && !row.spec_req_id)) {
            this.db
              .prepare(
                `UPDATE feedback_arm_ledger
                 SET claimed_key_is_real = ?,
                     spec_req_id = COALESCE(spec_req_id, NULLIF(?, ''))
                 WHERE gen = ? AND account_id = ?`,
              )
              .run(existingIsReal ? 1 : 0, specReqId, rowGen, acct);
          }
          return {
            matched: true,
            effectiveClaimKey: existingKey,
            effectiveRealTurnKey: existingIsReal ? existingKey : '',
          };
        }

        // Case B: 单向升级（临时合成键 -> 真实 turn_key=K，SQL 层同步锁死 instr(..., char(9)) > 0 严禁覆盖任何无 \t 真实键；且已作为普通零代次落库的 K 严禁被合成键反向升级吞并）
        if (!existingIsReal && hasRealTurnKey && specMatches) {
          const fixedZero = this.db
            .prepare('SELECT feedback_gen FROM feedback_turn_decision WHERE account_id = ? AND turn_key = ?')
            .get(acct, claimKey) as { feedback_gen: number } | undefined;
          if (fixedZero && Number(fixedZero.feedback_gen) === 0) {
            return { matched: false, effectiveClaimKey: '', effectiveRealTurnKey: '' };
          }
          const existingTurnState = this.db
            .prepare('SELECT state FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
            .get(acct, claimKey) as { state: TurnLedgerState } | undefined;
          if (existingTurnState?.state === 'retracted') {
            return { matched: false, effectiveClaimKey: '', effectiveRealTurnKey: '' };
          }
          this.db
            .prepare(
              `UPDATE feedback_arm_ledger
               SET claimed_turn_key = ?,
                   claimed_key_is_real = 1,
                   spec_req_id = COALESCE(spec_req_id, NULLIF(?, ''))
               WHERE gen = ? AND account_id = ? AND claimed_key_is_real = 0 AND instr(claimed_turn_key, char(9)) > 0`,
            )
            .run(claimKey, specReqId, rowGen, acct);
          return {
            matched: true,
            effectiveClaimKey: claimKey,
            effectiveRealTurnKey: claimKey,
          };
        }

        // Case C: 已升级为真实 K 后收到迟到的无 turn_key 投机重试（仅携带相同 spec_req_id）-> 严禁降级覆盖，保留并返回真实 K！
        if (existingIsReal && !hasRealTurnKey && specMatches && claimKey === specFallbackKey) {
          return {
            matched: true,
            effectiveClaimKey: existingKey,
            effectiveRealTurnKey: existingKey,
          };
        }

        // Case D: 其余情况（含不同真实键 K1 != K2，或真实键 "spec:S" vs 合成键 "spec\tS"）一律拒绝！
        return { matched: false, effectiveClaimKey: '', effectiveRealTurnKey: '' };
      };

      const boundCandidates = this.db
        .prepare(
          `SELECT gen, claimed_turn_key, claimed_key_is_real, spec_req_id, feedback_recorded FROM feedback_arm_ledger
           WHERE account_id = ?
             AND (
               claimed_turn_key = ?
               OR (? != '' AND (spec_req_id = ? OR claimed_turn_key = ?))
             )
           ORDER BY CASE WHEN claimed_turn_key = ? THEN 0 ELSE 1 END, gen DESC`,
        )
        .all(
          acct,
          claimKey,
          specReqId,
          specReqId,
          specFallbackKey,
          claimKey,
        ) as LedgerClaimRow[];
      const recordPositiveSpecSettlementInTx = (
        settledGen: number,
        effectiveClaimKey: string,
        effectiveRealTurnKey: string,
      ): void => {
        if (!specReqId) return;
        if (effectiveRealTurnKey) {
          const alias = this.reconcileSpecTurnKeyAliasInTx(acct, effectiveRealTurnKey, specReqId);
          if (alias.conflictTurnKey) return;
        }
        if (!Number.isSafeInteger(settledGen) || settledGen <= 0) return;
        const isSynth = effectiveRealTurnKey ? 0 : 1;
        const settledTk = effectiveRealTurnKey || effectiveClaimKey || null;
        this.db
          .prepare(
            `INSERT INTO feedback_spec_settlement (
               account_id, spec_req_id, feedback_gen, settled_turn_key, settled_key_is_synthetic, decided_at
             )
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (account_id, spec_req_id) DO UPDATE SET
               feedback_gen = CASE
                 WHEN feedback_spec_settlement.feedback_gen <= 0 THEN excluded.feedback_gen
                 ELSE feedback_spec_settlement.feedback_gen
               END,
               settled_turn_key = CASE
                 WHEN feedback_spec_settlement.settled_turn_key IS NULL THEN excluded.settled_turn_key
                 WHEN feedback_spec_settlement.settled_key_is_synthetic != 0 AND excluded.settled_key_is_synthetic = 0 THEN excluded.settled_turn_key
                 ELSE feedback_spec_settlement.settled_turn_key
               END,
               settled_key_is_synthetic = CASE
                 WHEN feedback_spec_settlement.settled_turn_key IS NULL THEN excluded.settled_key_is_synthetic
                 WHEN feedback_spec_settlement.settled_key_is_synthetic != 0 AND excluded.settled_key_is_synthetic = 0 THEN 0
                 ELSE feedback_spec_settlement.settled_key_is_synthetic
               END`,
          )
          .run(acct, specReqId, settledGen, settledTk, isSynth, Date.now());
      };

      for (const cand of boundCandidates) {
        const res = reconcileMatchedRow(cand, Number(cand.gen));
        if (res.matched) {
          recordPositiveSpecSettlementInTx(Number(cand.gen), res.effectiveClaimKey, res.effectiveRealTurnKey);
          this.db.exec('COMMIT');
          return {
            status: 'same_turn',
            feedbackRecorded: cand.feedback_recorded !== 0,
            gen: Number(cand.gen),
            effectiveClaimKey: res.effectiveClaimKey,
            effectiveRealTurnKey: res.effectiveRealTurnKey,
          };
        }
      }
      if (specReqId && hasRealTurnKey) {
        const conflictingRealSpec = boundCandidates.some(
          (cand) =>
            cand.spec_req_id === specReqId &&
            cand.claimed_turn_key &&
            isEffectiveRealFeedbackClaim(cand.claimed_turn_key, cand.claimed_key_is_real) &&
            cand.claimed_turn_key !== claimKey,
        );
        if (conflictingRealSpec) {
          this.db.exec('COMMIT');
          return { status: 'other_turn', feedbackRecorded: true };
        }
      }

      if (!Number.isSafeInteger(feedbackGen) || feedbackGen <= 0) {
        this.db.exec('COMMIT');
        return { status: 'invalid_gen', feedbackRecorded: false };
      }
      if (specReqId) {
        const durableSpec = this.db
          .prepare(
            'SELECT feedback_gen, settled_turn_key, settled_key_is_synthetic FROM feedback_spec_settlement WHERE account_id = ? AND spec_req_id = ?',
          )
          .get(acct, specReqId) as
          | { feedback_gen: number; settled_turn_key: string | null; settled_key_is_synthetic: number }
          | undefined;
        if (durableSpec) {
          if (Number(durableSpec.feedback_gen) === 0) {
            this.db.exec('COMMIT');
            return { status: 'other_turn', feedbackRecorded: false };
          }
          if (Number(durableSpec.feedback_gen) > 0 && Number(durableSpec.feedback_gen) !== feedbackGen) {
            this.db.exec('COMMIT');
            return { status: 'other_turn', feedbackRecorded: true };
          }
          if (
            hasRealTurnKey &&
            durableSpec.settled_key_is_synthetic === 0 &&
            durableSpec.settled_turn_key &&
            durableSpec.settled_turn_key !== claimKey
          ) {
            this.db.exec('COMMIT');
            return { status: 'other_turn', feedbackRecorded: true };
          }
          if (durableSpec.settled_turn_key) {
            const settledDec = this.db
              .prepare('SELECT feedback_gen FROM feedback_turn_decision WHERE account_id = ? AND turn_key = ?')
              .get(acct, durableSpec.settled_turn_key) as { feedback_gen: number } | undefined;
            if (settledDec && Number(settledDec.feedback_gen) === 0) {
              this.db.exec('COMMIT');
              return { status: 'other_turn', feedbackRecorded: false };
            }
          }
        }
        const pinnedSpec = this.db
          .prepare(
            'SELECT feedback_gen, settled_turn_key, expires_at FROM feedback_spec_binding WHERE account_id = ? AND spec_req_id = ?',
          )
          .get(acct, specReqId) as
          | { feedback_gen: number; settled_turn_key: string | null; expires_at: number }
          | undefined;
        if (pinnedSpec && Number(pinnedSpec.expires_at) > Date.now()) {
          if (Number(pinnedSpec.feedback_gen) === 0) {
            this.db.exec('COMMIT');
            return { status: 'other_turn', feedbackRecorded: false };
          }
          if (pinnedSpec.settled_turn_key) {
            const settledDec = this.db
              .prepare('SELECT feedback_gen FROM feedback_turn_decision WHERE account_id = ? AND turn_key = ?')
              .get(acct, pinnedSpec.settled_turn_key) as { feedback_gen: number } | undefined;
            if (settledDec && Number(settledDec.feedback_gen) === 0) {
              this.db.exec('COMMIT');
              return { status: 'other_turn', feedbackRecorded: false };
            }
          }
        }
      }
      const ledger = this.db
        .prepare(
          'SELECT gen, claimed_turn_key, claimed_key_is_real, spec_req_id, feedback_recorded FROM feedback_arm_ledger WHERE gen = ? AND account_id = ?',
        )
        .get(feedbackGen, acct) as LedgerClaimRow | undefined;
      if (!ledger) {
        this.db.exec('COMMIT');
        return { status: 'invalid_gen', feedbackRecorded: false };
      }
      if (ledger.claimed_turn_key === null) {
        if (hasRealTurnKey) {
          const fixedZero = this.db
            .prepare('SELECT feedback_gen FROM feedback_turn_decision WHERE account_id = ? AND turn_key = ?')
            .get(acct, claimKey) as { feedback_gen: number } | undefined;
          if (fixedZero && Number(fixedZero.feedback_gen) === 0) {
            this.db.exec('COMMIT');
            return { status: 'other_turn', feedbackRecorded: false };
          }
          const existingTurnState = this.db
            .prepare('SELECT state FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
            .get(acct, claimKey) as { state: TurnLedgerState } | undefined;
          if (existingTurnState?.state === 'retracted') {
            this.db.exec('COMMIT');
            return { status: 'other_turn', feedbackRecorded: false };
          }
        }
        this.db
          .prepare(
            `UPDATE feedback_arm_ledger
             SET claimed_turn_key = ?, claimed_key_is_real = ?, spec_req_id = NULLIF(?, '')
             WHERE gen = ? AND account_id = ? AND claimed_turn_key IS NULL`,
          )
          .run(claimKey, hasRealTurnKey ? 1 : 0, specReqId, feedbackGen, acct);
        recordPositiveSpecSettlementInTx(feedbackGen, claimKey, hasRealTurnKey ? claimKey : '');
        this.db.exec('COMMIT');
        return {
          status: 'claimed_new',
          feedbackRecorded: false,
          gen: feedbackGen,
          effectiveClaimKey: claimKey,
          effectiveRealTurnKey: hasRealTurnKey ? claimKey : '',
        };
      }
      const ledgerRes = reconcileMatchedRow(ledger, feedbackGen);
      if (ledgerRes.matched) {
        recordPositiveSpecSettlementInTx(feedbackGen, ledgerRes.effectiveClaimKey, ledgerRes.effectiveRealTurnKey);
        this.db.exec('COMMIT');
        return {
          status: 'same_turn',
          feedbackRecorded: ledger.feedback_recorded !== 0,
          gen: feedbackGen,
          effectiveClaimKey: ledgerRes.effectiveClaimKey,
          effectiveRealTurnKey: ledgerRes.effectiveRealTurnKey,
        };
      }
      this.db.exec('COMMIT');
      return { status: 'other_turn', feedbackRecorded: true };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  unclaimFeedbackGenIfUnrecorded(accountId: string, feedbackGen: number, turnKeyRaw: string): void {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const claimKey = normalizeExistingFeedbackClaimKeyForLookup(turnKeyRaw);
    if (!acct || !claimKey || !Number.isSafeInteger(feedbackGen) || feedbackGen <= 0) return;
    this.db
      .prepare(
        `UPDATE feedback_arm_ledger
         SET claimed_turn_key = NULL, claimed_key_is_real = 0, spec_req_id = NULL, consumed_at = NULL
         WHERE gen = ? AND account_id = ? AND claimed_turn_key = ? AND feedback_recorded = 0`,
      )
      .run(feedbackGen, acct, claimKey);
  }

  markFeedbackGenRecorded(accountId: string, feedbackGen: number, turnKeyRaw: string): boolean {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const claimKey = normalizeExistingFeedbackClaimKeyForLookup(turnKeyRaw);
    if (!acct || !claimKey || !Number.isSafeInteger(feedbackGen) || feedbackGen <= 0) return false;
    const r = this.db
      .prepare(
        `UPDATE feedback_arm_ledger
         SET feedback_recorded = 1, consumed_at = COALESCE(consumed_at, ?)
         WHERE account_id = ? AND gen = ? AND claimed_turn_key = ? AND feedback_recorded = 0`,
      )
      .run(Date.now(), acct, feedbackGen, claimKey);
    return Number(r.changes) > 0;
  }

  /**
   * P1-08 + P1-07-B Round-10: 只读检查该轮是否仍具备领取单次副作用执行权的资格，
   * 同步排除已被 `feedback_arm_ledger` 认领为吐槽的轮次（即使该轮先完成了普通落库、吐槽墓碑写库尚处锁竞争中）。
   */
  canClaimTurnSideEffects(accountId: string, turnKeyRaw: unknown): boolean {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    if (!acct) return false;
    const isOmitted =
      turnKeyRaw === undefined ||
      turnKeyRaw === null ||
      (typeof turnKeyRaw === 'string' && turnKeyRaw.trim() === '');
    if (isOmitted) return true;
    const turnKey = normalizePersistTurnKey(turnKeyRaw);
    if (!turnKey) return false;
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM conversation_turn_state cts
         WHERE cts.account_id = ? AND cts.turn_key = ?
           AND cts.side_effects_claimed = 0
           AND cts.state IN ('completed', 'truncated')
           AND NOT EXISTS (
             SELECT 1 FROM feedback_arm_ledger f
             WHERE f.account_id = cts.account_id AND ${SQL_IS_REAL_FEEDBACK_CLAIM_F} AND f.claimed_turn_key = cts.turn_key
           )
         LIMIT 1`,
      )
      .get(acct, turnKey) as { ok: number } | undefined;
    return Boolean(row);
  }

  /**
   * P1-08 + P2-05 + P1-07-B Round-10: 仅在跨库补偿与同步读库准备均成功后原子领取单次副作用执行权；
   * 原子 UPDATE 同时校验 `NOT EXISTS (... feedback_arm_ledger ...)`，彻底封死「先普通落库 → 并发认领吐槽但墓碑锁失败 → 普通结算继续 claim 启动抽取」的逆序竞态！
   */
  claimTurnSideEffects(accountId: string, turnKeyRaw: unknown): boolean {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    if (!acct) return false;
    const isOmitted =
      turnKeyRaw === undefined ||
      turnKeyRaw === null ||
      (typeof turnKeyRaw === 'string' && turnKeyRaw.trim() === '');
    if (isOmitted) return true;
    const turnKey = normalizePersistTurnKey(turnKeyRaw);
    if (!turnKey) return false;
    const r = this.db
      .prepare(
        `UPDATE conversation_turn_state
         SET side_effects_claimed = 1, updated_at = ?
         WHERE account_id = ? AND turn_key = ?
           AND side_effects_claimed = 0
           AND state IN ('completed', 'truncated')
           AND NOT EXISTS (
             SELECT 1 FROM feedback_arm_ledger f
             WHERE f.account_id = conversation_turn_state.account_id
               AND ${SQL_IS_REAL_FEEDBACK_CLAIM_F}
               AND f.claimed_turn_key = conversation_turn_state.turn_key
           )`,
      )
      .run(Date.now(), acct, turnKey);
    return Number(r.changes) > 0;
  }

  /**
   * 标记某轮为吐槽模式排除轮：清理已落库消息与残留 generated_text，保留 last_*_msg_id 供跨库记忆撤回。
   */
  markTurnExcludedFeedback(
    accountId: string,
    turnKeyRaw: string | null | undefined,
    specReqIdRaw?: string | null,
  ): { userId?: string; assistantId?: string; stateSeq: number; needsMemoryReconcile: boolean } {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const turnKey = normalizePersistTurnKey(turnKeyRaw);
    if (!acct || !turnKey) return { stateSeq: 0, needsMemoryReconcile: false };
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.reconcileSpecTurnKeyAliasInTx(acct, turnKey, specReqIdRaw);
      const existing = this.db
        .prepare('SELECT * FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
        .get(acct, turnKey) as TurnStateRow | undefined;
      const lastUserId = existing?.user_msg_id ?? existing?.last_user_msg_id ?? null;
      const lastAssistantId = existing?.assistant_msg_id ?? existing?.last_assistant_msg_id ?? null;
      if (existing?.user_msg_id) this.db.prepare('DELETE FROM conversation WHERE id = ?').run(existing.user_msg_id);
      if (existing?.assistant_msg_id) this.db.prepare('DELETE FROM conversation WHERE id = ?').run(existing.assistant_msg_id);
      this.db.prepare('DELETE FROM conversation WHERE account_id = ? AND turn_key = ?').run(acct, turnKey);
      const nextSeq = existing?.state === 'excluded_feedback' ? existing.state_seq : (existing?.state_seq ?? 0) + 1;
      const memSeq = existing?.mem_reconciled_seq ?? 0;
      const hasHistIds = Boolean(
        lastUserId ||
          lastAssistantId ||
          this.db
            .prepare('SELECT 1 AS ok FROM conversation_turn_msg_history WHERE account_id = ? AND turn_key = ? LIMIT 1')
            .get(acct, turnKey),
      );
      this.db
        .prepare(
          `INSERT INTO conversation_turn_state (
             account_id, turn_key, state, spoken_text, generated_text,
             user_msg_id, assistant_msg_id, last_user_msg_id, last_assistant_msg_id,
             state_seq, mem_reconciled_seq, side_effects_claimed, updated_at
           )
           VALUES (?, ?, 'excluded_feedback', '', NULL, NULL, NULL, ?, ?, ?, 0, 1, ?)
           ON CONFLICT (account_id, turn_key) DO UPDATE SET
             state = 'excluded_feedback',
             spoken_text = '',
             generated_text = NULL,
             user_msg_id = NULL,
             assistant_msg_id = NULL,
             last_user_msg_id = COALESCE(excluded.last_user_msg_id, conversation_turn_state.last_user_msg_id),
             last_assistant_msg_id = COALESCE(excluded.last_assistant_msg_id, conversation_turn_state.last_assistant_msg_id),
             state_seq = excluded.state_seq,
             side_effects_claimed = 1,
             updated_at = excluded.updated_at`,
        )
        .run(acct, turnKey, lastUserId, lastAssistantId, nextSeq, now);
      this.db.exec('COMMIT');
      return {
        userId: lastUserId ?? undefined,
        assistantId: lastAssistantId ?? undefined,
        stateSeq: nextSeq,
        needsMemoryReconcile: Boolean(hasHistIds && nextSeq > memSeq),
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  /**
   * 幂等按 turn_key 落库普通/投机完成轮：
   * 若截断或回撤回调先于本方法到达（乱序 HTTP），严格服从已登记的截断/删除/回撤终态，绝不产生重复四行或复活已删回复；
   * 同时通过 side_effects_claimed 保证记忆抽取与 onboarding 副作用每轮至多触发一次。
   */
  persistTurnByKey(input: PersistTurnByKeyInput): PersistTurnByKeyResult {
    const accountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : 'rtc';
    const userText = typeof input.userText === 'string' ? input.userText.trim() : '';
    const rawAssistantText = typeof input.assistantText === 'string' ? input.assistantText.trim() : '';
    const explicitGeneratedText =
      typeof input.generatedText === 'string' && input.generatedText.trim() ? input.generatedText.trim() : '';
    const assistantText = stripUnspokenStageDirectionsForHistory(rawAssistantText);
    const completedGeneratedText = pickBetterGeneratedText(
      rawAssistantText || null,
      explicitGeneratedText || null,
      '',
      assistantText,
      Boolean(assistantText),
    );
    const rawGeneratedText = pickBetterGeneratedText(
      rawAssistantText || null,
      explicitGeneratedText || null,
      '',
      assistantText,
      false,
    );
    const isSyntheticTurnKey = Boolean(input.isSyntheticTurnKey);
    const turnKey = normalizePersistTurnKey(input.turnKey, { throwOnUnsupported: true });

    if (!turnKey) {
      const u = this.add({
        account_id: accountId,
        session_id: sessionId,
        role: 'user',
        text: userText,
        memory_excluded: !!input.memoryExcluded,
      });
      const a = assistantText
        ? this.add({
            account_id: accountId,
            session_id: sessionId,
            role: 'assistant',
            text: assistantText,
            generated_text: completedGeneratedText,
            memory_excluded: !!input.memoryExcluded,
          })
        : undefined;
      return {
        persisted: true,
        effectiveAssistant: assistantText,
        userMsgId: u.id,
        assistantMsgId: a?.id,
        terminalBlocked: false,
        shouldRunSideEffects: true,
      };
    }

    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // P1-07 Round-9 二道硬防线：已被吐槽账本认领的 turn_key 在任何并发路径下均严禁写入普通 conversation 或触发画像/记忆副作用！
      const claimedByFb = this.db
        .prepare(
          'SELECT 1 AS ok FROM feedback_arm_ledger WHERE account_id = ? AND (claimed_key_is_real = 1 OR instr(claimed_turn_key, char(9)) = 0) AND claimed_turn_key = ? LIMIT 1',
        )
        .get(accountId, turnKey) as { ok: number } | undefined;
      if (claimedByFb) {
        if (!isSyntheticTurnKey) {
          this.reconcileSpecTurnKeyAliasInTx(accountId, turnKey, input.specReqId);
        }
        const fbRow = this.db
          .prepare('SELECT * FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
          .get(accountId, turnKey) as TurnStateRow | undefined;
        const needsMem = Boolean(fbRow && fbRow.state_seq > fbRow.mem_reconciled_seq);
        this.db.exec('COMMIT');
        return {
          persisted: false,
          effectiveAssistant: '',
          terminalBlocked: true,
          shouldRunSideEffects: false,
          effectiveState: 'excluded_feedback',
          targetUserId: fbRow?.last_user_msg_id ?? undefined,
          targetAssistantId: fbRow?.last_assistant_msg_id ?? undefined,
          stateSeq: fbRow?.state_seq ?? 0,
          needsMemoryReconcile: needsMem,
        };
      }

      if (!isSyntheticTurnKey) {
        const aliasRes = this.reconcileSpecTurnKeyAliasInTx(accountId, turnKey, input.specReqId);
        if (aliasRes.conflictTurnKey) {
          this.db.exec('COMMIT');
          return { persisted: false, effectiveAssistant: '', terminalBlocked: true, shouldRunSideEffects: false };
        }
      }

      const existing = this.db
        .prepare('SELECT * FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
        .get(accountId, turnKey) as TurnStateRow | undefined;

      if (!existing) {
        const { rawPinned: persistRawPinned, forwardedPinned: persistFwdPinned } = this.lookupStrictPinnedLineagesInTx(
          accountId,
          turnKey,
          input.specReqId,
        );
        if (persistRawPinned || persistFwdPinned) {
          const asstMatchesPinned =
            !assistantText ||
            Boolean(persistFwdPinned && isSameReplySpokenSubstring(assistantText, persistFwdPinned)) ||
            Boolean(persistRawPinned && isSameReplySpokenSubstring(assistantText, persistRawPinned));
          const genMatchesPinned =
            !explicitGeneratedText ||
            Boolean(persistFwdPinned && isSameReplyClientGeneratedLineage(explicitGeneratedText, persistFwdPinned)) ||
            Boolean(persistRawPinned && isSameReplyClientGeneratedLineage(explicitGeneratedText, persistRawPinned));
          if (!asstMatchesPinned || !genMatchesPinned) {
            this.db.exec('COMMIT');
            return {
              persisted: false,
              effectiveAssistant: '',
              terminalBlocked: true,
              shouldRunSideEffects: false,
            };
          }
        }
        const u = this.add({
          account_id: accountId,
          session_id: sessionId,
          role: 'user',
          text: userText,
          ts: now,
          memory_excluded: !!input.memoryExcluded,
          turn_key: turnKey,
        });
        const a = assistantText
          ? this.add({
              account_id: accountId,
              session_id: sessionId,
              role: 'assistant',
              text: assistantText,
              generated_text: completedGeneratedText,
              ts: now,
              memory_excluded: !!input.memoryExcluded,
              turn_key: turnKey,
            })
          : undefined;
        const isPureStageZeroSpoken = !assistantText && Boolean(rawGeneratedText);
        const initialStoredGen = isPureStageZeroSpoken ? rawGeneratedText : completedGeneratedText;
        const initialState: TurnLedgerState = isPureStageZeroSpoken ? 'deleted_unheard' : 'completed';
        const deferClaim = Boolean(input.deferSideEffectsClaim);
        this.db
          .prepare(
            `INSERT INTO conversation_turn_state (
               account_id, turn_key, state, spoken_text, generated_text,
               user_msg_id, assistant_msg_id, last_user_msg_id, last_assistant_msg_id,
               state_seq, mem_reconciled_seq, side_effects_claimed, updated_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
          )
          .run(
            accountId,
            turnKey,
            initialState,
            assistantText,
            initialStoredGen,
            u.id,
            a?.id ?? null,
            u.id,
            a?.id ?? null,
            isPureStageZeroSpoken ? 1 : deferClaim ? 0 : 1,
            now,
          );
        this.recordNonFeedbackSettlementInTx(
          accountId,
          turnKey,
          input.specReqId,
          Boolean(input.recordZeroFeedbackDecision),
          now,
          isSyntheticTurnKey,
        );
        this.db.exec('COMMIT');
        return {
          persisted: true,
          effectiveAssistant: assistantText,
          userMsgId: u.id,
          assistantMsgId: a?.id,
          terminalBlocked: isPureStageZeroSpoken,
          shouldRunSideEffects: !isPureStageZeroSpoken && !deferClaim,
        };
      }

      const effectiveUpgradeGen = this.resolveServerPinnedGenInTx(
        accountId,
        turnKey,
        input.specReqId,
        rawGeneratedText,
      );

      if (existing.state === 'retracted' || existing.state === 'excluded_feedback') {
        if (existing.state === 'retracted' && effectiveUpgradeGen) {
          const upgraded = pickBetterGeneratedText(existing.generated_text, effectiveUpgradeGen, '');
          if (upgraded !== existing.generated_text) {
            this.db
              .prepare('UPDATE conversation_turn_state SET generated_text = ?, updated_at = ? WHERE account_id = ? AND turn_key = ?')
              .run(upgraded, now, accountId, turnKey);
            existing.generated_text = upgraded;
          }
        }
        if (existing.state === 'retracted') {
          this.recordNonFeedbackSettlementInTx(
            accountId,
            turnKey,
            input.specReqId,
            Boolean(input.recordZeroFeedbackDecision),
            now,
            isSyntheticTurnKey,
          );
        }
        const targetUser = existing.user_msg_id ?? existing.last_user_msg_id ?? undefined;
        const targetAsst = existing.assistant_msg_id ?? existing.last_assistant_msg_id ?? undefined;
        const needsMemoryReconcile = existing.state_seq > existing.mem_reconciled_seq;
        this.db.exec('COMMIT');
        return {
          persisted: false,
          effectiveAssistant: '',
          terminalBlocked: true,
          shouldRunSideEffects: false,
          effectiveState: existing.state,
          effectiveGeneratedText: existing.generated_text,
          targetUserId: targetUser,
          targetAssistantId: targetAsst,
          stateSeq: existing.state_seq,
          needsMemoryReconcile,
        };
      }

      if (existing.state === 'deleted_unheard') {
        let userMsgId = existing.user_msg_id ?? undefined;
        if (!userMsgId && userText) {
          userMsgId = this.add({
            account_id: accountId,
            session_id: sessionId,
            role: 'user',
            text: userText,
            ts: now,
            memory_excluded: !!input.memoryExcluded,
            turn_key: turnKey,
          }).id;
        }
        const upgraded = pickBetterGeneratedText(existing.generated_text, effectiveUpgradeGen, '');
        this.db
          .prepare(
            `UPDATE conversation_turn_state
             SET user_msg_id = COALESCE(user_msg_id, ?),
                 last_user_msg_id = COALESCE(last_user_msg_id, user_msg_id, ?),
                 generated_text = ?,
                 updated_at = ?
             WHERE account_id = ? AND turn_key = ?`,
          )
          .run(userMsgId ?? null, userMsgId ?? null, upgraded, now, accountId, turnKey);
        this.recordNonFeedbackSettlementInTx(
          accountId,
          turnKey,
          input.specReqId,
          Boolean(input.recordZeroFeedbackDecision),
          now,
          isSyntheticTurnKey,
        );
        const targetUser = userMsgId ?? existing.last_user_msg_id ?? undefined;
        const targetAsst = existing.assistant_msg_id ?? existing.last_assistant_msg_id ?? undefined;
        const needsMemoryReconcile = existing.state_seq > existing.mem_reconciled_seq;
        this.db.exec('COMMIT');
        return {
          persisted: false,
          effectiveAssistant: '',
          userMsgId,
          terminalBlocked: true,
          shouldRunSideEffects: false,
          effectiveState: 'deleted_unheard',
          effectiveGeneratedText: upgraded,
          targetUserId: targetUser,
          targetAssistantId: targetAsst,
          stateSeq: existing.state_seq,
          needsMemoryReconcile,
        };
      }

      if (existing.state === 'truncated') {
        const upgraded = pickBetterGeneratedText(existing.generated_text, effectiveUpgradeGen, existing.spoken_text);
        const genChanged = upgraded !== existing.generated_text;
        if (upgraded && existing.assistant_msg_id) {
          this.db
            .prepare('UPDATE conversation SET generated_text = ? WHERE id = ?')
            .run(upgraded, existing.assistant_msg_id);
        }
        const nextSeq = genChanged ? existing.state_seq + 1 : existing.state_seq;
        const targetUser = existing.user_msg_id ?? existing.last_user_msg_id ?? undefined;
        const targetAsst = existing.assistant_msg_id ?? existing.last_assistant_msg_id ?? undefined;
        const needsMemoryReconcile = nextSeq > existing.mem_reconciled_seq;
        const deferClaim = Boolean(input.deferSideEffectsClaim);
        // P1-08 Round-5: HTTP 结算入口传 deferSideEffectsClaim=true，在跨库记忆补偿成功后再调 claimTurnSideEffects 原子领取；
        // 直接调 store 的单测（deferSideEffectsClaim=false）维持事务内立即领取一次副作用语义。
        const claimImmediately = !deferClaim && existing.side_effects_claimed === 0;
        const nextClaimed = claimImmediately ? 1 : existing.side_effects_claimed;
        this.db
          .prepare(
            `UPDATE conversation_turn_state
             SET generated_text = ?, state_seq = ?, side_effects_claimed = ?, updated_at = ?
             WHERE account_id = ? AND turn_key = ?`,
          )
          .run(upgraded, nextSeq, nextClaimed, now, accountId, turnKey);
        this.recordNonFeedbackSettlementInTx(
          accountId,
          turnKey,
          input.specReqId,
          Boolean(input.recordZeroFeedbackDecision),
          now,
          isSyntheticTurnKey,
        );
        this.db.exec('COMMIT');
        return {
          persisted: false,
          effectiveAssistant: existing.spoken_text,
          userMsgId: existing.user_msg_id ?? undefined,
          assistantMsgId: existing.assistant_msg_id ?? undefined,
          terminalBlocked: false,
          shouldRunSideEffects: claimImmediately,
          effectiveState: 'truncated',
          effectiveGeneratedText: upgraded,
          targetUserId: targetUser,
          targetAssistantId: targetAsst,
          stateSeq: nextSeq,
          needsMemoryReconcile,
        };
      }

      // existing.state === 'completed' (duplicate persist call, or user-only completed receiving assistant)
      const upgradedCompletedGen = pickBetterGeneratedText(
        existing.generated_text,
        rawGeneratedText,
        existing.spoken_text,
        existing.spoken_text,
        true,
      );
      if (upgradedCompletedGen && upgradedCompletedGen !== existing.generated_text) {
        if (existing.assistant_msg_id) {
          this.db
            .prepare('UPDATE conversation SET generated_text = ? WHERE id = ?')
            .run(upgradedCompletedGen, existing.assistant_msg_id);
        }
        this.db
          .prepare('UPDATE conversation_turn_state SET generated_text = ?, updated_at = ? WHERE account_id = ? AND turn_key = ?')
          .run(upgradedCompletedGen, now, accountId, turnKey);
      }
      const deferClaim = Boolean(input.deferSideEffectsClaim);
      const claimNow = !deferClaim && existing.side_effects_claimed === 0;
      if (claimNow) {
        this.db
          .prepare('UPDATE conversation_turn_state SET side_effects_claimed = 1, updated_at = ? WHERE account_id = ? AND turn_key = ?')
          .run(now, accountId, turnKey);
      }
      this.recordNonFeedbackSettlementInTx(
        accountId,
        turnKey,
        input.specReqId,
        Boolean(input.recordZeroFeedbackDecision),
        now,
        isSyntheticTurnKey,
      );
      const targetUserComp = existing.user_msg_id ?? existing.last_user_msg_id ?? undefined;
      const targetAsstComp = existing.assistant_msg_id ?? existing.last_assistant_msg_id ?? undefined;
      const needsMemComp = existing.state_seq > existing.mem_reconciled_seq;
      this.db.exec('COMMIT');
      return {
        persisted: false,
        effectiveAssistant: existing.spoken_text,
        userMsgId: existing.user_msg_id ?? undefined,
        assistantMsgId: existing.assistant_msg_id ?? undefined,
        terminalBlocked: false,
        shouldRunSideEffects: claimNow,
        effectiveState: 'completed',
        effectiveGeneratedText: upgradedCompletedGen ?? existing.generated_text,
        targetUserId: targetUserComp,
        targetAssistantId: targetAsstComp,
        stateSeq: existing.state_seq,
        needsMemoryReconcile: needsMemComp,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  /**
   * 按唯一 (account_id, turn_key) 事务化收敛打断/搜索回撤终态：
   * 终态单调序：excluded_feedback / retracted > deleted_unheard > truncated(更短实播前缀) > completed。
   * 并在账本内持久化 state_seq / mem_reconciled_seq / last_*_msg_id，确保跨库 profile.db 撤回失败后重试 100% 幂等补齐。
   */
  reconcileInterruptedAssistant(input: ReconcileInterruptedInput): ReconcileInterruptedResult {
    const accountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : 'rtc';
    const turnKey = validTurnKey(input.turnKey);
    const userText = typeof input.userText === 'string' ? input.userText.trim() : '';
    const rawSpokenText = typeof input.spokenText === 'string' ? input.spokenText.trim() : '';
    const spokenText = stripUnspokenStageDirectionsForHistory(rawSpokenText);
    const explicitGenerated =
      typeof input.generatedText === 'string' && input.generatedText.trim() ? input.generatedText.trim() : null;
    const rawClientGenerated =
      typeof input.clientGeneratedText === 'string' && input.clientGeneratedText.trim()
        ? input.clientGeneratedText.trim()
        : explicitGenerated;
    const generatedText = pickBetterGeneratedText(rawSpokenText || null, explicitGenerated, '', spokenText);
    const maxAgeMs =
      typeof input.maxAgeMs === 'number' && Number.isFinite(input.maxAgeMs) && input.maxAgeMs > 0
        ? Math.min(Math.trunc(input.maxAgeMs), 600_000)
        : 180_000;

    if (!accountId || !sessionId || !turnKey || !userText) {
      return { ok: false, action: 'invalid_input' };
    }

    const now = Date.now();
    const cutoffTs = now - maxAgeMs;
    const clampedTs =
      typeof input.turnTsMs === 'number' && Number.isFinite(input.turnTsMs) && input.turnTsMs > 0
        ? Math.min(Math.max(Math.trunc(input.turnTsMs), cutoffTs), now)
        : now;
    const spokenChars = [...spokenText].length;

    const unchangedWithMeta = (row: TurnStateRow, prevChars: number, spkChars: number): ReconcileInterruptedResult => {
      const targetUser = row.user_msg_id ?? row.last_user_msg_id ?? undefined;
      const targetAsst = row.assistant_msg_id ?? row.last_assistant_msg_id ?? undefined;
      return {
        ok: true,
        action: 'unchanged',
        userId: row.user_msg_id ?? undefined,
        assistantId: row.assistant_msg_id ?? undefined,
        previousChars: prevChars,
        spokenChars: spkChars,
        effectiveState: row.state,
        effectiveSpokenText: row.spoken_text,
        effectiveGeneratedText: row.generated_text,
        targetUserId: targetUser,
        targetAssistantId: targetAsst,
        stateSeq: row.state_seq,
        needsMemoryReconcile: row.state_seq > row.mem_reconciled_seq,
      };
    };

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const claimedByFb = this.db
        .prepare(
          'SELECT 1 AS ok FROM feedback_arm_ledger WHERE account_id = ? AND (claimed_key_is_real = 1 OR instr(claimed_turn_key, char(9)) = 0) AND claimed_turn_key = ? LIMIT 1',
        )
        .get(accountId, turnKey) as { ok: number } | undefined;
      if (claimedByFb) {
        this.reconcileSpecTurnKeyAliasInTx(accountId, turnKey, input.specReqId);
        const fbRow = this.db
          .prepare('SELECT * FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
          .get(accountId, turnKey) as TurnStateRow | undefined;
        const needsMem = Boolean(fbRow && fbRow.state_seq > fbRow.mem_reconciled_seq);
        this.db.exec('COMMIT');
        return {
          ok: true,
          action: 'already_absent',
          previousChars: 0,
          spokenChars: 0,
          effectiveState: 'excluded_feedback',
          targetUserId: fbRow?.last_user_msg_id ?? undefined,
          targetAssistantId: fbRow?.last_assistant_msg_id ?? undefined,
          stateSeq: fbRow?.state_seq ?? 0,
          needsMemoryReconcile: needsMem,
        };
      }

      const existingBeforeConflict = this.db
        .prepare('SELECT * FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
        .get(accountId, turnKey) as TurnStateRow | undefined;
      const aliasRes = this.reconcileSpecTurnKeyAliasInTx(accountId, turnKey, input.specReqId);
      if (aliasRes.conflictTurnKey) {
        this.db.exec('COMMIT');
        if (existingBeforeConflict) {
          const prevChars = [...existingBeforeConflict.spoken_text].length;
          return unchangedWithMeta(existingBeforeConflict, prevChars, prevChars);
        }
        return { ok: true, action: 'already_absent', previousChars: 0, spokenChars, needsMemoryReconcile: false };
      }

      const existing = this.db
        .prepare('SELECT * FROM conversation_turn_state WHERE account_id = ? AND turn_key = ?')
        .get(accountId, turnKey) as TurnStateRow | undefined;

      const { rawPinned: strictRawPinnedGen, forwardedPinned: strictForwardedPinnedGen } =
        this.lookupStrictPinnedLineagesInTx(accountId, turnKey, input.specReqId);
      const hasStrictPinnedGen = Boolean(strictRawPinnedGen || strictForwardedPinnedGen);
      const isServerRewrittenTurn = Boolean(
        strictForwardedPinnedGen &&
          strictRawPinnedGen &&
          !isSameReplyClientGeneratedLineage(strictForwardedPinnedGen, strictRawPinnedGen),
      );
      const matchesStrictPinnedClientGen = (clientGen: string): boolean => {
        if (!hasStrictPinnedGen) return true;
        if (strictForwardedPinnedGen && isSameReplyClientGeneratedLineage(clientGen, strictForwardedPinnedGen)) {
          return true;
        }
        if (strictRawPinnedGen && isSameReplyClientGeneratedLineage(clientGen, strictRawPinnedGen)) {
          return true;
        }
        return false;
      };
      const matchesStrictPinnedSpoken = (spk: string): boolean => {
        if (!hasStrictPinnedGen) return true;
        if (strictForwardedPinnedGen && isSameReplySpokenSubstring(spk, strictForwardedPinnedGen)) {
          return true;
        }
        if (strictRawPinnedGen && isSameReplySpokenSubstring(spk, strictRawPinnedGen)) {
          return true;
        }
        return false;
      };
      const effectiveGeneratedText = this.resolveServerPinnedGenInTx(
        accountId,
        turnKey,
        input.specReqId,
        generatedText,
      );

      if (existing?.state === 'excluded_feedback') {
        this.db.exec('COMMIT');
        return unchangedWithMeta(existing, 0, 0);
      }

      if (existing?.state === 'retracted') {
        if (effectiveGeneratedText) {
          const upgraded = pickBetterGeneratedText(existing.generated_text, effectiveGeneratedText, '');
          if (upgraded !== existing.generated_text) {
            this.db
              .prepare('UPDATE conversation_turn_state SET generated_text = ?, updated_at = ? WHERE account_id = ? AND turn_key = ?')
              .run(upgraded, now, accountId, turnKey);
            existing.generated_text = upgraded;
          }
        }
        this.recordNonFeedbackSettlementInTx(
          accountId,
          turnKey,
          input.specReqId,
          Boolean(input.recordZeroFeedbackDecision),
          now,
        );
        this.db.exec('COMMIT');
        return unchangedWithMeta(existing, 0, 0);
      }

      if (input.retractTurn) {
        const existingFullForRetract = (existing?.generated_text || existing?.spoken_text || '').trim();
        const explicitClientConflictOnRetract = Boolean(
          rawClientGenerated &&
            ((hasStrictPinnedGen && !matchesStrictPinnedClientGen(rawClientGenerated)) ||
              (existingFullForRetract &&
                !isSameReplyClientGeneratedLineage(rawClientGenerated, existingFullForRetract) &&
                !(isServerRewrittenTurn && isSameReplyClientGeneratedLineage(rawClientGenerated, strictForwardedPinnedGen!)))),
        );
        if (explicitClientConflictOnRetract) {
          this.db.exec('COMMIT');
          if (existing) {
            const prevChars = [...existing.spoken_text].length;
            return unchangedWithMeta(existing, prevChars, prevChars);
          }
          return { ok: true, action: 'unchanged', previousChars: 0, spokenChars: 0, needsMemoryReconcile: false };
        }
        const userId = existing?.user_msg_id ?? existing?.last_user_msg_id ?? undefined;
        const assistantId = existing?.assistant_msg_id ?? existing?.last_assistant_msg_id ?? undefined;
        const prevChars = existing ? [...existing.spoken_text].length : 0;
        if (existing?.user_msg_id) this.db.prepare('DELETE FROM conversation WHERE id = ?').run(existing.user_msg_id);
        if (existing?.assistant_msg_id) this.db.prepare('DELETE FROM conversation WHERE id = ?').run(existing.assistant_msg_id);
        this.db.prepare('DELETE FROM conversation WHERE account_id = ? AND turn_key = ?').run(accountId, turnKey);
        const savedGen = pickBetterGeneratedText(
          existing?.generated_text ?? existing?.spoken_text ?? null,
          effectiveGeneratedText,
          '',
        );
        const nextSeq = (existing?.state_seq ?? 0) + 1;
        this.db
          .prepare(
            `INSERT INTO conversation_turn_state (
               account_id, turn_key, state, spoken_text, generated_text,
               user_msg_id, assistant_msg_id, last_user_msg_id, last_assistant_msg_id,
               state_seq, mem_reconciled_seq, side_effects_claimed, updated_at
             )
             VALUES (?, ?, 'retracted', '', ?, NULL, NULL, ?, ?, ?, 0, 1, ?)
             ON CONFLICT (account_id, turn_key) DO UPDATE SET
               state = 'retracted',
               spoken_text = '',
               generated_text = excluded.generated_text,
               user_msg_id = NULL,
               assistant_msg_id = NULL,
               last_user_msg_id = COALESCE(excluded.last_user_msg_id, conversation_turn_state.last_user_msg_id),
               last_assistant_msg_id = COALESCE(excluded.last_assistant_msg_id, conversation_turn_state.last_assistant_msg_id),
               state_seq = excluded.state_seq,
               updated_at = excluded.updated_at`,
          )
          .run(accountId, turnKey, savedGen, userId ?? null, assistantId ?? null, nextSeq, now);
        this.recordNonFeedbackSettlementInTx(
          accountId,
          turnKey,
          input.specReqId,
          Boolean(input.recordZeroFeedbackDecision),
          now,
        );
        const hasAnyHistIds = Boolean(
          userId ||
            assistantId ||
            this.db
              .prepare('SELECT 1 AS ok FROM conversation_turn_msg_history WHERE account_id = ? AND turn_key = ? LIMIT 1')
              .get(accountId, turnKey),
        );
        this.db.exec('COMMIT');
        return {
          ok: true,
          action: 'retracted_turn',
          userId,
          assistantId,
          previousChars: prevChars,
          spokenChars: 0,
          effectiveState: 'retracted',
          effectiveSpokenText: '',
          effectiveGeneratedText: savedGen,
          targetUserId: userId,
          targetAssistantId: assistantId,
          stateSeq: nextSeq,
          needsMemoryReconcile: hasAnyHistIds,
        };
      }

      if (existing?.state === 'deleted_unheard') {
        if (effectiveGeneratedText) {
          const upgraded = pickBetterGeneratedText(existing.generated_text, effectiveGeneratedText, '');
          if (upgraded !== existing.generated_text) {
            this.db
              .prepare('UPDATE conversation_turn_state SET generated_text = ?, updated_at = ? WHERE account_id = ? AND turn_key = ?')
              .run(upgraded, now, accountId, turnKey);
            existing.generated_text = upgraded;
          }
        }
        this.recordNonFeedbackSettlementInTx(
          accountId,
          turnKey,
          input.specReqId,
          Boolean(input.recordZeroFeedbackDecision),
          now,
        );
        this.db.exec('COMMIT');
        return unchangedWithMeta(existing, 0, 0);
      }

      if (!spokenText) {
        const pinnedConflictsEmpty = Boolean(
          hasStrictPinnedGen && rawClientGenerated && !matchesStrictPinnedClientGen(rawClientGenerated),
        );
        if (existing) {
          const prevChars = [...existing.spoken_text].length;
          const fullOrigForEmpty = (existing.generated_text || existing.spoken_text || '').trim();
          const clientGenConflictsEmpty = Boolean(
            pinnedConflictsEmpty ||
              (fullOrigForEmpty &&
                rawClientGenerated &&
                !isSameReplyClientGeneratedLineage(rawClientGenerated, fullOrigForEmpty) &&
                !(isServerRewrittenTurn && isSameReplyClientGeneratedLineage(rawClientGenerated, strictForwardedPinnedGen!))),
          );
          if (clientGenConflictsEmpty) {
            this.recordNonFeedbackSettlementInTx(
              accountId,
              turnKey,
              input.specReqId,
              Boolean(input.recordZeroFeedbackDecision),
              now,
            );
            this.db.exec('COMMIT');
            return unchangedWithMeta(existing, prevChars, prevChars);
          }
          const assistantId = existing.assistant_msg_id ?? existing.last_assistant_msg_id ?? undefined;
          const hadLiveAssistant = Boolean(existing.assistant_msg_id);
          if (existing.assistant_msg_id) {
            this.db.prepare('DELETE FROM conversation WHERE id = ?').run(existing.assistant_msg_id);
          }
          const savedGen = pickBetterGeneratedText(
            existing.generated_text ?? existing.spoken_text,
            effectiveGeneratedText,
            '',
          );
          const nextSeq = existing.state_seq + 1;
          this.db
            .prepare(
              `UPDATE conversation_turn_state
               SET state = 'deleted_unheard',
                   spoken_text = '',
                   generated_text = ?,
                   assistant_msg_id = NULL,
                   last_assistant_msg_id = COALESCE(?, last_assistant_msg_id),
                   state_seq = ?,
                   updated_at = ?
               WHERE account_id = ? AND turn_key = ?`,
            )
            .run(savedGen, assistantId ?? null, nextSeq, now, accountId, turnKey);
          this.recordNonFeedbackSettlementInTx(
            accountId,
            turnKey,
            input.specReqId,
            Boolean(input.recordZeroFeedbackDecision),
            now,
          );
          this.db.exec('COMMIT');
          return {
            ok: true,
            action: hadLiveAssistant ? 'deleted_unheard' : 'already_absent',
            userId: existing.user_msg_id ?? undefined,
            assistantId,
            previousChars: prevChars,
            spokenChars: 0,
            effectiveState: 'deleted_unheard',
            effectiveSpokenText: '',
            effectiveGeneratedText: savedGen,
            targetUserId: existing.user_msg_id ?? existing.last_user_msg_id ?? undefined,
            targetAssistantId: assistantId,
            stateSeq: nextSeq,
            needsMemoryReconcile: true,
          };
        }
        if (pinnedConflictsEmpty) {
          this.db.exec('COMMIT');
          return {
            ok: true,
            action: 'unchanged',
            previousChars: 0,
            spokenChars: 0,
            needsMemoryReconcile: false,
          };
        }
        const savedGen = pickBetterGeneratedText(null, effectiveGeneratedText, '');
        this.db
          .prepare(
            `INSERT INTO conversation_turn_state (
               account_id, turn_key, state, spoken_text, generated_text,
               user_msg_id, assistant_msg_id, last_user_msg_id, last_assistant_msg_id,
               state_seq, mem_reconciled_seq, side_effects_claimed, updated_at
             )
             VALUES (?, ?, 'deleted_unheard', '', ?, NULL, NULL, NULL, NULL, 1, 1, 0, ?)`,
          )
          .run(accountId, turnKey, savedGen, now);
        this.recordNonFeedbackSettlementInTx(
          accountId,
          turnKey,
          input.specReqId,
          Boolean(input.recordZeroFeedbackDecision),
          now,
        );
        this.db.exec('COMMIT');
        return {
          ok: true,
          action: 'already_absent',
          previousChars: 0,
          spokenChars: 0,
          effectiveState: 'deleted_unheard',
          effectiveSpokenText: '',
          effectiveGeneratedText: savedGen,
          stateSeq: 1,
          needsMemoryReconcile: false,
        };
      }

      // spokenText is non-empty
      const pinnedConflictsSpoken = Boolean(
        hasStrictPinnedGen &&
          ((rawClientGenerated && !matchesStrictPinnedClientGen(rawClientGenerated)) ||
            !matchesStrictPinnedSpoken(spokenText)),
      );
      if (existing) {
        const prevChars = [...existing.spoken_text].length;
        const fullOrig = (existing.generated_text || existing.spoken_text || '').trim();
        const fullOrigChars = [...fullOrig].length;
        const clientGenConflicts = Boolean(
          pinnedConflictsSpoken ||
            (fullOrig &&
              rawClientGenerated &&
              !isSameReplyClientGeneratedLineage(rawClientGenerated, fullOrig) &&
              !(isServerRewrittenTurn && isSameReplyClientGeneratedLineage(rawClientGenerated, strictForwardedPinnedGen!))),
        );

        if (
          clientGenConflicts ||
          (fullOrig &&
            !isSameReplySpokenSubstring(spokenText, fullOrig) &&
            !(isServerRewrittenTurn && isSameReplySpokenSubstring(spokenText, strictForwardedPinnedGen!)))
        ) {
          this.recordNonFeedbackSettlementInTx(
            accountId,
            turnKey,
            input.specReqId,
            Boolean(input.recordZeroFeedbackDecision),
            now,
          );
          this.db.exec('COMMIT');
          return unchangedWithMeta(existing, prevChars, prevChars);
        }

        if (existing.state === 'truncated' && spokenChars >= prevChars) {
          const upgraded = pickBetterGeneratedText(
            existing.generated_text,
            effectiveGeneratedText,
            existing.spoken_text,
            existing.spoken_text,
            false,
          );
          if (upgraded !== existing.generated_text) {
            const nextSeq = existing.state_seq + 1;
            if (existing.assistant_msg_id) {
              this.db.prepare('UPDATE conversation SET generated_text = ? WHERE id = ?').run(upgraded, existing.assistant_msg_id);
            }
            this.db
              .prepare(
                'UPDATE conversation_turn_state SET generated_text = ?, state_seq = ?, updated_at = ? WHERE account_id = ? AND turn_key = ?',
              )
              .run(upgraded, nextSeq, now, accountId, turnKey);
            existing.generated_text = upgraded;
            existing.state_seq = nextSeq;
          }
          this.recordNonFeedbackSettlementInTx(
            accountId,
            turnKey,
            input.specReqId,
            Boolean(input.recordZeroFeedbackDecision),
            now,
          );
          this.db.exec('COMMIT');
          return unchangedWithMeta(existing, prevChars, prevChars);
        }
        if (
          existing.state === 'completed' &&
          existing.assistant_msg_id &&
          (spokenText === existing.spoken_text || (fullOrigChars > 0 && spokenChars >= fullOrigChars))
        ) {
          const upgraded = pickBetterGeneratedText(
            existing.generated_text,
            effectiveGeneratedText,
            existing.spoken_text,
            existing.spoken_text,
            true,
          );
          if (upgraded && upgraded !== existing.generated_text) {
            this.db.prepare('UPDATE conversation SET generated_text = ? WHERE id = ?').run(upgraded, existing.assistant_msg_id);
            this.db
              .prepare('UPDATE conversation_turn_state SET generated_text = ?, updated_at = ? WHERE account_id = ? AND turn_key = ?')
              .run(upgraded, now, accountId, turnKey);
            existing.generated_text = upgraded;
          }
          this.recordNonFeedbackSettlementInTx(
            accountId,
            turnKey,
            input.specReqId,
            Boolean(input.recordZeroFeedbackDecision),
            now,
          );
          this.db.exec('COMMIT');
          return unchangedWithMeta(existing, prevChars, spokenChars);
        }

        if (existing.assistant_msg_id) {
          const savedGen = pickBetterGeneratedText(fullOrig, effectiveGeneratedText, spokenText);
          const nextSeq = existing.state_seq + 1;
          this.db
            .prepare(
              'UPDATE conversation SET text = ?, generated_text = ?, interrupted = 1 WHERE id = ?',
            )
            .run(spokenText, savedGen, existing.assistant_msg_id);
          this.db
            .prepare(
              `UPDATE conversation_turn_state
               SET state = 'truncated',
                   spoken_text = ?,
                   generated_text = ?,
                   last_assistant_msg_id = COALESCE(assistant_msg_id, last_assistant_msg_id),
                   state_seq = ?,
                   updated_at = ?
               WHERE account_id = ? AND turn_key = ?`,
            )
            .run(spokenText, savedGen, nextSeq, now, accountId, turnKey);
          this.recordNonFeedbackSettlementInTx(
            accountId,
            turnKey,
            input.specReqId,
            Boolean(input.recordZeroFeedbackDecision),
            now,
          );
          this.db.exec('COMMIT');
          return {
            ok: true,
            action: 'truncated',
            userId: existing.user_msg_id ?? undefined,
            assistantId: existing.assistant_msg_id,
            previousChars: prevChars,
            spokenChars,
            effectiveState: 'truncated',
            effectiveSpokenText: spokenText,
            effectiveGeneratedText: savedGen,
            targetUserId: existing.user_msg_id ?? existing.last_user_msg_id ?? undefined,
            targetAssistantId: existing.assistant_msg_id,
            stateSeq: nextSeq,
            needsMemoryReconcile: true,
          };
        }

        // P2-C: existing had user row only (e.g. completed with empty assistant):
        // reuse userRow.ts so assistant ts >= user ts and rowid > user rowid -> chronological order preserved!
        const userRow = existing.user_msg_id ? this.getById(existing.user_msg_id) : null;
        const assistantTs = userRow ? Math.max(clampedTs, userRow.ts) : clampedTs;
        const savedGen = pickBetterGeneratedText(existing.generated_text, effectiveGeneratedText, spokenText);
        const addedAsst = this.add({
          account_id: accountId,
          session_id: sessionId,
          role: 'assistant',
          text: spokenText,
          ts: assistantTs,
          memory_excluded: !!input.memoryExcluded,
          turn_key: turnKey,
          generated_text: savedGen,
          interrupted: true,
        });
        const nextSeq = existing.state_seq + 1;
        this.db
          .prepare(
            `UPDATE conversation_turn_state
             SET state = 'truncated',
                 spoken_text = ?,
                 generated_text = ?,
                 assistant_msg_id = ?,
                 last_assistant_msg_id = ?,
                 state_seq = ?,
                 mem_reconciled_seq = ?,
                 updated_at = ?
             WHERE account_id = ? AND turn_key = ?`,
          )
          .run(spokenText, savedGen, addedAsst.id, addedAsst.id, nextSeq, nextSeq, now, accountId, turnKey);
        this.recordNonFeedbackSettlementInTx(
          accountId,
          turnKey,
          input.specReqId,
          Boolean(input.recordZeroFeedbackDecision),
          now,
        );
        this.db.exec('COMMIT');
        return {
          ok: true,
          action: 'inserted_partial',
          userId: existing.user_msg_id ?? undefined,
          assistantId: addedAsst.id,
          previousChars: 0,
          spokenChars,
          effectiveState: 'truncated',
          effectiveSpokenText: spokenText,
          effectiveGeneratedText: savedGen,
          targetUserId: existing.user_msg_id ?? existing.last_user_msg_id ?? undefined,
          targetAssistantId: addedAsst.id,
          stateSeq: nextSeq,
          needsMemoryReconcile: false,
        };
      }

      if (pinnedConflictsSpoken) {
        this.db.exec('COMMIT');
        return {
          ok: true,
          action: 'unchanged',
          previousChars: 0,
          spokenChars: 0,
          needsMemoryReconcile: false,
        };
      }

      if (input.allowInsertIfMissing) {
        const addedUser = this.add({
          account_id: accountId,
          session_id: sessionId,
          role: 'user',
          text: userText,
          ts: clampedTs,
          memory_excluded: !!input.memoryExcluded,
          turn_key: turnKey,
        });
        const savedGen = pickBetterGeneratedText(null, effectiveGeneratedText, spokenText);
        const addedAsst = this.add({
          account_id: accountId,
          session_id: sessionId,
          role: 'assistant',
          text: spokenText,
          ts: clampedTs,
          memory_excluded: !!input.memoryExcluded,
          turn_key: turnKey,
          generated_text: savedGen,
          interrupted: true,
        });
        this.db
          .prepare(
            `INSERT INTO conversation_turn_state (
               account_id, turn_key, state, spoken_text, generated_text,
               user_msg_id, assistant_msg_id, last_user_msg_id, last_assistant_msg_id,
               state_seq, mem_reconciled_seq, side_effects_claimed, updated_at
             )
             VALUES (?, ?, 'truncated', ?, ?, ?, ?, ?, ?, 1, 1, 0, ?)`,
          )
          .run(accountId, turnKey, spokenText, savedGen, addedUser.id, addedAsst.id, addedUser.id, addedAsst.id, now);
        this.recordNonFeedbackSettlementInTx(
          accountId,
          turnKey,
          input.specReqId,
          Boolean(input.recordZeroFeedbackDecision),
          now,
        );
        this.db.exec('COMMIT');
        return {
          ok: true,
          action: 'inserted_interrupted_turn',
          userId: addedUser.id,
          assistantId: addedAsst.id,
          previousChars: 0,
          spokenChars,
          effectiveState: 'truncated',
          effectiveSpokenText: spokenText,
          effectiveGeneratedText: savedGen,
          targetUserId: addedUser.id,
          targetAssistantId: addedAsst.id,
          stateSeq: 1,
          needsMemoryReconcile: false,
        };
      }

      this.recordNonFeedbackSettlementInTx(
        accountId,
        turnKey,
        input.specReqId,
        Boolean(input.recordZeroFeedbackDecision),
        now,
      );
      this.db.exec('COMMIT');
      return { ok: true, action: 'already_absent', previousChars: 0, spokenChars, needsMemoryReconcile: false };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore rollback error */
      }
      throw err;
    }
  }

  /**
   * P1-02: 从可信 conversation.db 重建带真实 id 的抽取历史窗口（自动剔除 memory_excluded=1、已删除未播回复、已撤回轮与吐槽排除轮），
   * 彻底阻断 Worker HTTP 携带的无 id 陈旧/吐槽历史穿透抽取器复活已撤记忆。
   */
  buildVerifiedMemoryWindow(
    accountId: string,
    maxMessages: number,
  ): Array<{ role: ConversationRole; content: string; id: string }> {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const cap = Math.min(Math.max(Math.trunc(maxMessages || 12), 2), 60);
    if (!acct) return [];
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLS} FROM conversation c
         WHERE c.account_id = ?
           AND COALESCE(c.memory_excluded, 0) = 0
           AND (
             c.turn_key IS NULL OR c.turn_key = '' OR NOT EXISTS (
               SELECT 1 FROM feedback_arm_ledger f
               WHERE f.account_id = c.account_id AND ${SQL_IS_REAL_FEEDBACK_CLAIM_F} AND f.claimed_turn_key = c.turn_key
             )
           )
         ORDER BY c.ts DESC, c.rowid DESC
         LIMIT ?`,
      )
      .all(acct, Math.min(cap * 3, 180)) as ConversationRow[];
    const recent = rows
      .map((r) => toConversationItem(r))
      .filter((r): r is ConversationItem => r !== null && r.text.trim().length > 0)
      .reverse();
    return recent.slice(-cap).map((r) => ({
      role: r.role,
      content: r.text,
      id: r.id,
      ...(r.interrupted ? { interrupted: true } : {}),
      ...(r.generated_text ? { generated_text: r.generated_text } : {}),
    }));
  }

  /**
   * P1-03 Round-9: 无窗口截断且与控制标记剥离完全一致的历史承诺来源候选查询：
   * 直接按 `idx_conversation_account_ts` 下推 `account_id + role + memory_excluded=0 + ts<=maxTs` 全量索引扫描，
   * 不再依赖原始未剥离 `[[DEV:...]]` 文本上的 `instr(text, quote)` 早退返回（防止干扰轮命中 `instr` 后遮蔽含 `[[DEV:6]]` 的真实有效来源）。
   */
  findCandidateOrigins(opts: {
    accountId: string;
    role: ConversationRole;
    maxTs?: number | null;
    quoteSubstring?: string | null;
  }): ConversationItem[] {
    const acct = typeof opts.accountId === 'string' ? opts.accountId.trim() : '';
    if (!acct) return [];
    const hasMaxTs = typeof opts.maxTs === 'number' && Number.isFinite(opts.maxTs);
    const maxTsVal = hasMaxTs ? Math.trunc(opts.maxTs!) : null;
    void opts.quoteSubstring;

    const allRows = (hasMaxTs
      ? this.db
          .prepare(
            `SELECT ${SELECT_COLS} FROM conversation c
             WHERE c.account_id = ? AND c.role = ? AND COALESCE(c.memory_excluded, 0) = 0 AND c.ts <= ?
               AND (
                 c.turn_key IS NULL OR c.turn_key = '' OR NOT EXISTS (
                   SELECT 1 FROM feedback_arm_ledger f
                   WHERE f.account_id = c.account_id AND ${SQL_IS_REAL_FEEDBACK_CLAIM_F} AND f.claimed_turn_key = c.turn_key
                 )
               )
             ORDER BY c.ts DESC, c.rowid DESC`,
          )
          .all(acct, opts.role, maxTsVal!)
      : this.db
          .prepare(
            `SELECT ${SELECT_COLS} FROM conversation c
             WHERE c.account_id = ? AND c.role = ? AND COALESCE(c.memory_excluded, 0) = 0
               AND (
                 c.turn_key IS NULL OR c.turn_key = '' OR NOT EXISTS (
                   SELECT 1 FROM feedback_arm_ledger f
                   WHERE f.account_id = c.account_id AND ${SQL_IS_REAL_FEEDBACK_CLAIM_F} AND f.claimed_turn_key = c.turn_key
                 )
               )
             ORDER BY c.ts DESC, c.rowid DESC`,
          )
          .all(acct, opts.role)) as ConversationRow[];
    return allRows
      .map((r) => toConversationItem(r))
      .filter((it): it is ConversationItem => it !== null);
  }

  findRecentVerifiedByText(accountId: string, role: ConversationRole, text: string): ConversationItem | null {
    const t = text.trim();
    if (!accountId || !t) return null;
    const row = this.db
      .prepare(
        `SELECT ${SELECT_COLS} FROM conversation c
         WHERE c.account_id = ? AND c.role = ? AND c.text = ? AND COALESCE(c.memory_excluded, 0) = 0
           AND (
             c.turn_key IS NULL OR c.turn_key = '' OR NOT EXISTS (
               SELECT 1 FROM feedback_arm_ledger f
               WHERE f.account_id = c.account_id AND ${SQL_IS_REAL_FEEDBACK_CLAIM_F} AND f.claimed_turn_key = c.turn_key
             )
           )
         ORDER BY c.ts DESC, c.rowid DESC LIMIT 1`,
      )
      .get(accountId, role, t) as ConversationRow | undefined;
    return toConversationItem(row);
  }

  /**
   * R2 证据链：按原话反查最近一条同账号同角色消息的 id（worker 传来的历史无 id，抽取窗口里的旧消息靠它定位）。
   * 只看最近 limit 条；找不到返回 null（条目 source_msg_id 留空，不阻断）。
   */
  findRecentIdByText(accountId: string, role: ConversationRole, text: string, limit = 60): string | null {
    const t = text.trim();
    if (!accountId || !t) return null;
    const row = this.db
      .prepare(
        `SELECT c.id FROM conversation c
         WHERE c.account_id = ? AND c.role = ? AND c.text = ?
           AND (
             c.turn_key IS NULL OR c.turn_key = '' OR NOT EXISTS (
               SELECT 1 FROM feedback_arm_ledger f
               WHERE f.account_id = c.account_id AND ${SQL_IS_REAL_FEEDBACK_CLAIM_F} AND f.claimed_turn_key = c.turn_key
             )
           )
         ORDER BY c.ts DESC, c.rowid DESC LIMIT 1`,
      )
      .get(accountId, role, t) as { id: string } | undefined;
    if (row) return row.id;
    void limit;
    return null;
  }

  statsByAccount(): Record<string, { count: number; tokens: number }> {
    const rows = this.db
      .prepare(
        `SELECT c.account_id, COUNT(*) AS count, COALESCE(SUM(c.tokens), 0) AS tokens
         FROM conversation c
         WHERE c.account_id IS NOT NULL
           AND (
             c.turn_key IS NULL OR c.turn_key = '' OR NOT EXISTS (
               SELECT 1 FROM feedback_arm_ledger f
               WHERE f.account_id = c.account_id AND ${SQL_IS_REAL_FEEDBACK_CLAIM_F} AND f.claimed_turn_key = c.turn_key
             )
           )
         GROUP BY c.account_id`,
      )
      .all() as Array<{ account_id: string; count: number; tokens: number }>;
    const out: Record<string, { count: number; tokens: number }> = {};
    for (const r of rows) out[r.account_id] = { count: Number(r.count), tokens: Number(r.tokens) };
    return out;
  }
}

export const conversationStore = new ConversationStore();
