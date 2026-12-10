import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export const PRIVACY_BOUNDARIES = {
  cloudSpeechBoundary: '现用云端 ASR/TTS 与上游对话模型链路会在外部服务侧处理语音或文本；关闭外部搜索仅阻断私人 Brain 的外部资料检索出口，不会关闭云端 ASR/TTS。',
  unverifiedRetention: [
    '已生成的离线或 NAS 历史备份快照（需按备份策略单独清理）',
    '第三方云端语音（ASR/TTS）与上游模型供应商的服务端留存或日志',
  ],
  temporaryRetentionNotice: '当前为临时谈话：对话仅保留在本次会话内存以便当通接话，不写入原话存储、长期记忆、成长账本或正文诊断。',
} as const;

export type PrivacyCommand =
  | {op:'temp_start'; explainRetention?: true}
  | {op:'temp_stop'}
  | {op:'search_block'}
  | {op:'search_allow'}
  | {op:'status'}
  | {op:'delete_last_preview'}
  | {op:'delete_last_confirm'}
  | {op:'delete_last_cancel'};

export type TempTurn = {role:'user'|'assistant'; content:string; at:number};

export class TemporarySessionStore {
  private readonly tempRooms = new Set<string>();
  private readonly searchBlockedRooms = new Set<string>();
  private readonly tempTurns = new Map<string, {turns:TempTurn[]; updatedAt:number}>();
  private readonly pendingDelete = new Map<string, {turnId:string; expiresAt:number}>();

  isTemporary(room:string): boolean {
    return this.tempRooms.has(room);
  }

  setTemporary(room:string, enabled:boolean): void {
    if (enabled) {
      this.tempRooms.add(room);
    } else {
      this.tempRooms.delete(room);
      this.tempTurns.delete(room);
    }
  }

  isExternalSearchBlocked(room:string): boolean {
    return this.searchBlockedRooms.has(room);
  }

  setExternalSearchBlocked(room:string, blocked:boolean): void {
    if (blocked) this.searchBlockedRooms.add(room);
    else this.searchBlockedRooms.delete(room);
  }

  appendTempTurn(room:string, userText:string, assistantText:string, now=Date.now()): void {
    this.prune(now);
    const existing = this.tempTurns.get(room)?.turns ?? [];
    existing.push({role:'user', content:userText, at:now}, {role:'assistant', content:assistantText, at:now});
    if (existing.length > 40) existing.splice(0, existing.length - 40);
    this.tempTurns.delete(room);
    if (this.tempTurns.size >= 64) this.tempTurns.delete(this.tempTurns.keys().next().value!);
    this.tempTurns.set(room, {turns:existing, updatedAt:now});
  }

  getTempHistory(room:string, now=Date.now()): {role:'user'|'assistant'; content:string}[] {
    this.prune(now);
    const entry = this.tempTurns.get(room);
    if (!entry) return [];
    return entry.turns.map(({role, content}) => ({role, content}));
  }

  setPendingDelete(room:string, turnId:string, now=Date.now()): void {
    this.pendingDelete.set(room, {turnId, expiresAt: now + 5 * 60_000});
  }

  consumePendingDelete(room:string, now=Date.now()): string | undefined {
    const entry = this.pendingDelete.get(room);
    this.pendingDelete.delete(room);
    if (!entry || entry.expiresAt < now) return undefined;
    return entry.turnId;
  }

  hasPendingDelete(room:string, now=Date.now()): boolean {
    const entry = this.pendingDelete.get(room);
    if (!entry) return false;
    if (entry.expiresAt < now) { this.pendingDelete.delete(room); return false; }
    return true;
  }

  clearRoom(room:string): void {
    this.tempRooms.delete(room);
    this.searchBlockedRooms.delete(room);
    this.tempTurns.delete(room);
    this.pendingDelete.delete(room);
  }

  private prune(now:number): void {
    const ttl = 30 * 60_000;
    for (const [room, entry] of this.tempTurns) {
      if (now - entry.updatedAt > ttl) this.tempTurns.delete(room);
    }
  }
}

