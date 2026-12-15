import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// ======================== Scenario 21: Dictated Notes & Drafts ========================

export type UncertaintySpan = {
  kind: 'amount' | 'person';
  text: string;
  itemIndex: number;
  reason: string;
};

export type NoteItem = {
  index: number;
  text: string;
  needsConfirmation: boolean;
  uncertainSpans: UncertaintySpan[];
};

export type NoteDraft = {
  id: string;
  sessionId: string;
  title: string;
  items: NoteItem[];
  uncertainties: UncertaintySpan[];
  sourceQuote: string;
  sourceMsgIds: string[];
  status: 'draft' | 'saved' | 'cancelled';
  createdAt: number;
  updatedAt: number;
};

export type SavedNote = {
  id: string;
  draftId: string | null;
  title: string;
  items: NoteItem[];
  uncertainties: UncertaintySpan[];
  sourceQuote: string;
  sourceMsgIds: string[];
  createdAt: number;
  updatedAt: number;
};

const CN_INDEX: Record<string, number> = {一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10};
function parseCnIndex(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) return Number(raw);
  return CN_INDEX[raw];
}

const uncertainAmountPatterns = [
  /(?:大概|大约|好像是?|差不多|估算|约|将近|不到|不超过|不太确定)[^\s，,。；;]{0,6}(?:\d+(?:\.\d+)?|[一二两三四五六七八九十百千万]+)(?:多|几)?(?:块|元|万|千|百)?(?:左右|上下|吧)?/gu,
  /(?:\d+(?:\.\d+)?|[一二两三四五六七八九十百千万]+)(?:块|元|万|千|百)(?:左右|上下|多|出头|吧)/gu,
  /(?:两三|三四|四五|五六|六七|七八|八九|几)(?:百|千|万|十)?(?:块|元)/gu,
];
const uncertainPersonPatterns = [
  /姓[\p{Script=Han}]的(?:那个|那位)?(?:经理|老师|同事|人|先生|女士|同学|主管|医生|老板)?/gu,
  /好像叫[\p{Script=Han}]{1,4}/gu,
  /(?:忘了|记不清)叫什么(?:来着)?/gu,
  /那个叫[\p{Script=Han}]{1,3}(?:还是[\p{Script=Han}]{1,3})?/gu,
  /某个[\p{Script=Han}]{1,4}/gu,
];

export function analyzeNoteItems(rawItems: string[]): {items: NoteItem[]; uncertainties: UncertaintySpan[]} {
  const uncertainties: UncertaintySpan[] = [];
  const items: NoteItem[] = rawItems.map((raw, idx) => {
    const text = raw.trim().replace(/^[一二三四五六七八九十\d]+[、.．)\s]+/u, '').replace(/^第[一二三四五六七八九十\d]+(?:条|项)?[：:、\s]*/u, '').trim();
    const spans: UncertaintySpan[] = [];
    const seen = new Set<string>();
    const addSpan = (kind: 'amount' | 'person', matchText: string) => {
      const key = kind + ':' + matchText;
      if (seen.has(key)) return;
      seen.add(key);
      const span: UncertaintySpan = {
        kind,
        text: matchText,
        itemIndex: idx + 1,
        reason: kind === 'amount' ? '金额表述含糊，待确认' : '人名表述不确定，待确认',
      };
      spans.push(span);
      uncertainties.push(span);
    };
    for (const re of uncertainAmountPatterns) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) addSpan('amount', m[0]);
    }
    for (const re of uncertainPersonPatterns) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) addSpan('person', m[0]);
    }
    return {index: idx + 1, text, needsConfirmation: spans.length > 0, uncertainSpans: spans};
  }).filter(it => it.text.length > 0);
  // Re-index cleanly
  items.forEach((it, i) => {
    it.index = i + 1;
    it.uncertainSpans.forEach(s => { s.itemIndex = i + 1; });
  });
  return {items, uncertainties};
}

export function extractDictatedItems(sourceText: string, requestedCount?: number): string[] {
  const cleaned = sourceText.normalize('NFKC').trim()
    .replace(/^(?:小可[,，、\s]*)?/u, '')
    .replace(/[。！!]+$/u, '').trim();
  if (!cleaned) return [];
  // Explicit numbered markers first
  const numbered = cleaned.split(/(?=(?:第[一二三四五六七八九十\d]+[条项]?|[一二三四五六七八九十\d]+[、.．]))/u)
    .map(s => s.trim().replace(/^[，,；;。]+|[，,；;。]+$/gu, ''))
    .filter(Boolean);
  if (numbered.length >= 2) {
    return mergeToCount(numbered, requestedCount);
  }
  // Split by semicolons / sentence breaks first
  let parts = cleaned.split(/[；;。\n]+/u).map(s => s.trim()).filter(Boolean);
  if (parts.length < (requestedCount ?? 2)) {
    // Also split on transition commas/connectors
    parts = cleaned.split(/[；;。\n]+|(?:[，,、]\s*(?:还要|还有|另外|然后|再(?:去|把|买|联系|交|给|约)?|以及))|[，,](?=\s*(?:明天|后天|大后天|周[一二三四五六日天]|下周|周末|记得|要去|去|买|联系|交|给|发|约|看|做|准备|付|报销|整理))/u)
      .map(s => s.trim()).filter(Boolean);
  }
  if (parts.length < (requestedCount ?? 2)) {
    parts = cleaned.split(/[，,；;。\n]+/u).map(s => s.trim()).filter(Boolean);
  }
  return mergeToCount(parts, requestedCount);
}

function mergeToCount(parts: string[], requestedCount?: number): string[] {
  if (!requestedCount || parts.length <= requestedCount) return parts;
  const head = parts.slice(0, requestedCount - 1);
  const tail = parts.slice(requestedCount - 1).join('，');
  return [...head, tail];
}

export function formatDraftPreview(draft: NoteDraft): string {
  const lines = draft.items.map(it => {
    const flags = it.uncertainSpans.length
      ? `（待确认：${it.uncertainSpans.map(s => `${s.kind === 'amount' ? '金额' : '人名'}“${s.text}”`).join('、')}）`
      : '';
    return `${it.index}. ${it.text}${flags}`;
  });
  return `已生成${draft.items.length}条备忘草稿：${lines.join('；')}。你可以修改任意一条，说“保存笔记”正式保存，或说“取消保存”放弃草稿。`;
}

export class PersonalNotesStore {
  private readonly db: DatabaseSync;
  private readonly sharedDb: boolean;
  private readonly owner: string;

