import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export const PRIVACY_BOUNDARIES = {
  cloudSpeechBoundary: '如使用云端语音识别或合成（ASR/TTS），相应服务会处理音频或文本。调用上游对话模型时也会发送文本。关闭外部搜索只阻止资料检索。',
  unverifiedRetention: [
    '既有离线或 NAS 备份不会随本次删除更新，未核验其中的正文。',
    '云端语音（ASR/TTS）及上游对话模型供应商的留存或日志无法由本机核验。',
  ],
  temporaryRetentionNotice: '当前为临时谈话。私人大脑只在本次会话内存中保留上下文，不写入原话存储、长期记忆、成长账本或正文诊断。',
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
  private readonly pendingDelete = new Map<string, {turnId:string; fingerprint:string; expiresAt:number}>();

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

  setPendingDelete(room:string, turnId:string, fingerprint:string, now=Date.now()): void {
    this.pendingDelete.set(room, {turnId, fingerprint, expiresAt: now + 5 * 60_000});
  }

  consumePendingDelete(room:string, now=Date.now()) {
    const entry = this.pendingDelete.get(room);
    this.pendingDelete.delete(room);
    if (!entry || entry.expiresAt < now) return undefined;
    return entry;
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
  if (/^(?:预览)?(?:删掉|删除|清理)(?:刚才|上一轮|上一段)(?:那段|这段|那轮|这轮|那个)?(?:原话|对话|记录)$/u.test(t)) {
    return {op:'delete_last_preview'};
  }
  if (/^确认(?:删掉|删除|清理)(?:刚才|上一轮|上一段)(?:那段|这段|那轮|这轮|那个)?(?:原话|对话|记录)$/u.test(t)) {
    return {op:'delete_last_confirm'};
  }
  if (/^(?:我还能在后台看见什么|现在(?:的)?保存范围是什么|临时(?:谈话|对话)(?:会)?保存什么|现在保存什么)$/u.test(t)) {
    return {op:'status'};
  }
  return undefined;
}

export const deletionFingerprint = (preview:TurnDeletePreview):string=>
  createHash('sha256').update(JSON.stringify(preview)).digest('hex');

export type TurnMessage = {id:string; role:string; text:string; at:number; session:string};
export type TurnDeletePreview = {
  turn: {
    session: string;
    user: TurnMessage | null;
    reply: TurnMessage | null;
    messageIds: string[];
    pairVerified: boolean;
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
  linkedRecords: string;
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
  private readonly sharedDb: boolean;
  private readonly owner: string;

  constructor(dataDir: string, owner: string, sharedDb?: DatabaseSync) {
    this.owner = owner;
    this.sharedDb = Boolean(sharedDb);
    this.db = sharedDb ?? new DatabaseSync(join(dataDir, 'profile.sqlite'));
    this.db.exec('PRAGMA busy_timeout=3000');
    const attached = new Set((this.db.prepare('PRAGMA database_list').all() as {name: string}[]).map(r => r.name));
    if (!attached.has('dialogs')) this.db.prepare('ATTACH DATABASE ? AS dialogs').run(join(dataDir, 'conversations.sqlite'));
    if (!attached.has('searches')) this.db.prepare('ATTACH DATABASE ? AS searches').run(join(dataDir, 'search.sqlite'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS searches.personal_turn_search_task(
      account_id TEXT NOT NULL, session_id TEXT NOT NULL, reply_id TEXT NOT NULL, task_id TEXT NOT NULL,
      PRIMARY KEY(account_id,session_id,reply_id,task_id))`);
  }

  close(): void {
    if (!this.sharedDb) this.db.close();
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
    const readMessage = (id: string) => this.db.prepare(`SELECT id,session_id AS session,role,text,ts AS at
      FROM dialogs.conversation WHERE account_id=? AND id=? AND role IN ('user','assistant')`)
      .get(this.owner, id) as TurnMessage | undefined;
    const target = readMessage(turnId);
    if (!target) return null;
    let user = target.role === 'user' ? target : null;
    let reply = target.role === 'assistant' ? target : null;
    if (this.tableExists(this.db, 'personal_turn_trace')) {
      const pairs = this.db.prepare(`SELECT DISTINCT user_id,reply_id FROM personal_turn_trace
        WHERE account_id=? AND session_id=? AND (user_id=? OR reply_id=?) LIMIT 2`)
        .all(this.owner, target.session, turnId, turnId) as {user_id:string;reply_id:string}[];
      if (pairs.length === 1) {
        const {user_id,reply_id}=pairs[0];
        const shared=this.db.prepare(`SELECT 1 FROM personal_turn_trace WHERE account_id=? AND session_id=?
          AND (user_id=? OR reply_id=?) AND (user_id<>? OR reply_id<>?) LIMIT 1`)
          .get(this.owner,target.session,user_id,reply_id,user_id,reply_id);
        const u = readMessage(user_id), r = readMessage(reply_id);
        if (!shared && u?.role === 'user' && r?.role === 'assistant' && u.session === target.session && r.session === target.session) {
          user = u; reply = r;
        }
      }
    }
    const messageIds = [user?.id,reply?.id].filter((id):id is string=>!!id);
    return {session:target.session,user,reply,messageIds,pairVerified:!!user && !!reply};
  }

  linkSearchTasks(session:string, replyId:string, ids:readonly string[]):void {
    if (!ids.length) return;
    const save=this.db.prepare(`INSERT OR IGNORE INTO searches.personal_turn_search_task(account_id,session_id,reply_id,task_id)
      SELECT subject,session,?,id FROM searches.tasks WHERE subject=? AND session=? AND id=?`);
    for (const id of ids) save.run(replyId,this.owner,session,id);
  }

  private matchingTaskIds(turn: TurnDeletePreview['turn']): string[] {
    if (!turn.reply || !this.tableExists(this.db,'tasks','searches')) return [];
    const rows=this.db.prepare(`SELECT t.id FROM searches.tasks t JOIN searches.personal_turn_search_task l
      ON t.subject=l.account_id AND t.session=l.session_id AND t.id=l.task_id
      WHERE l.account_id=? AND l.session_id=? AND l.reply_id=? AND NOT EXISTS (
        SELECT 1 FROM searches.personal_turn_search_task other WHERE other.account_id=l.account_id
        AND other.session_id=l.session_id AND other.task_id=l.task_id AND other.reply_id<>l.reply_id)`)
      .all(this.owner,turn.session,turn.reply.id) as {id:string}[];
    return rows.map(row=>row.id);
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

    const records = (schema:'main'|'searches',table:string,where:string,args:string[]) =>
      this.tableExists(this.db,table,schema) ? this.db.prepare(
        `SELECT rowid AS id FROM ${schema}.${table} WHERE account_id=? AND (${where}) ORDER BY rowid`)
        .all(this.owner,...args).map(row=>Number(row.id)) : [];
    const recall=records('main','personal_turn_recall',`reply_msg_id IN (${ph})`,turn.messageIds);
    const traces=records('main','personal_turn_trace',`reply_id IN (${ph}) OR user_id IN (${ph})`,[...turn.messageIds,...turn.messageIds]);
    const logs=records('main','extraction_log',`source_msg_id IN (${ph})`,turn.messageIds);
    const tools=records('searches','personal_tool_result',`reply_id IN (${ph})`,turn.messageIds);
    const tasks=this.matchingTaskIds(turn).sort();
    const linkedRecords=createHash('sha256').update(JSON.stringify([recall,traces,logs,tools,tasks])).digest('hex');
    const recallReceipts=recall.length,traceReceipts=traces.length;
    const extractionLogs=logs.length,toolResults=tools.length,searchTasks=tasks.length;
    return {
      turn: {
        session: turn.session,
        user: turn.user ? {...turn.user, text: redact(turn.user.text, 500)} : null,
        reply: turn.reply ? {...turn.reply, text: redact(turn.reply.text, 500)} : null,
        messageIds: turn.messageIds,
        pairVerified: turn.pairVerified,
      },
      linkedRecords,
      derived: {facts, memoryItems, interests, growthEvents, styleExamples, recallReceipts, traceReceipts},
      diagnostics: {extractionLogs, toolResults, searchTasks},
      boundaries: PRIVACY_BOUNDARIES,
    };
  }

  publicPreview(id:string, redact:(v:unknown,max?:number)=>string) {
    this.db.exec('BEGIN');
    try {
      const raw=this.preview(id);
      const visible=raw ? this.preview(id,redact) : null;
      this.db.exec('COMMIT');
      return raw && visible ? {raw,visible} : null;
    } catch (error) {
      this.db.exec('ROLLBACK');throw error;
    }
  }

  deleteTurn(turnId: string, checkPreview?: (current:TurnDeletePreview)=>void): TurnDeleteReceipt | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const turn = this.resolveTurn(turnId);
      if (!turn) { this.db.exec('ROLLBACK'); return null; }
      if (checkPreview) checkPreview(this.preview(turnId)!);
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
      const deletedFacts = this.tableExists(this.db, 'personal_memory_fact')
        ? (this.db.prepare(`SELECT kind,topic,value FROM personal_memory_fact WHERE account_id=? AND source_msg_id IN (${ph})`)
          .all(this.owner, ...turn.messageIds) as {kind:string; topic:string; value:string}[])
        : [];
      for (const f of deletedFacts) {
        this.db.prepare('DELETE FROM personal_memory_fact WHERE account_id=? AND kind=? AND topic=?').run(this.owner, f.kind, f.topic);
        if (this.tableExists(this.db, 'personal_memory_fact_meta')) {
          this.db.prepare('DELETE FROM personal_memory_fact_meta WHERE account_id=? AND kind=? AND topic=?').run(this.owner, f.kind, f.topic);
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

      if (this.tableExists(this.db, 'personal_history_mask')) {
        for (const id of turn.messageIds) this.db.prepare('INSERT OR IGNORE INTO personal_history_mask VALUES(?,?)').run(this.owner, id);
      }
      if (this.tableExists(this.db, 'personal_whitebox_retired')) {
        for (const id of turn.messageIds) this.db.prepare('INSERT OR IGNORE INTO personal_whitebox_retired VALUES(?,?)').run(this.owner, id);
      }
      // Delete original turn messages from conversations.sqlite in the same atomic transaction.
      const msgRes = this.db.prepare(`DELETE FROM dialogs.conversation WHERE account_id=? AND id IN (${ph})`).run(this.owner, ...turn.messageIds);
      deleted.messages = Number(msgRes.changes);

      if (this.tableExists(this.db, 'personal_tool_result', 'searches')) {
        const r = this.db.prepare(`DELETE FROM searches.personal_tool_result WHERE account_id=? AND reply_id IN (${ph})`)
          .run(this.owner, ...turn.messageIds);
        deleted.toolResults = Number(r.changes);
      }
      if (taskIds.length && this.tableExists(this.db, 'tasks', 'searches')) {
        const tph = taskIds.map(() => '?').join(',');
        const r = this.db.prepare(`DELETE FROM searches.tasks WHERE subject=? AND id IN (${tph})`).run(this.owner, ...taskIds);
        deleted.searchTasks = Number(r.changes);
      }
      if (turn.reply) this.db.prepare('DELETE FROM searches.personal_turn_search_task WHERE account_id=? AND session_id=? AND reply_id=?')
        .run(this.owner,turn.session,turn.reply.id);
      this.db.exec('COMMIT');
      return {deleted,turn,boundaries:PRIVACY_BOUNDARIES};
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}