export function parsePrivacyCommand(input:string, hasPendingDelete=false): PrivacyCommand | undefined {
  const t = input.normalize('NFKC').trim().replace(/^(?:小可[,，、\s]*)?/u, '').replace(/[。！!？?]+$/u, '').trim();
  if (!t || t.length > 120) return;
  if (hasPendingDelete) {
    if (/^(?:确认删除(?:刚才那段原话|刚才那轮对话)?|确认|是的，删除|删吧)$/u.test(t)) return {op:'delete_last_confirm'};
    if (/^(?:取消删除|别删了|不删了|取消|算了)$/u.test(t)) return {op:'delete_last_cancel'};
  }
  // ASR can insert punctuation between clauses or omit it entirely. Keep quotes and all words.
  const compact = t.replace(/[\s.,，。；;、]+/gu, '');
  const question = /我还能在后台(?:看见|看到)什么$/u;
  const request = compact.replace(question, '');
  const imperative = /^(?:请(?:你)?|帮我)?(?:进入|开启|打开|切换到?)临时(?:谈话|对话|聊天|模式)$/u;
  const scopedMode = /^(?:这次|这一次|本次|这通|本通|这一通|这段|这一段|接下来这通|接下来这段)(?:通话|谈话|对话|聊天)?(?:是临时(?:谈话|对话|聊天|模式)|只是演练|是演练|开启临时)(?:请?(?:不要|别|不)(?:保存|记录|记))?$/u;
  const scopedOptOut = /^(?:这通|这一通|本通|这一段|接下来这通|接下来这段|(?:这次|本次|这段)(?:谈话|对话|通话|聊天))(?:请?(?:不要|别|不)(?:保存|记录|记)){1,2}$/u;
  const explainRetention = request !== compact;
  // A bare question about the current mode does not change it.
  const askingAboutMode = /[?？]$/u.test(input.trim()) && !explainRetention && /是临时(?:谈话|对话|聊天|模式)$/u.test(request);
  if (imperative.test(request) || (scopedMode.test(request) && !askingAboutMode) || scopedOptOut.test(request)) {
    return explainRetention ? {op:'temp_start', explainRetention:true} : {op:'temp_start'};
  }
  if (/^(?:请(?:你)?|帮我)?(?:结束|退出|关闭|取消)临时(?:谈话|对话|聊天|模式)$|^恢复正常(?:记录|存储|保存)$/u.test(t)) {
    return {op:'temp_stop'};
  }
  if (/^(?:请(?:你)?|帮我)?(?:关闭|禁止|停用|暂停)(?:外部搜索|外搜|联网搜索)$|^接下来(?:这一段|这段|这通)?(?:别|不要|不准)(?:拿去)?(?:搜|联网搜|搜索|外搜)$/u.test(t)) {
    return {op:'search_block'};
  }
  if (/^(?:请(?:你)?|帮我)?(?:恢复|打开|开启|允许)(?:外部搜索|外搜|联网搜索)$/u.test(t)) {
    return {op:'search_allow'};
  }
  if (/^(?:预览)?(?:删掉|删除|清理)(?:刚才|上一轮|上一段)(?:那段|这段|那个)?(?:原话|对话|记录)$/u.test(t)) {
    return {op:'delete_last_preview'};
  }
  if (/^确认(?:删掉|删除|清理)(?:刚才|上一轮|上一段)(?:那段|这段|那个)?(?:原话|对话|记录)$/u.test(t)) {
    return {op:'delete_last_confirm'};
  }
  if (/^(?:我还能在后台看见什么|现在(?:的)?保存范围是什么|临时(?:谈话|对话)(?:会)?保存什么|现在保存什么)$/u.test(t)) {
    return {op:'status'};
  }
  return undefined;
}

export type TurnMessage = {id:string; role:string; text:string; at:number; session:string};
export type TurnDeletePreview = {
  turn: {
    session: string;
    user: TurnMessage | null;
    reply: TurnMessage | null;
    messageIds: string[];
  };
  derived: {
    facts: {kind:string; topic:string; value:string; sourceMsgId:string}[];
    memoryItems: {id:string; type:string; content:string; sourceMsgId:string}[];
    interests: {value:string; sourceMsgId:string}[];
    growthEvents: {id:string; module:string; dimension:string; rule:string}[];
    styleExamples: {id:string; childSaid:string; xiaokeDid:string}[];
    recallReceipts: number;
    traceReceipts: number;
  };
  diagnostics: {
    extractionLogs: number;
    toolResults: number;
    searchTasks: number;
  };
  boundaries: typeof PRIVACY_BOUNDARIES;
};