  constructor(dataDir: string, owner: string, sharedDb?: DatabaseSync) {
    this.owner = owner;
    this.sharedDb = Boolean(sharedDb);
    this.db = sharedDb ?? new DatabaseSync(join(dataDir, 'profile.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS personal_note_draft(
        id TEXT PRIMARY KEY,account_id TEXT NOT NULL,session_id TEXT NOT NULL,title TEXT NOT NULL,
        items_json TEXT NOT NULL,uncertainties_json TEXT NOT NULL,source_quote TEXT NOT NULL,
        source_msg_ids_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft',
        created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS personal_note_draft_room ON personal_note_draft(account_id,session_id,status,updated_at DESC);
      CREATE TABLE IF NOT EXISTS personal_note(
        id TEXT PRIMARY KEY,account_id TEXT NOT NULL,draft_id TEXT,title TEXT NOT NULL,
        items_json TEXT NOT NULL,uncertainties_json TEXT NOT NULL,source_quote TEXT NOT NULL,
        source_msg_ids_json TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS personal_note_acct ON personal_note(account_id,updated_at DESC);`);
  }

  close(): void { if (!this.sharedDb) this.db.close(); }

  private toDraft(r: Record<string, unknown>): NoteDraft {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      title: String(r.title),
      items: JSON.parse(String(r.items_json)) as NoteItem[],
      uncertainties: JSON.parse(String(r.uncertainties_json)) as UncertaintySpan[],
      sourceQuote: String(r.source_quote),
      sourceMsgIds: JSON.parse(String(r.source_msg_ids_json)) as string[],
      status: String(r.status) as NoteDraft['status'],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private toNote(r: Record<string, unknown>): SavedNote {
    return {
      id: String(r.id),
      draftId: r.draft_id ? String(r.draft_id) : null,
      title: String(r.title),
      items: JSON.parse(String(r.items_json)) as NoteItem[],
      uncertainties: JSON.parse(String(r.uncertainties_json)) as UncertaintySpan[],
      sourceQuote: String(r.source_quote),
      sourceMsgIds: JSON.parse(String(r.source_msg_ids_json)) as string[],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  activeDraft(sessionId: string): NoteDraft | undefined {
    const row = this.db.prepare(`SELECT * FROM personal_note_draft
      WHERE account_id=? AND session_id=? AND status='draft' ORDER BY updated_at DESC, rowid DESC LIMIT 1`)
      .get(this.owner, sessionId) as Record<string, unknown> | undefined;
    return row ? this.toDraft(row) : undefined;
  }

  createDraft(sessionId: string, sourceQuote: string, rawItems: string[], sourceMsgIds: string[] = [], title = '口述备忘'): NoteDraft {
    const now = Date.now();
    const {items, uncertainties} = analyzeNoteItems(rawItems);
    const id = 'draft-' + randomUUID();
    this.db.prepare(`INSERT INTO personal_note_draft(id,account_id,session_id,title,items_json,uncertainties_json,source_quote,source_msg_ids_json,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,'draft',?,?)`)
      .run(id, this.owner, sessionId, title, JSON.stringify(items), JSON.stringify(uncertainties), sourceQuote, JSON.stringify(sourceMsgIds), now, now);
    return {id, sessionId, title, items, uncertainties, sourceQuote, sourceMsgIds, status:'draft', createdAt:now, updatedAt:now};
  }

  updateDraftItem(draftId: string, itemIndex: number, newText: string): NoteDraft | null {
    const row = this.db.prepare("SELECT * FROM personal_note_draft WHERE id=? AND account_id=? AND status='draft'")
      .get(draftId, this.owner) as Record<string, unknown> | undefined;
    if (!row) return null;
    const draft = this.toDraft(row);
    if (itemIndex < 1 || itemIndex > draft.items.length) return null;
    const texts = draft.items.map(it => it.text);
    texts[itemIndex - 1] = newText.trim();
    return this.updateDraft(draftId, {items: texts});
  }

  updateDraft(draftId: string, patch: {title?: string; items?: string[]}): NoteDraft | null {
    const row = this.db.prepare("SELECT * FROM personal_note_draft WHERE id=? AND account_id=? AND status='draft'")
      .get(draftId, this.owner) as Record<string, unknown> | undefined;
    if (!row) return null;
    const existing = this.toDraft(row);
    const title = patch.title?.trim() || existing.title;
    const analyzed = patch.items ? analyzeNoteItems(patch.items) : {items: existing.items, uncertainties: existing.uncertainties};
    const now = Date.now();
    this.db.prepare(`UPDATE personal_note_draft SET title=?,items_json=?,uncertainties_json=?,updated_at=? WHERE id=? AND account_id=?`)
      .run(title, JSON.stringify(analyzed.items), JSON.stringify(analyzed.uncertainties), now, draftId, this.owner);
    return {...existing, title, items: analyzed.items, uncertainties: analyzed.uncertainties, updatedAt: now};
  }

  saveDraft(draftId: string): SavedNote | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare("SELECT * FROM personal_note_draft WHERE id=? AND account_id=? AND status='draft'")
        .get(draftId, this.owner) as Record<string, unknown> | undefined;
      if (!row) { this.db.exec('COMMIT'); return null; }
      const draft = this.toDraft(row);
      const now = Date.now();
      const noteId = 'note-' + randomUUID();
      this.db.prepare(`INSERT INTO personal_note(id,account_id,draft_id,title,items_json,uncertainties_json,source_quote,source_msg_ids_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .run(noteId, this.owner, draft.id, draft.title, JSON.stringify(draft.items), JSON.stringify(draft.uncertainties),
          draft.sourceQuote, JSON.stringify(draft.sourceMsgIds), now, now);
      this.db.prepare("UPDATE personal_note_draft SET status='saved',updated_at=? WHERE id=? AND account_id=?").run(now, draftId, this.owner);
      this.db.exec('COMMIT');
      return {
        id: noteId, draftId: draft.id, title: draft.title, items: draft.items, uncertainties: draft.uncertainties,
        sourceQuote: draft.sourceQuote, sourceMsgIds: draft.sourceMsgIds, createdAt: now, updatedAt: now,
      };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  cancelDraft(draftId: string): boolean {
    const res = this.db.prepare("UPDATE personal_note_draft SET status='cancelled',updated_at=? WHERE id=? AND account_id=? AND status='draft'")
      .run(Date.now(), draftId, this.owner);
    return Number(res.changes) > 0;
  }

  listDrafts(status?: NoteDraft['status']): NoteDraft[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM personal_note_draft WHERE account_id=? AND status=? ORDER BY updated_at DESC, rowid DESC').all(this.owner, status)
      : this.db.prepare('SELECT * FROM personal_note_draft WHERE account_id=? ORDER BY updated_at DESC, rowid DESC').all(this.owner);
    return (rows as Record<string, unknown>[]).map(r => this.toDraft(r));
  }

  listNotes(query?: string): SavedNote[] {
    const rows = this.db.prepare('SELECT * FROM personal_note WHERE account_id=? ORDER BY updated_at DESC, rowid DESC').all(this.owner) as Record<string, unknown>[];
    const all = rows.map(r => this.toNote(r));
    const q = query?.trim().toLowerCase();
    if (!q) return all;
    return all.filter(n =>
      n.title.toLowerCase().includes(q)
      || n.sourceQuote.toLowerCase().includes(q)
      || n.items.some(it => it.text.toLowerCase().includes(q)),
    );
  }

  deleteNote(noteId: string): boolean {
    return Number(this.db.prepare('DELETE FROM personal_note WHERE id=? AND account_id=?').run(noteId, this.owner).changes) > 0;
  }

  /**
   * Handle voice commands for Scenario 21 (dictated memo draft -> edit -> save/cancel -> cross-room read).
   * Returns undefined if the utterance is not a note command.
   */
  handleVoice(room: string, input: string, store: boolean, history: readonly {role:string; content:string}[]): {text: string; draftId?: string; noteId?: string; savedNoteId?: string} | undefined {
    const t = input.normalize('NFKC').trim().replace(/^(?:小可[,，、\s]*)?/u, '');
    if (!t || t.length > 600) return;
    const active = this.activeDraft(room);

    // 1. Save / Cancel active draft
    if (active) {
      if (/^(?:请(?:你)?|帮我)?(?:就这样|确认|直接)?(?:保存|存下)(?:这(?:份|条|个))?(?:笔记|备忘|草稿)?[。！!吧呀]*$/u.test(t)) {
        if (!store) return {text: '这次是临时对话，不会保存长期笔记。'};
        let saved: SavedNote | null;
        try {
          saved = this.saveDraft(active.id);
        } catch {
          return {text: '这次没能保存笔记。请先查看已有笔记，再重试。'};
        }
        if (!saved) return {text: '当前没有待保存的备忘草稿。'};
        return {text: `已保存为私人笔记（共${saved.items.length}条），不会计入你的长期偏好。`, noteId: saved.id, savedNoteId: saved.id};
      }
      if (/^(?:请(?:你)?|帮我)?(?:取消|放弃|不用|不要)(?:保存|存了|这份?(?:笔记|备忘|草稿)|了)[。！!吧呀]*$|^算了(?:[,，\s]*(?:不存了|不要保存了|取消保存))?[。！!]*$/u.test(t)) {
        this.cancelDraft(active.id);
        return {text: '已取消这份备忘草稿，没有写入私人笔记。'};
      }
      // Edit item in active draft: “把第一条改成...” / “第2条改为...” / “改一下第二条，改成...”
      const editMatch = /^(?:请(?:你)?|帮我)?(?:把|将)?(?:第([一二三四五六七八九十\d]+)(?:条|项))(?:改成|改为|换成|修改为|改为内容)(.+?)[。！!]*$/u.exec(t)
        ?? /^(?:请(?:你)?|帮我)?(?:改一下|修改)(?:第([一二三四五六七八九十\d]+)(?:条|项))[,，：:\s]*(?:改成|改为|换成|是)?(.+?)[。！!]*$/u.exec(t);
      if (editMatch) {
        const idx = parseCnIndex(editMatch[1]);
        const newText = editMatch[2].trim();
        if (!idx || !newText) return {text: '请说清要修改第几条，以及修改后的内容。'};
        const updated = this.updateDraftItem(active.id, idx, newText);
        if (!updated) return {text: `草稿里只有${active.items.length}条，没有第${idx}条。`};
        return {text: `已修改第${idx}条。` + formatDraftPreview(updated), draftId: updated.id};
      }
    }

    // 2. Create draft from inline dictation or preceding dictated segment
    const inlineMatch = /^(?:请(?:你)?|帮我)?(?:把下面的?|整理成|记(?:成|下|录)?)(?:([一二两三四五六七八九十\d]+)条)?(?:备忘|笔记)(?:草稿)?(?:[,，、\s]*(?:只是备忘|别算成我的偏好|不要算偏好))*[：:，,\s]+(.+)$/u.exec(t);
    const trailingMatch = /^(.+?)[，,。；;\s]+(?:请(?:你)?|帮我)?(?:把(?:刚才)?(?:这|那)段)?(?:整理成|记成|做成|生成)(?:([一二两三四五六七八九十\d]+)条)?(?:备忘|笔记)(?:草稿)?(?:[,，、\s]*(?:只是备忘|别算成我的偏好|不要算成我的偏好|别记成偏好))*[。！!]*$/u.exec(t);
    const refPrevMatch = /^(?:请(?:你)?|帮我)?把(?:我)?(?:刚才|刚刚|上面|上一句)(?:说的)?(?:那段|这段|话)?(?:整理成|记成|做成|生成)(?:([一二两三四五六七八九十\d]+)条)?(?:备忘|笔记)(?:草稿)?(?:[,，、\s]*(?:只是备忘|别算成我的偏好|不要算成我的偏好|别记成偏好))*[。！!]*$/u.test(t);

    if (inlineMatch || trailingMatch || refPrevMatch) {
      if (!store) return {text: '这次是临时对话，不会创建或保存私人笔记草稿。'};
      let sourceQuote = '';
      let requestedCount: number | undefined;
      if (inlineMatch) {
        requestedCount = inlineMatch[1] ? parseCnIndex(inlineMatch[1]) : undefined;
        sourceQuote = inlineMatch[2].trim();
      } else if (trailingMatch && !/^(?:把(?:我)?(?:刚才|刚刚|上面|上一句))/u.test(trailingMatch[1])) {
        requestedCount = trailingMatch[2] ? parseCnIndex(trailingMatch[2]) : undefined;
        sourceQuote = trailingMatch[1].trim();
      } else {
        const countM = /([一二两三四五六七八九十\d]+)条/u.exec(t);
        requestedCount = countM ? parseCnIndex(countM[1]) : undefined;
        const prevUser = [...history].reverse().find(h => h.role === 'user' && h.content.trim().length > 0);
        sourceQuote = prevUser?.content.trim() ?? '';
      }
      if (!sourceQuote) return {text: '我没有看到需要整理成备忘的口述内容，你可以直接说出来。'};
      const items = extractDictatedItems(sourceQuote, requestedCount);
      if (!items.length) return {text: '这段内容暂时无法拆成备忘条目，可以再说一遍。'};
      const draft = this.createDraft(room, sourceQuote, items);
      return {text: formatDraftPreview(draft), draftId: draft.id};
    }

    // 3. Read / Search saved notes across rooms
    const searchNote = /^(?:请(?:你)?|帮我)?(?:查一下|查查|搜一下|搜索|找一下|看看|读一下|念一下)(?:我(?:的)?)?(?:之前(?:的)?)?(?:保存的|记的|存的)?(?:关于(.+?)(?:的)?)?(?:私人)?(?:笔记|备忘)(?:里有什么|内容|吧)?[？?。！!]*$/u.exec(t)
      ?? /^(?:我(?:的)?)?(?:之前(?:的)?)?(?:保存的|记的|存的)(?:关于(.+?)(?:的)?)?(?:私人)?(?:笔记|备忘)(?:是什么|有什么|写了什么)[？?。！!]*$/u.exec(t);
    if (searchNote) {
      if (!store) return {text: '这次是临时对话，我没有读取你的私人笔记。'};
      const keyword = searchNote[1]?.trim();
      const notes = this.listNotes(keyword);
      if (!notes.length) return {text: keyword ? `没有找到关于“${keyword}”的私人笔记。` : '目前还没有已保存的私人笔记。'};
      const latest = notes[0];
      const summary = latest.items.map(it => `${it.index}. ${it.text}`).join('；');
      return {text: `找到${notes.length}份私人笔记，最新一份是：${summary}。`, noteId: latest.id};
    }

    return undefined;
  }
}

// ======================== Scenario 22: Lists, Item CRUD, Disambiguation & Undo ========================

export type ListItem = {
  id: string;
  listId: string;
  text: string;
  checked: boolean;
  position: number;
  status: 'active' | 'deleted';
  createdAt: number;
  updatedAt: number;
};

export type ListOp = {
  id: string;
  listId: string;
  itemId: string;
  op: 'add' | 'replace' | 'delete' | 'check' | 'uncheck';
  beforeText: string | null;
  afterText: string | null;
  beforeStatus: string | null;
  afterStatus: string | null;
  requestId: string | null;
  undoneAt: number | null;
  createdAt: number;
};

export type PersonalList = {
  id: string;
  name: string;
  label: string;
  status: 'active' | 'archived';
  items: ListItem[];
  recentOps: ListOp[];
  createdAt: number;
  updatedAt: number;
};

type DeferredListAction =
  | {type: 'add'; items: string[]; requestId?: string}
  | {type: 'replace'; from: string; to: string; requestId?: string}
  | {type: 'remove'; item: string; requestId?: string}
  | {type: 'read'}
  | {type: 'undo'; before?: string; after?: string; item?: string};

type PendingListChoice = {
  listName: string;
  candidates: {id: string; name: string; label: string; itemCount: number}[];
  deferredAction?: DeferredListAction;
  expiresAt: number;
};

export class PersonalListsStore {
  private readonly db: DatabaseSync;
  private readonly sharedDb: boolean;
  private readonly owner: string;
  private readonly selectedListByRoom = new Map<string, string>();
  private readonly pendingChoiceByRoom = new Map<string, PendingListChoice>();

  constructor(dataDir: string, owner: string, sharedDb?: DatabaseSync) {
    this.owner = owner;
    this.sharedDb = Boolean(sharedDb);
    this.db = sharedDb ?? new DatabaseSync(join(dataDir, 'profile.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS personal_list(
        id TEXT PRIMARY KEY,account_id TEXT NOT NULL,name TEXT NOT NULL,label TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS personal_list_acct ON personal_list(account_id,status,created_at ASC);
      CREATE TABLE IF NOT EXISTS personal_list_item(
        id TEXT PRIMARY KEY,list_id TEXT NOT NULL,account_id TEXT NOT NULL,text TEXT NOT NULL,
        checked INTEGER NOT NULL DEFAULT 0,position INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS personal_list_item_list ON personal_list_item(account_id,list_id,status,position ASC);
      CREATE TABLE IF NOT EXISTS personal_list_op(
        id TEXT PRIMARY KEY,account_id TEXT NOT NULL,list_id TEXT NOT NULL,item_id TEXT NOT NULL,
        op TEXT NOT NULL,before_text TEXT,after_text TEXT,before_status TEXT,after_status TEXT,
        request_id TEXT,undone_at INTEGER,created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS personal_list_op_list ON personal_list_op(account_id,list_id,created_at DESC);
      CREATE TABLE IF NOT EXISTS personal_list_request(
        account_id TEXT NOT NULL,request_id TEXT NOT NULL,list_id TEXT NOT NULL,
        reply_text TEXT NOT NULL,result_json TEXT NOT NULL,created_at INTEGER NOT NULL,
        PRIMARY KEY(account_id,request_id));`);
  }

  close(): void { if (!this.sharedDb) this.db.close(); }

  selectedList(room:string):string|null {
    return this.selectedListByRoom.get(room) ?? null;
  }

  restoreSelectedList(room:string,id:string|null):void {
    if (id && this.getList(id)?.status==='active') this.selectedListByRoom.set(room,id);
    else this.selectedListByRoom.delete(room);
  }

  clearRoomState(room: string): void {
    this.selectedListByRoom.delete(room);
    this.pendingChoiceByRoom.delete(room);
  }

  private getItems(listId: string, includeDeleted = false): ListItem[] {
    const rows = this.db.prepare(`SELECT * FROM personal_list_item WHERE account_id=? AND list_id=? ${includeDeleted ? '' : "AND status='active'"} ORDER BY position ASC, created_at ASC, rowid ASC`)
      .all(this.owner, listId) as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      listId: String(r.list_id),
      text: String(r.text),
      checked: !!r.checked,
      position: Number(r.position),
      status: String(r.status) as ListItem['status'],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  private getOps(listId: string, limit = 30): ListOp[] {
    const rows = this.db.prepare('SELECT * FROM personal_list_op WHERE account_id=? AND list_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(this.owner, listId, limit) as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      listId: String(r.list_id),
      itemId: String(r.item_id),
      op: String(r.op) as ListOp['op'],
      beforeText: r.before_text === null ? null : String(r.before_text),
      afterText: r.after_text === null ? null : String(r.after_text),
      beforeStatus: r.before_status === null ? null : String(r.before_status),
      afterStatus: r.after_status === null ? null : String(r.after_status),
      requestId: r.request_id === null ? null : String(r.request_id),
      undoneAt: r.undone_at === null ? null : Number(r.undone_at),
      createdAt: Number(r.created_at),
    }));
  }

  listAll(): PersonalList[] {
    const rows = this.db.prepare("SELECT * FROM personal_list WHERE account_id=? AND status='active' ORDER BY created_at ASC, rowid ASC")
      .all(this.owner) as Record<string, unknown>[];
    return rows.map(r => {
      const id = String(r.id);
      return {
        id,
        name: String(r.name),
        label: String(r.label),
        status: String(r.status) as PersonalList['status'],
        items: this.getItems(id),
        recentOps: this.getOps(id),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      };
    });
  }

  getList(listId: string): PersonalList | null {
    const r = this.db.prepare("SELECT * FROM personal_list WHERE account_id=? AND id=? AND status='active'").get(this.owner, listId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: listId,
      name: String(r.name),
      label: String(r.label),
      status: String(r.status) as PersonalList['status'],
      items: this.getItems(listId),
      recentOps: this.getOps(listId),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  createList(name: string, label = '', requestId?: string): {list: PersonalList; idempotentReplay: boolean} {
    const cleanName = name.trim();
    if (!cleanName) throw new Error('invalid_list_name');
    const reqId = requestId?.trim() || undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (reqId) {
        const prior = this.db.prepare('SELECT list_id FROM personal_list_request WHERE account_id=? AND request_id=?')
          .get(this.owner, reqId) as {list_id: string} | undefined;
        if (prior) {
          this.db.exec('COMMIT');
          return {list: this.getList(prior.list_id)!, idempotentReplay: true};
        }
      }
      const existingCount = Number(this.db.prepare("SELECT COUNT(*) AS n FROM personal_list WHERE account_id=? AND name=? AND status='active'")
        .get(this.owner, cleanName)?.n ?? 0);
      const assignedLabel = label.trim() || `第${existingCount + 1}份`;
      const id = 'list-' + randomUUID();
      const now = Date.now();
      this.db.prepare("INSERT INTO personal_list(id,account_id,name,label,status,created_at,updated_at) VALUES(?,?,?,?,'active',?,?)")
        .run(id, this.owner, cleanName, assignedLabel, now, now);
      if (reqId) {
        this.db.prepare('INSERT INTO personal_list_request(account_id,request_id,list_id,reply_text,result_json,created_at) VALUES(?,?,?,?,?,?)')
          .run(this.owner, reqId, id, `已创建清单“${cleanName}”（${assignedLabel}）。`, JSON.stringify({listId: id}), now);
      }
      this.db.exec('COMMIT');
      return {list: this.getList(id)!, idempotentReplay: false};
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  addItems(listId: string, itemTexts: string[], requestId?: string): {items: ListItem[]; ops: ListOp[]; replyText: string; idempotentReplay: boolean} {
    const cleaned = itemTexts.map(s => s.trim()).filter(Boolean);
    if (!cleaned.length) throw new Error('empty_items');
    const reqId = requestId?.trim() || undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (reqId) {
        const prior = this.db.prepare('SELECT reply_text,result_json FROM personal_list_request WHERE account_id=? AND request_id=?')
          .get(this.owner, reqId) as {reply_text: string; result_json: string} | undefined;
        if (prior) {
          const parsed = JSON.parse(prior.result_json) as {itemIds: string[]; opIds: string[]};
          const items = this.getItems(listId).filter(i => parsed.itemIds.includes(i.id));
          const ops = this.getOps(listId, 50).filter(o => parsed.opIds.includes(o.id));
          this.db.exec('COMMIT');
          return {items, ops, replyText: prior.reply_text, idempotentReplay: true};
        }
      }
      const list = this.db.prepare("SELECT name,label FROM personal_list WHERE account_id=? AND id=? AND status='active'")
        .get(this.owner, listId) as {name: string; label: string} | undefined;
      if (!list) throw new Error('list_not_found');
      const maxPos = Number(this.db.prepare('SELECT COALESCE(MAX(position),0) AS p FROM personal_list_item WHERE account_id=? AND list_id=?')
        .get(this.owner, listId)?.p ?? 0);
      const now = Date.now();
      const addedItems: ListItem[] = [];
      const addedOps: ListOp[] = [];
      for (const [idx, text] of cleaned.entries()) {
        const itemId = 'item-' + randomUUID();
        const opId = 'op-' + randomUUID();
        const pos = maxPos + idx + 1;
        this.db.prepare("INSERT INTO personal_list_item(id,list_id,account_id,text,checked,position,status,created_at,updated_at) VALUES(?,?,?,?,0,?,'active',?,?)")
          .run(itemId, listId, this.owner, text, pos, now + idx, now + idx);
        this.db.prepare(`INSERT INTO personal_list_op(id,account_id,list_id,item_id,op,before_text,after_text,before_status,after_status,request_id,undone_at,created_at)
          VALUES(?,?,?,?,'add',NULL,?,NULL,'active',?,NULL,?)`)
          .run(opId, this.owner, listId, itemId, text, reqId ?? null, now + idx);
        addedItems.push({id: itemId, listId, text, checked: false, position: pos, status: 'active', createdAt: now + idx, updatedAt: now + idx});
        addedOps.push({id: opId, listId, itemId, op: 'add', beforeText: null, afterText: text, beforeStatus: null, afterStatus: 'active', requestId: reqId ?? null, undoneAt: null, createdAt: now + idx});
      }
      this.db.prepare('UPDATE personal_list SET updated_at=? WHERE account_id=? AND id=?').run(now, this.owner, listId);
      const replyText = `已在“${list.name}”（${list.label}）中添加${cleaned.join('、')}。`;
      if (reqId) {
        this.db.prepare('INSERT INTO personal_list_request(account_id,request_id,list_id,reply_text,result_json,created_at) VALUES(?,?,?,?,?,?)')
          .run(this.owner, reqId, listId, replyText, JSON.stringify({itemIds: addedItems.map(i => i.id), opIds: addedOps.map(o => o.id)}), now);
      }
      this.db.exec('COMMIT');
      return {items: addedItems, ops: addedOps, replyText, idempotentReplay: false};
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  replaceItemById(listId: string, itemId: string, newText: string, requestId?: string): {item: ListItem; op: ListOp; replyText: string; idempotentReplay: boolean} {
    const cleanNew = newText.trim();
    if (!cleanNew) throw new Error('empty_item_text');
    const reqId = requestId?.trim() || undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (reqId) {
        const prior = this.db.prepare('SELECT reply_text,result_json FROM personal_list_request WHERE account_id=? AND request_id=?')
          .get(this.owner, reqId) as {reply_text: string; result_json: string} | undefined;
        if (prior) {
          const parsed = JSON.parse(prior.result_json) as {itemId: string; opId: string};
          const item = this.getItems(listId, true).find(i => i.id === parsed.itemId)!;
          const op = this.getOps(listId, 50).find(o => o.id === parsed.opId)!;
          this.db.exec('COMMIT');
          return {item, op, replyText: prior.reply_text, idempotentReplay: true};
        }
      }
      const list = this.db.prepare("SELECT name,label FROM personal_list WHERE account_id=? AND id=? AND status='active'")
        .get(this.owner, listId) as {name: string; label: string} | undefined;
      if (!list) throw new Error('list_not_found');
      const existing = this.db.prepare("SELECT * FROM personal_list_item WHERE account_id=? AND list_id=? AND id=? AND status='active'")
        .get(this.owner, listId, itemId) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('item_not_found');
      const oldText = String(existing.text);
      const now = Date.now();
      const opId = 'op-' + randomUUID();
      this.db.prepare('UPDATE personal_list_item SET text=?,updated_at=? WHERE account_id=? AND id=?').run(cleanNew, now, this.owner, itemId);
      this.db.prepare(`INSERT INTO personal_list_op(id,account_id,list_id,item_id,op,before_text,after_text,before_status,after_status,request_id,undone_at,created_at)
        VALUES(?,?,?,?,'replace',?,?,'active','active',?,NULL,?)`)
        .run(opId, this.owner, listId, itemId, oldText, cleanNew, reqId ?? null, now);
      this.db.prepare('UPDATE personal_list SET updated_at=? WHERE account_id=? AND id=?').run(now, this.owner, listId);
      const replyText = `已将“${list.name}”（${list.label}）中的${oldText}换成${cleanNew}。`;
      if (reqId) {
        this.db.prepare('INSERT INTO personal_list_request(account_id,request_id,list_id,reply_text,result_json,created_at) VALUES(?,?,?,?,?,?)')
          .run(this.owner, reqId, listId, replyText, JSON.stringify({itemId, opId}), now);
      }
      this.db.exec('COMMIT');
      return {
        item: {id: itemId, listId, text: cleanNew, checked: !!existing.checked, position: Number(existing.position), status: 'active', createdAt: Number(existing.created_at), updatedAt: now},
        op: {id: opId, listId, itemId, op: 'replace', beforeText: oldText, afterText: cleanNew, beforeStatus: 'active', afterStatus: 'active', requestId: reqId ?? null, undoneAt: null, createdAt: now},
        replyText,
        idempotentReplay: false,
      };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  deleteItemById(listId: string, itemId: string, requestId?: string): {op: ListOp; replyText: string; idempotentReplay: boolean} {
    const reqId = requestId?.trim() || undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (reqId) {
        const prior = this.db.prepare('SELECT reply_text,result_json FROM personal_list_request WHERE account_id=? AND request_id=?')
          .get(this.owner, reqId) as {reply_text: string; result_json: string} | undefined;
        if (prior) {
          const parsed = JSON.parse(prior.result_json) as {opId: string};
          const op = this.getOps(listId, 50).find(o => o.id === parsed.opId)!;
          this.db.exec('COMMIT');
          return {op, replyText: prior.reply_text, idempotentReplay: true};
        }
      }
      const list = this.db.prepare("SELECT name,label FROM personal_list WHERE account_id=? AND id=? AND status='active'")
        .get(this.owner, listId) as {name: string; label: string} | undefined;
      if (!list) throw new Error('list_not_found');
      const existing = this.db.prepare("SELECT * FROM personal_list_item WHERE account_id=? AND list_id=? AND id=? AND status='active'")
        .get(this.owner, listId, itemId) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('item_not_found');
      const oldText = String(existing.text);
      const now = Date.now();
      const opId = 'op-' + randomUUID();
      this.db.prepare("UPDATE personal_list_item SET status='deleted',updated_at=? WHERE account_id=? AND id=?").run(now, this.owner, itemId);
      this.db.prepare(`INSERT INTO personal_list_op(id,account_id,list_id,item_id,op,before_text,after_text,before_status,after_status,request_id,undone_at,created_at)
        VALUES(?,?,?,?,'delete',?,NULL,'active','deleted',?,NULL,?)`)
        .run(opId, this.owner, listId, itemId, oldText, reqId ?? null, now);
      this.db.prepare('UPDATE personal_list SET updated_at=? WHERE account_id=? AND id=?').run(now, this.owner, listId);
      const replyText = `已从“${list.name}”（${list.label}）中删除${oldText}。`;
      if (reqId) {
        this.db.prepare('INSERT INTO personal_list_request(account_id,request_id,list_id,reply_text,result_json,created_at) VALUES(?,?,?,?,?,?)')
          .run(this.owner, reqId, listId, replyText, JSON.stringify({opId}), now);
      }
      this.db.exec('COMMIT');
      return {
        op: {id: opId, listId, itemId, op: 'delete', beforeText: oldText, afterText: null, beforeStatus: 'active', afterStatus: 'deleted', requestId: reqId ?? null, undoneAt: null, createdAt: now},
        replyText,
        idempotentReplay: false,
      };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  /** Undo a specific operation by opId, restoring only that targeted item's previous value/status. */
  undoOp(listId: string, opId: string): {ok: boolean; replyText: string; alreadyUndone?: boolean} {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM personal_list_op WHERE account_id=? AND list_id=? AND id=?')
        .get(this.owner, listId, opId) as Record<string, unknown> | undefined;
      if (!row) { this.db.exec('COMMIT'); return {ok: false, replyText: '没有找到可撤销的那一步操作。'}; }
      if (row.undone_at !== null) {
        this.db.exec('COMMIT');
        return {ok: true, alreadyUndone: true, replyText: '这一步已经撤销过了。'};
      }
      const op = String(row.op);
      const itemId = String(row.item_id);
      const beforeText = row.before_text === null ? null : String(row.before_text);
      const afterText = row.after_text === null ? null : String(row.after_text);
      const now = Date.now();
      let desc = '';
      if (op === 'replace' && beforeText !== null) {
        this.db.prepare("UPDATE personal_list_item SET text=?,status='active',updated_at=? WHERE account_id=? AND id=?")
          .run(beforeText, now, this.owner, itemId);
        desc = `已撤销将${beforeText}改成${afterText}的操作，现已恢复为${beforeText}。`;
      } else if (op === 'add') {
        this.db.prepare("UPDATE personal_list_item SET status='deleted',updated_at=? WHERE account_id=? AND id=?")
          .run(now, this.owner, itemId);
        desc = `已撤销添加${afterText}的操作。`;
      } else if (op === 'delete' && beforeText !== null) {
        this.db.prepare("UPDATE personal_list_item SET text=?,status='active',updated_at=? WHERE account_id=? AND id=?")
          .run(beforeText, now, this.owner, itemId);
        desc = `已撤销删除${beforeText}的操作，现已恢复。`;
      } else {
        this.db.exec('COMMIT');
        return {ok: false, replyText: '这一步不支持撤销。'};
      }
      this.db.prepare('UPDATE personal_list_op SET undone_at=? WHERE account_id=? AND id=?').run(now, this.owner, opId);
      this.db.prepare('UPDATE personal_list SET updated_at=? WHERE account_id=? AND id=?').run(now, this.owner, listId);
      this.db.exec('COMMIT');
      return {ok: true, replyText: desc};
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  private splitItemNames(raw: string): string[] {
    return raw.split(/[、,，]|(?:和|以及|还有|再加|另加|加上)/u)
      .map(s => s.trim().replace(/^(?:一份|一个|一斤|一盒|一瓶|一些|点)/u, '').trim())
      .filter(s => s.length > 0 && s.length <= 30);
  }

  private resolveTargetList(room: string, listName?: string, deferredAction?: DeferredListAction, now = Date.now()): {listId?: string; clarify?: string} {
    const all = this.listAll();
    if (listName) {
      const matched = all.filter(l => l.name === listName || l.name.replace(/清单|单$/u, '') === listName.replace(/清单|单$/u, ''));
      if (matched.length === 0) return {clarify: `没有找到名为“${listName}”的清单，可以先说“新建一份${listName}”。`};
      if (matched.length === 1) {
        this.selectedListByRoom.set(room, matched[0].id);
        return {listId: matched[0].id};
      }
      // Multiple lists with the same name: if one of them is ALREADY selected in this room, keep using it only if explicit;
      // otherwise ask owner to choose before writing anything!
      const selected = this.selectedListByRoom.get(room);
      if (selected && matched.some(m => m.id === selected)) {
        return {listId: selected};
      }
      this.pendingChoiceByRoom.set(room, {
        listName,
        candidates: matched.map(m => ({id: m.id, name: m.name, label: m.label, itemCount: m.items.length})),
        deferredAction,
        expiresAt: now + 5 * 60_000,
      });
      const options = matched.map((m, i) => `${i + 1}. ${m.name}（${m.label}，当前${m.items.length}项）`).join('；');
      return {clarify: `你有${matched.length}份同名清单：${options}。你想选哪一份？`};
    }
    const selected = this.selectedListByRoom.get(room);
    if (selected && all.some(l => l.id === selected)) return {listId: selected};
    if (all.length === 1) {
      this.selectedListByRoom.set(room, all[0].id);
      return {listId: all[0].id};
    }
    if (all.length > 1) {
      this.pendingChoiceByRoom.set(room, {
        listName: all[0].name,
        candidates: all.map(m => ({id: m.id, name: m.name, label: m.label, itemCount: m.items.length})),
        deferredAction,
        expiresAt: now + 5 * 60_000,
      });
      const options = all.map((m, i) => `${i + 1}. ${m.name}（${m.label}，当前${m.items.length}项）`).join('；');
      return {clarify: `你有${all.length}份清单：${options}。请先选定哪一份再操作。`};
    }
    return {clarify: '目前还没有清单，可以先说“新建一份购物单”。'};
  }

  private executeDeferred(listId: string, action: DeferredListAction): {text: string; listId: string} {
    if (action.type === 'add') {
      const r = this.addItems(listId, action.items, action.requestId);
      return {text: r.replyText, listId};
    }
    if (action.type === 'replace') {
      const list = this.getList(listId);
      const item = list?.items.find(i => i.text === action.from) ?? list?.items.find(i => i.text.includes(action.from));
      if (!item) return {text: `这份清单里没有找到“${action.from}”。`, listId};
      const r = this.replaceItemById(listId, item.id, action.to, action.requestId);
      return {text: r.replyText, listId};
    }
    if (action.type === 'remove') {
      const list = this.getList(listId);
      const item = list?.items.find(i => i.text === action.item) ?? list?.items.find(i => i.text.includes(action.item));
      if (!item) return {text: `这份清单里没有找到“${action.item}”。`, listId};
      const r = this.deleteItemById(listId, item.id, action.requestId);
      return {text: r.replyText, listId};
    }
    if (action.type === 'read') {
      const list = this.getList(listId);
      if (!list) return {text: '没有找到这份清单。', listId};
      const body = list.items.length ? list.items.map(i => i.text).join('、') : '目前为空';
      return {text: `“${list.name}”（${list.label}）当前有：${body}。`, listId};
    }
    // Undo
    const ops = this.getOps(listId, 50).filter(o => o.undoneAt === null);
    let targetOp: ListOp | undefined;
    if (action.before && action.after) {
      targetOp = ops.find(o => o.op === 'replace' && o.beforeText === action.before && o.afterText === action.after);
    } else if (action.item) {
      targetOp = ops.find(o => o.afterText === action.item || o.beforeText === action.item);
    } else {
      targetOp = ops[0];
    }
    if (!targetOp) return {text: '没有找到对应的可撤销步骤。', listId};
    const r = this.undoOp(listId, targetOp.id);
    return {text: r.replyText, listId};
  }

  /**
   * Handle voice commands for Scenario 22 (duplicate-name disambiguation, add/replace/delete/undo, idempotency).
   */
  handleVoice(room: string, input: string, store: boolean, requestId?: string, now = Date.now()): {text: string; listId?: string} | undefined {
    const t = input.normalize('NFKC').trim().replace(/^(?:小可[,，、\s]*)?/u, '').replace(/[。！!？?]+$/u, '').trim();
    if (!t || t.length > 200) return;

    // 0. Check pending list choice selection
    const pending = this.pendingChoiceByRoom.get(room);
    if (pending) {
      if (pending.expiresAt < now) {
        this.pendingChoiceByRoom.delete(room);
      } else {
        const pick = /^(?:选|选择|用|就选)?(?:第([一二三四五六七八九十\d]+)(?:份|个|张|条)|([1-9]))(?:清单|单)?(?:[,，、\s]*(.*))?$/u.exec(t);
        if (pick) {
          const idx = parseCnIndex(pick[1] ?? pick[2]);
          if (idx && idx >= 1 && idx <= pending.candidates.length) {
            const chosen = pending.candidates[idx - 1];
            this.selectedListByRoom.set(room, chosen.id);
            this.pendingChoiceByRoom.delete(room);
            const trailing = pick[3]?.trim();
            if (trailing) {
              return this.handleVoice(room, trailing, store, requestId, now) ?? {text: `已选中“${chosen.name}”（${chosen.label}）。`, listId: chosen.id};
            }
            if (pending.deferredAction) {
              if (!store && pending.deferredAction.type !== 'read') return {text: '这次是临时对话，不会修改你的私人清单。'};
              return this.executeDeferred(chosen.id, pending.deferredAction);
            }
            return {text: `已选中“${chosen.name}”（${chosen.label}）。`, listId: chosen.id};
          }
        }
        if (/^(?:取消|算了)$/u.test(t)) {
          this.pendingChoiceByRoom.delete(room);
          return {text: '好的，已取消选择。'};
        }
      }
    }

    // 1. Explicit list selection even without pending choice: “选第一份” / “选第一份测试单”
    const directSelect = /^(?:请(?:你)?|帮我)?(?:选|选择|切换到?)(?:第([一二三四五六七八九十\d]+)(?:份|个))([\p{L}\p{N}]{0,16}?)(?:[,，、\s]+(.+))?$/u.exec(t);
    if (directSelect) {
      const idx = parseCnIndex(directSelect[1]);
      const nameFilter = directSelect[2]?.trim();
      const all = this.listAll();
      const pool = nameFilter ? all.filter(l => l.name === nameFilter || l.name.includes(nameFilter)) : all;
      if (idx && idx >= 1 && idx <= pool.length) {
        const chosen = pool[idx - 1];
        this.selectedListByRoom.set(room, chosen.id);
        const rest = directSelect[3]?.trim();
        if (rest) return this.handleVoice(room, rest, store, requestId, now) ?? {text: `已选中“${chosen.name}”（${chosen.label}）。`, listId: chosen.id};
        return {text: `已选中“${chosen.name}”（${chosen.label}）。`, listId: chosen.id};
      }
    }

    // 2. Create list: “新建一份购物单” / “再建一份同名测试单” / “建两份同名测试单”
    const createTwo = /^(?:请(?:你)?|帮我)?(?:新建|创建|建)(?:两|2)份(?:同名)?([\p{L}\p{N}]{1,16}(?:清单|单))$/u.exec(t);
    if (createTwo) {
      if (!store) return {text: '这次是临时对话，不会创建私人清单。'};
      const r1 = this.createList(createTwo[1], '', requestId ? requestId + ':1' : undefined);
      const r2 = this.createList(createTwo[1], '', requestId ? requestId + ':2' : undefined);
      this.selectedListByRoom.delete(room);
      return {text: `已创建两份名为“${createTwo[1]}”的清单（${r1.list.label}、${r2.list.label}），操作前请先选定哪一份。`};
    }
    const createOne = /^(?:请(?:你)?|帮我)?(?:新建|创建|再建|建)(?:一份|一个)?(?:同名)?(?:清单)?([\p{L}\p{N}]{1,16}(?:清单|单))$/u.exec(t);
    if (createOne) {
      if (!store) return {text: '这次是临时对话，不会创建私人清单。'};
      const res = this.createList(createOne[1], '', requestId);
      const sameName = this.listAll().filter(l => l.name === res.list.name);
      if (sameName.length === 1) this.selectedListByRoom.set(room, res.list.id);
      else this.selectedListByRoom.delete(room);
      return {text: `已创建清单“${res.list.name}”（${res.list.label}）。`, listId: res.list.id};
    }

    // 3. Targeted Undo: “撤销鸡蛋改豆腐那一步” / “撤销把鸡蛋换成豆腐” / “撤销加苹果那一步” / “撤销上一步”
    const undoReplace = /^(?:请(?:你)?|帮我)?撤销(?:把)?([\p{L}\p{N}]{1,20}?)(?:改成|改为|换成|改|换)([\p{L}\p{N}]{1,20}?)(?:那一步|这一步|的操作)?$/u.exec(t);
    if (undoReplace) {
      if (!store) return {text: '这次是临时对话，不会修改你的私人清单。'};
      const action: DeferredListAction = {type: 'undo', before: undoReplace[1], after: undoReplace[2]};
      const resolved = this.resolveTargetList(room, undefined, action, now);
      if (resolved.clarify) return {text: resolved.clarify};
      return this.executeDeferred(resolved.listId!, action);
    }
    const undoAdd = /^(?:请(?:你)?|帮我)?撤销(?:添加|加入|加|删除|删掉)([\p{L}\p{N}]{1,20}?)(?:那一步|这一步|的操作)?$/u.exec(t);
    if (undoAdd) {
      if (!store) return {text: '这次是临时对话，不会修改你的私人清单。'};
      const action: DeferredListAction = {type: 'undo', item: undoAdd[1]};
      const resolved = this.resolveTargetList(room, undefined, action, now);
      if (resolved.clarify) return {text: resolved.clarify};
      return this.executeDeferred(resolved.listId!, action);
    }
    if (/^(?:请(?:你)?|帮我)?撤销(?:清单)?(?:上一步|刚才那一步|最后一步)$/u.test(t) && this.selectedListByRoom.has(room)) {
      if (!store) return {text: '这次是临时对话，不会修改你的私人清单。'};
      return this.executeDeferred(this.selectedListByRoom.get(room)!, {type: 'undo'});
    }

    // 4. Replace item: “购物单把鸡蛋换成豆腐” / “把鸡蛋换成豆腐” / “鸡蛋换成豆腐” / “换成豆腐” (requires explicit from or selected list's last added item)
    const replaceMatch = /^(?:请(?:你)?|帮我)?(?:(?:在|把)([\p{L}\p{N}]{1,16}(?:清单|单))(?:里|中)?(?:的)?)?(?:把)?([\p{L}\p{N}]{1,20})(?:换成|改成|改为|替换为)([\p{L}\p{N}]{1,20})$/u.exec(t);
    if (replaceMatch && (replaceMatch[1] || this.selectedListByRoom.has(room) || this.listAll().length > 0)) {
      const fromItem = replaceMatch[2].trim();
      const toItem = replaceMatch[3].trim();
      // Do not hijack memory/appointment edits like “把理发约定改成周四”
      const listCandidates = this.listAll();
      const matchesAnyListItem = replaceMatch[1] || listCandidates.some(l => l.items.some(i => i.text === fromItem || i.text.includes(fromItem)));
      if (matchesAnyListItem) {
        if (!store) return {text: '这次是临时对话，不会修改你的私人清单。'};
        const action: DeferredListAction = {type: 'replace', from: fromItem, to: toItem, requestId};
        const resolved = this.resolveTargetList(room, replaceMatch[1], action, now);
        if (resolved.clarify) return {text: resolved.clarify};
        return this.executeDeferred(resolved.listId!, action);
      }
    }

    // 5. Add items: “购物单加牛奶和鸡蛋” / “往测试单加牛奶和鸡蛋” / “加牛奶和鸡蛋” / “另加苹果” / “再加苹果”
    const addNamed = /^(?:请(?:你)?|帮我)?(?:往|给|在)?([\p{L}\p{N}]{1,16}(?:清单|单))(?:里|中)?(?:另加|再加|添加|加入|加上|加)(.+)$/u.exec(t);
    const addSelected = /^(?:请(?:你)?|帮我)?(?:另加|再加|添加|加入|加上|加)(.+)$/u.exec(t);
    if (addNamed || (addSelected && (this.selectedListByRoom.has(room) || this.listAll().length > 0))) {
      const listName = addNamed?.[1];
      const rawItems = (addNamed ? addNamed[2] : addSelected![1]).trim();
      const items = this.splitItemNames(rawItems);
      if (items.length) {
        if (!store) return {text: '这次是临时对话，不会修改你的私人清单。'};
        const action: DeferredListAction = {type: 'add', items, requestId};
        const resolved = this.resolveTargetList(room, listName, action, now);
        if (resolved.clarify) return {text: resolved.clarify};
        return this.executeDeferred(resolved.listId!, action);
      }
    }

    // 6. Remove item: “从购物单删掉牛奶” / “清单里去掉牛奶”
    const removeMatch = /^(?:请(?:你)?|帮我)?(?:从|在)([\p{L}\p{N}]{1,16}(?:清单|单))(?:里|中)?(?:删掉|删除|去掉|移除)(.+)$/u.exec(t);
    if (removeMatch) {
      if (!store) return {text: '这次是临时对话，不会修改你的私人清单。'};
      const action: DeferredListAction = {type: 'remove', item: removeMatch[2].trim(), requestId};
      const resolved = this.resolveTargetList(room, removeMatch[1], action, now);
      if (resolved.clarify) return {text: resolved.clarify};
      return this.executeDeferred(resolved.listId!, action);
    }

    // 7. Read list: “看看购物单里有什么” / “读一下测试单” / “我现在有哪些清单”
    if (/^(?:我)?(?:现在)?有哪些清单$/u.test(t)) {
      if (!store) return {text: '这次是临时对话，我没有读取你的私人清单。'};
      const all = this.listAll();
      if (!all.length) return {text: '目前还没有创建任何私人清单。'};
      return {text: '你现在有：' + all.map(l => `“${l.name}”（${l.label}，${l.items.length}项）`).join('；') + '。'};
    }
    const readNamed = /^(?:请(?:你)?|帮我)?(?:看看|读一下|念一下|查一下)([\p{L}\p{N}]{1,16}(?:清单|单))(?:里有什么|有什么|内容)?$/u.exec(t);
    if (readNamed) {
      if (!store) return {text: '这次是临时对话，我没有读取你的私人清单。'};
      const resolved = this.resolveTargetList(room, readNamed[1], {type: 'read'}, now);
      if (resolved.clarify) return {text: resolved.clarify};
      return this.executeDeferred(resolved.listId!, {type: 'read'});
    }

    return undefined;
  }
}