export type TurnDeleteReceipt = {
  deleted: {
    messages: number;
    facts: number;
    memoryItems: number;
    interests: number;
    growthEvents: number;
    styleExamples: number;
    recallReceipts: number;
    traceReceipts: number;
    extractionLogs: number;
    toolResults: number;
    searchTasks: number;
  };
  turn: TurnDeletePreview['turn'];
  boundaries: typeof PRIVACY_BOUNDARIES;
};

type Interest = {value:string; source_msg_id?:string; [key:string]:unknown};

export class TurnDeletionService {
  private readonly db: DatabaseSync;
  private readonly searchDb: DatabaseSync;
  private readonly owner: string;

  constructor(dataDir: string, owner: string) {
    this.owner = owner;
    this.db = new DatabaseSync(join(dataDir, 'profile.sqlite'));
    this.db.exec('PRAGMA busy_timeout=3000');
    this.db.prepare('ATTACH DATABASE ? AS dialogs').run(join(dataDir, 'conversations.sqlite'));
    this.searchDb = new DatabaseSync(join(dataDir, 'search.sqlite'));
    this.searchDb.exec('PRAGMA busy_timeout=3000');
  }

  close(): void {
    this.db.close();
    this.searchDb.close();
  }

  private tableExists(db: DatabaseSync, name: string, schema?: string): boolean {
    const target = schema ? `${schema}.sqlite_master` : 'sqlite_master';
    return !!db.prepare(`SELECT 1 FROM ${target} WHERE type='table' AND name=?`).get(name);
  }

  latestDeletableTurnId(room: string): string | undefined {
    const row = this.db.prepare(`SELECT id FROM dialogs.conversation
      WHERE account_id=? AND session_id=? AND role='user'
      ORDER BY ts DESC, rowid DESC LIMIT 1`).get(this.owner, room) as {id:string} | undefined;
    return row?.id;
  }

  private resolveTurn(turnId: string): TurnDeletePreview['turn'] | null {
    const target = this.db.prepare(`SELECT id,session_id,role,text,ts,rowid AS seq
      FROM dialogs.conversation WHERE account_id=? AND id=?`).get(this.owner, turnId) as
      {id:string; session_id:string; role:string; text:string; ts:number; seq:number} | undefined;
    if (!target) return null;

    let userRow: {id:string; session_id:string; role:string; text:string; ts:number} | undefined;
    let replyRow: {id:string; session_id:string; role:string; text:string; ts:number} | undefined;

    if (this.tableExists(this.db, 'personal_turn_trace')) {
      const trace = this.db.prepare(`SELECT user_id,reply_id FROM personal_turn_trace
        WHERE account_id=? AND session_id=? AND (user_id=? OR reply_id=?) LIMIT 1`)
        .get(this.owner, target.session_id, turnId, turnId) as {user_id:string; reply_id:string} | undefined;
      if (trace) {
        userRow = this.db.prepare('SELECT id,session_id,role,text,ts FROM dialogs.conversation WHERE account_id=? AND id=?')
          .get(this.owner, trace.user_id) as typeof userRow;
        replyRow = this.db.prepare('SELECT id,session_id,role,text,ts FROM dialogs.conversation WHERE account_id=? AND id=?')
          .get(this.owner, trace.reply_id) as typeof replyRow;
      }
    }

    if (!userRow && !replyRow) {
      if (target.role === 'user') {
        userRow = target;
        replyRow = this.db.prepare(`SELECT id,session_id,role,text,ts FROM dialogs.conversation
          WHERE account_id=? AND session_id=? AND role='assistant' AND rowid>? ORDER BY rowid ASC LIMIT 1`)
          .get(this.owner, target.session_id, target.seq) as typeof replyRow;
      } else {
        replyRow = target;
        userRow = this.db.prepare(`SELECT id,session_id,role,text,ts FROM dialogs.conversation
          WHERE account_id=? AND session_id=? AND role='user' AND rowid<? ORDER BY rowid DESC LIMIT 1`)
          .get(this.owner, target.session_id, target.seq) as typeof userRow;
      }
    }

    const toMsg = (r?: typeof userRow): TurnMessage | null =>
      r ? {id:r.id, role:r.role, text:r.text, at:Number(r.ts), session:r.session_id} : null;
    const user = toMsg(userRow);
    const reply = toMsg(replyRow);
    const messageIds = [...new Set([user?.id, reply?.id].filter((x): x is string => !!x))];
    return {session: target.session_id, user, reply, messageIds};
  }

  private matchingTaskIds(turn: TurnDeletePreview['turn']): string[] {
    if (!this.tableExists(this.searchDb, 'tasks')) return [];
    const times = [turn.user?.at, turn.reply?.at].filter((x): x is number => typeof x === 'number');
    if (!times.length) return [];
    const minTs = Math.min(...times) - 2_000;
    const maxTs = Math.max(...times) + 2_000;
    const rows = this.searchDb.prepare(`SELECT id FROM tasks WHERE subject=? AND session=? AND created BETWEEN ? AND ?`)
      .all(this.owner, turn.session, minTs, maxTs) as {id:string}[];
    return rows.map(r => r.id);
  }

  preview(turnId: string, redact: (v:unknown, max?:number) => string = (v) => String(v ?? '')): TurnDeletePreview | null {
    const turn = this.resolveTurn(turnId);
    if (!turn || !turn.messageIds.length) return null;
    const ph = turn.messageIds.map(() => '?').join(',');

    const facts = this.tableExists(this.db, 'personal_memory_fact')
      ? (this.db.prepare(`SELECT kind,topic,value,source_msg_id FROM personal_memory_fact WHERE account_id=? AND source_msg_id IN (${ph})`)
        .all(this.owner, ...turn.messageIds) as {kind:string; topic:string; value:string; source_msg_id:string}[])
        .map(f => ({kind:f.kind, topic:redact(f.topic, 80), value:redact(f.value, 80), sourceMsgId:f.source_msg_id}))
      : [];

    const memoryItems = this.tableExists(this.db, 'memory_item')
      ? (this.db.prepare(`SELECT id,type,content,source_msg_id FROM memory_item WHERE account_id=? AND source_msg_id IN (${ph})`)
        .all(this.owner, ...turn.messageIds) as {id:string; type:string; content:string; source_msg_id:string}[])
        .map(m => ({id:m.id, type:m.type, content:redact(m.content, 120), sourceMsgId:m.source_msg_id}))
      : [];

    const interests: {value:string; sourceMsgId:string}[] = [];
    if (this.tableExists(this.db, 'family_member')) {
      const profile = this.db.prepare('SELECT interests FROM family_member WHERE account_id=?').get(this.owner) as {interests?:string} | undefined;
      if (profile?.interests) {
        const msgSet = new Set(turn.messageIds);
        for (const item of JSON.parse(profile.interests) as Interest[]) {
          if (item.source_msg_id && msgSet.has(item.source_msg_id)) {
            interests.push({value: redact(item.value, 60), sourceMsgId: item.source_msg_id});
          }
        }
      }
    }

    const growthEvents = this.tableExists(this.db, 'growth_event')
      ? (this.db.prepare(`SELECT id,module,dimension,rule FROM growth_event WHERE account_id=? AND (reply_msg_id IN (${ph}) OR feedback_msg_id IN (${ph}))`)
        .all(this.owner, ...turn.messageIds, ...turn.messageIds) as {id:string; module:string; dimension:string; rule:string}[])
      : [];

    const styleExamples = growthEvents.length && this.tableExists(this.db, 'style_pool')
      ? (this.db.prepare(`SELECT id,child_said,xiaoke_did FROM style_pool WHERE account_id=? AND id IN (${growthEvents.map(() => '?').join(',')})`)
        .all(this.owner, ...growthEvents.map(g => g.id)) as {id:string; child_said:string; xiaoke_did:string}[])
        .map(s => ({id:s.id, childSaid:redact(s.child_said, 80), xiaokeDid:redact(s.xiaoke_did, 80)}))
      : [];

    const recallReceipts = this.tableExists(this.db, 'personal_turn_recall')
      ? Number(this.db.prepare(`SELECT COUNT(*) AS n FROM personal_turn_recall WHERE account_id=? AND reply_msg_id IN (${ph})`)
        .get(this.owner, ...turn.messageIds)?.n ?? 0)
      : 0;

    const traceReceipts = this.tableExists(this.db, 'personal_turn_trace')
      ? Number(this.db.prepare(`SELECT COUNT(*) AS n FROM personal_turn_trace WHERE account_id=? AND (reply_id IN (${ph}) OR user_id IN (${ph}))`)
        .get(this.owner, ...turn.messageIds, ...turn.messageIds)?.n ?? 0)
      : 0;

    const extractionLogs = this.tableExists(this.db, 'extraction_log')
      ? Number(this.db.prepare(`SELECT COUNT(*) AS n FROM extraction_log WHERE account_id=? AND source_msg_id IN (${ph})`)
        .get(this.owner, ...turn.messageIds)?.n ?? 0)
      : 0;

    const toolResults = this.tableExists(this.searchDb, 'personal_tool_result')
      ? Number(this.searchDb.prepare(`SELECT COUNT(*) AS n FROM personal_tool_result WHERE account_id=? AND reply_id IN (${ph})`)
        .get(this.owner, ...turn.messageIds)?.n ?? 0)
      : 0;

    const searchTasks = this.matchingTaskIds(turn).length;

    return {
      turn: {
        session: turn.session,
        user: turn.user ? {...turn.user, text: redact(turn.user.text, 500)} : null,
        reply: turn.reply ? {...turn.reply, text: redact(turn.reply.text, 500)} : null,
        messageIds: turn.messageIds,
      },
      derived: {facts, memoryItems, interests, growthEvents, styleExamples, recallReceipts, traceReceipts},
      diagnostics: {extractionLogs, toolResults, searchTasks},
      boundaries: PRIVACY_BOUNDARIES,
    };
  }

  deleteTurn(turnId: string): TurnDeleteReceipt | null {
    const turn = this.resolveTurn(turnId);
    if (!turn || !turn.messageIds.length) return null;
    const ph = turn.messageIds.map(() => '?').join(',');
    const msgSet = new Set(turn.messageIds);
    const now = Date.now();
    const deleted = {
      messages: 0,
      facts: 0,
      memoryItems: 0,
      interests: 0,
      growthEvents: 0,
      styleExamples: 0,
      recallReceipts: 0,
      traceReceipts: 0,
      extractionLogs: 0,
      toolResults: 0,
      searchTasks: 0,
    };

    const taskIds = this.matchingTaskIds(turn);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const deletedFacts = this.tableExists(this.db, 'personal_memory_fact')
        ? (this.db.prepare(`SELECT kind,topic,value FROM personal_memory_fact WHERE account_id=? AND source_msg_id IN (${ph})`)
          .all(this.owner, ...turn.messageIds) as {kind:string; topic:string; value:string}[])
        : [];
      for (const f of deletedFacts) {
        this.db.prepare('DELETE FROM personal_memory_fact WHERE account_id=? AND kind=? AND topic=?').run(this.owner, f.kind, f.topic);
        if (this.tableExists(this.db, 'personal_memory_fact_meta')) {
          this.db.prepare('DELETE FROM personal_memory_fact_meta WHERE account_id=? AND kind=? AND topic=?').run(this.owner, f.kind, f.topic);
        }
        if (this.tableExists(this.db, 'personal_fact_tombstone')) {
          this.db.prepare('INSERT INTO personal_fact_tombstone(id,account_id,kind,topic,value_text,revoked_at,reason) VALUES(?,?,?,?,?,?,?)')
            .run(randomUUID(), this.owner, f.kind, f.topic, f.value, now, 'turn_delete');
        }
        if (f.kind === 'name' && this.tableExists(this.db, 'family_member')) {
          this.db.prepare("UPDATE family_member SET nickname='',preferred_address='',updated_at=? WHERE account_id=? AND (nickname=? OR preferred_address=?)")
            .run(now, this.owner, f.value, f.value);
        }
        deleted.facts++;
      }

      if (this.tableExists(this.db, 'memory_item')) {
        const items = this.db.prepare(`SELECT id,type,content FROM memory_item WHERE account_id=? AND source_msg_id IN (${ph})`)
          .all(this.owner, ...turn.messageIds) as {id:string; type:string; content:string}[];
        for (const it of items) {
          this.db.prepare('DELETE FROM memory_item WHERE id=? AND account_id=?').run(it.id, this.owner);
          if (this.tableExists(this.db, 'personal_fact_tombstone')) {
            this.db.prepare('INSERT INTO personal_fact_tombstone(id,account_id,kind,topic,value_text,revoked_at,reason) VALUES(?,?,?,?,?,?,?)')
              .run(randomUUID(), this.owner, it.type, it.content, it.content, now, 'turn_delete');
          }
          deleted.memoryItems++;
        }
      }

      if (this.tableExists(this.db, 'family_member')) {
        const profile = this.db.prepare('SELECT interests FROM family_member WHERE account_id=?').get(this.owner) as {interests?:string} | undefined;
        if (profile?.interests) {
          const all = JSON.parse(profile.interests) as Interest[];
          const keep = all.filter(i => !(i.source_msg_id && msgSet.has(i.source_msg_id)));
          if (keep.length !== all.length) {
            deleted.interests = all.length - keep.length;
            this.db.prepare('UPDATE family_member SET interests=?,updated_at=? WHERE account_id=?')
              .run(JSON.stringify(keep), now, this.owner);
          }
        }
      }

      if (this.tableExists(this.db, 'growth_event')) {
        const events = this.db.prepare(`SELECT id,rule,dimension,from_val,to_val FROM growth_event
          WHERE account_id=? AND (reply_msg_id IN (${ph}) OR feedback_msg_id IN (${ph}))`)
          .all(this.owner, ...turn.messageIds, ...turn.messageIds) as {id:string; rule:string; dimension:string; from_val:string; to_val:string}[];
        for (const ev of events) {
          if (this.tableExists(this.db, 'style_pool')) {
            const s = this.db.prepare('DELETE FROM style_pool WHERE account_id=? AND id=?').run(this.owner, ev.id);
            deleted.styleExamples += Number(s.changes);
          }
          if (this.tableExists(this.db, 'personal_growth_revoke')) {
            this.db.prepare('DELETE FROM personal_growth_revoke WHERE account_id=? AND event_id=?').run(this.owner, ev.id);
          }
          if (ev.rule === 'explicit_story_feedback' && this.tableExists(this.db, 'trait_state')) {
            const cur = this.db.prepare('SELECT storytelling FROM trait_state WHERE account_id=?').get(this.owner) as {storytelling?:number} | undefined;
            if (cur && Math.abs(Number(cur.storytelling) - Number(ev.to_val)) < 1e-8) {
              this.db.prepare('UPDATE trait_state SET storytelling=?,updated_at=? WHERE account_id=?')
                .run(Number(ev.from_val), now, this.owner);
            }
          }
          this.db.prepare('DELETE FROM growth_event WHERE account_id=? AND id=?').run(this.owner, ev.id);
          deleted.growthEvents++;
        }
      }

      if (this.tableExists(this.db, 'personal_turn_recall')) {
        // Mask downstream replies whose recall receipt cited the deleted source message.
        if (this.tableExists(this.db, 'personal_history_mask') && this.tableExists(this.db, 'personal_whitebox_retired')) {
          const cited = this.db.prepare('SELECT reply_msg_id,source_ids FROM personal_turn_recall WHERE account_id=?').all(this.owner) as {reply_msg_id:string; source_ids:string}[];
          for (const row of cited) {
            let sources: string[] = [];
            try { sources = JSON.parse(row.source_ids) as string[]; } catch { /* ignore */ }
            if (sources.some(sid => msgSet.has(sid))) {
              this.db.prepare('INSERT OR IGNORE INTO personal_history_mask VALUES(?,?)').run(this.owner, row.reply_msg_id);
              this.db.prepare('INSERT OR IGNORE INTO personal_whitebox_retired VALUES(?,?)').run(this.owner, row.reply_msg_id);
            }
          }
        }
        const r = this.db.prepare(`DELETE FROM personal_turn_recall WHERE account_id=? AND reply_msg_id IN (${ph})`).run(this.owner, ...turn.messageIds);
        deleted.recallReceipts = Number(r.changes);
      }

      if (this.tableExists(this.db, 'personal_turn_trace')) {
        const r = this.db.prepare(`DELETE FROM personal_turn_trace WHERE account_id=? AND (reply_id IN (${ph}) OR user_id IN (${ph}))`)
          .run(this.owner, ...turn.messageIds, ...turn.messageIds);
        deleted.traceReceipts = Number(r.changes);
      }

      if (this.tableExists(this.db, 'personal_memory_idempotency')) {
        this.db.prepare(`DELETE FROM personal_memory_idempotency WHERE account_id=? AND reply_id IN (${ph})`).run(this.owner, ...turn.messageIds);
      }

      if (this.tableExists(this.db, 'extraction_log')) {
        const r = this.db.prepare(`DELETE FROM extraction_log WHERE account_id=? AND source_msg_id IN (${ph})`).run(this.owner, ...turn.messageIds);
        deleted.extractionLogs = Number(r.changes);
      }

      if (this.tableExists(this.db, 'relation_state')) {
        const terms = [turn.user?.text, ...deletedFacts.map(f => f.value)].filter((s): s is string => !!s && s.length > 1);
        for (const term of terms) {
          this.db.prepare("UPDATE relation_state SET self_narrative='' WHERE account_id=? AND instr(self_narrative,?)>0").run(this.owner, term);
        }
      }

      if (this.tableExists(this.db, 'personal_history_mask')) {
        for (const id of turn.messageIds) this.db.prepare('INSERT OR IGNORE INTO personal_history_mask VALUES(?,?)').run(this.owner, id);
      }
      if (this.tableExists(this.db, 'personal_whitebox_retired')) {
        for (const id of turn.messageIds) this.db.prepare('INSERT OR IGNORE INTO personal_whitebox_retired VALUES(?,?)').run(this.owner, id);
      }
      if (this.tableExists(this.db, 'personal_memory_boundary')) {
        const prevCut = Number(this.db.prepare('SELECT cut FROM personal_memory_boundary WHERE account_id=?').get(this.owner)?.cut ?? 0);
        const cut = Math.max(now, prevCut + 1);
        this.db.prepare(`INSERT INTO personal_memory_boundary(account_id,cut) VALUES(?,?)
          ON CONFLICT(account_id) DO UPDATE SET cut=excluded.cut`).run(this.owner, cut);
      }

      // Delete original turn messages from conversations.sqlite in the same atomic transaction.
      const msgRes = this.db.prepare(`DELETE FROM dialogs.conversation WHERE account_id=? AND id IN (${ph})`).run(this.owner, ...turn.messageIds);
      deleted.messages = Number(msgRes.changes);

      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }

    this.searchDb.exec('BEGIN IMMEDIATE');
    try {
      if (this.tableExists(this.searchDb, 'personal_tool_result')) {
        const r = this.searchDb.prepare(`DELETE FROM personal_tool_result WHERE account_id=? AND reply_id IN (${ph})`)
          .run(this.owner, ...turn.messageIds);
        deleted.toolResults = Number(r.changes);
      }
      if (taskIds.length && this.tableExists(this.searchDb, 'tasks')) {
        const tph = taskIds.map(() => '?').join(',');
        const r = this.searchDb.prepare(`DELETE FROM tasks WHERE subject=? AND id IN (${tph})`).run(this.owner, ...taskIds);
        deleted.searchTasks = Number(r.changes);
      }
      this.searchDb.exec('COMMIT');
    } catch (e) {
      this.searchDb.exec('ROLLBACK');
      throw e;
    }

    return {deleted, turn, boundaries: PRIVACY_BOUNDARIES};
  }
}
