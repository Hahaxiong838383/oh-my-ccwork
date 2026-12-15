import {PersonalHandoff, type HandoffContext} from './personal-handoff.js';
import {nearby,locationEnabled,validPoint,type NearbyRequest} from './personal-places.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { spokenClock, asksFirstContact, firstContactAnswer, parseQueryAndRemember, extractResolvedDate } from './personal-clock.js';
import { BriefSpeech, briefToolSpeech } from './brief-speech.js';
import type {CueReceipt} from './cue-scenes.js';
import { isVoiceCompletion, withVoiceProgress } from './voice-progress.js';
import {comparisonIndex, compareIndexReports, domesticMarketNews, marketNewsIntent, publicMarketNewsQuery} from './market-news.js';
import {forecastFallback} from './weather-fallback.js';
import {automaticLookupText, weatherIntent, followupPlace, cnMarket, marketSnapshot, domesticBulletin} from './public-queries.js';
import { reportSource, reportDateKind, ReportFollowups, type OriginalSource } from './report-evidence.js';
import { PersonalBackground, backgroundAction } from './personal-background.js';
import { PersonalDocuments, readSelectedPdf, type DocumentCitation } from './personal-document.js';
import { checkedImage, imageRequestApproved, inspectImage, visionConfigured } from './personal-vision.js';
import { PersonalMessages } from './personal-messages.js';
import { PersonalRoutines } from './personal-routines.js';
import { PersonalHome } from './personal-home.js';
import { publicWebUrl, fetchOfficial } from './deepseek-web.js';
import { articlePublication, officialEvidence } from './official-evidence.js';
import { parseLinkRequest } from './link-question.js';
import { officialSearchKey, publicProviderStatus, PersonalModelUnavailable, type PersonalModelReceipt } from './providers.js';
import { parsePracticeStart } from './practice-mode.js';
import { correctedRecognition, matchesAsrLexiconTurn, takeWordCandidate } from './personal-asr-words.js';
import { parseHanziQuery } from './hanzi-dict.js';
import { PrivateDialogue, startsNewTopic, isGenerativeSwapOne, type DialogueTurnMetadata } from './private-dialogue.js';
import type {PlaceWeatherRequest} from './p003/tools/baidu-weather.js';
import { chatCompletion, chatDeltas, cpaWebSearch, cpaWebSearchEnabled, prewarmUpstreamPools, searchFetch, type TextTurn } from './upstream.js';

const dataDir = process.env.BRAIN_DATA_DIR;
const ownerId = process.env.BRAIN_OWNER_ID;
const apiKey = process.env.BRAIN_WORKER_KEY;
if (!dataDir || !isAbsolute(dataDir) || !ownerId || !/^[a-z0-9_-]{1,64}$/.test(ownerId) || !apiKey || !/^[a-f0-9]{64}$/.test(apiKey)) {
  throw new Error('personal_brain_configuration_missing');
}
const digest = (value: string) => createHash('sha256').update(value).digest();
const expectedAuth = digest(`Bearer ${apiKey}`);
process.umask(0o077);
Object.assign(process.env, {
  PROFILE_DB_PATH: join(dataDir, 'profile.sqlite'),
  CONVERSATION_DB_PATH: join(dataDir, 'conversations.sqlite'),
  PERSONA_STATE_ACCOUNT_ALLOWLIST: '',
  PERSONA_STATE_TRACK: '1',
  PERSONA_STATE_INJECT: '1',
  PERSONA_STYLE_ENABLED: '1',
  PERSONA_TRAIT_ENABLED: '1',
  STYLE_VOICE_MODE: 'execute',
  MEMORY_EXTRACT_MODE: 'turn',
  MEMORY_REUNION_RECALL: '0',
});
const { conversationStore } = await import('./p003/conversation-store.js');
const { memoryItemStore } = await import('./p003/memory-item-store.js');
const { PersonalStoryFeedback, isReplyFeedback, replyFeedbackAcknowledgement, relationshipFeedback } = await import('./story-feedback.js');
const { relationStateStore } = await import('./p003/relation-state-store.js');
const { profileStore } = await import('./p003/profile-store.js');
const { extractAndPersist } = await import('./p003/memory-extractor.js');
const scheduler = await import('./p003/extract-scheduler.js');
const { isDiagnosticRoom, resolvePersonalStyle, styleHistory, briefReplyLimit, clearPendingStyle, resolveDeliveryProfile } = await import('./personal-style.js');
import type { DeliveryProfile } from './personal-style.js';
const { PersonalMemoryActions } = await import('./memory-actions.js');
const { PersonalRecall,evidenceId } = await import('./memory-recall.js');
const { deletionFingerprint, PRIVACY_BOUNDARIES, TemporarySessionStore, TurnDeletionService, parsePrivacyCommand } = await import('./privacy-controls.js');
const { PersonalListsStore, PersonalNotesStore } = await import('./notes-lists.js');
const { answerClock, resolveClock, stripClockTurns } = await import('./p003/tools/clock-query.js');
const { SearchExecutor } = await import('./p003/tools/search-executor.js');
const { SearchTasks, validateQuery } = await import('./p003/tools/search-tasks.js');
const { FixedWeather } = await import('./p003/tools/fixed-weather.js');
const { cctvNews } = await import('./p003/tools/cctv-news.js');
const { searchDialogueClarification } = await import('./p003/tools/search-dialogue-context.js');
const { createSearchClaimFilter } = await import('./search-claim-stream.js');
const { createParenFilter } = await import('./p003/paren-filter.js');
const { createExitMarkerStripper } = await import('./p003/exit-intent.js');
import type { SearchOwner, SearchResult } from './p003/tools/search-tasks.js';

const nowMs = () => {
  const override = process.env.BRAIN_TEST_NOW_MS;
  if (override && /^\d+$/.test(override)) {
    const parsed = Number(override);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Date.now();
};
const sharedProfileDb = new DatabaseSync(join(dataDir, 'profile.sqlite'));
sharedProfileDb.exec('PRAGMA busy_timeout=3000');
const recall = new PersonalRecall(dataDir);
const storyFeedback = new PersonalStoryFeedback(dataDir);
const tempSessions = new TemporarySessionStore();
const home = new PersonalHome();
const messageDrafts = new PersonalMessages(dataDir, ownerId);

type TenantContext = {
  accountId: string;
  isPrimary: boolean;
  owner: { accountId: string; role: 'device' };
  memory: InstanceType<typeof PersonalMemoryActions>;
  turnDeletion: InstanceType<typeof TurnDeletionService>;
  notesStore: InstanceType<typeof PersonalNotesStore>;
  listsStore: InstanceType<typeof PersonalListsStore>;
  handoff: InstanceType<typeof PersonalHandoff>;
  routines: InstanceType<typeof PersonalRoutines>;
  extraction: Promise<void>;
  extractionPending: number;
  lastChatActivityAt: number;
  extractWake: (() => void) | null;
};

const MAX_TENANTS = 24;
const MAX_ACTIVE_CHATS = 16;
const MAX_ACTIVE_SPECULATIVE = 12;
const MAX_TENANT_SPECULATIVE = 2;
const MAX_CONCURRENT_EXTRACTIONS = 2;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const tenantAllowlistRaw = (process.env.BRAIN_TENANT_ALLOWLIST ?? '*').trim();
const tenantAllowlist = tenantAllowlistRaw === '*' || tenantAllowlistRaw === ''
  ? null
  : new Set(tenantAllowlistRaw.split(',').map(s => s.trim()).filter(Boolean));

function resolveCanonicalOwner(rawHeader: string | undefined): { ok: true; accountId: string } | { ok: false; status: 400 | 403; error: string } {
  const raw = rawHeader?.trim();
  if (!raw) {
    if (process.env.BRAIN_REQUIRE_EXPLICIT_OWNER === '1') return { ok: false, status: 403, error: 'owner_header_required' };
    return { ok: true, accountId: ownerId! };
  }
  if (!SLUG_RE.test(raw)) return { ok: false, status: 400, error: 'invalid_owner' };
  const mapped = (ownerId === 'personal-owner' && raw === 'owner') ? 'personal-owner' : raw;
  if (mapped !== ownerId && tenantAllowlist && !tenantAllowlist.has(raw) && !tenantAllowlist.has(mapped)) {
    return { ok: false, status: 403, error: 'owner_not_allowed' };
  }
  return { ok: true, accountId: mapped };
}

const tenants = new Map<string, TenantContext>();
const roomOwners = new Map<string, string>();
const snapshotSigCache = new Map<string, string>();

function handoffContext(tenant: TenantContext, room: string): HandoffContext {
  return {
    temporary: tempSessions.isTemporary(room),
    blocked: tempSessions.isExternalSearchBlocked(room),
    list: tenant.listsStore.selectedList(room),
  };
}
function restoreHandoff(tenant: TenantContext, room: string, state: HandoffContext) {
  tempSessions.setTemporary(room, state.temporary);
  tempSessions.setExternalSearchBlocked(room, state.blocked);
  tenant.listsStore.restoreSelectedList(room, state.list);
}
function commitRoomOwner(room: string, accountId: string) {
  if (!roomOwners.has(room) && roomOwners.size >= 4096) {
    roomOwners.delete(roomOwners.keys().next().value!);
  }
  roomOwners.set(room, accountId);
}
function checkRoomOwner(room: string, accountId: string): boolean {
  const existing = roomOwners.get(room) ?? PersonalHandoff.ownerOfRoom(sharedProfileDb, room);
  if (existing && existing !== accountId) return false;
  if (existing) commitRoomOwner(room, existing);
  return true;
}

let adminRef: InstanceType<Awaited<typeof import('./owner-console.js')>['OwnerConsole']> | null = null;
function getOrCreateTenant(accountId: string): TenantContext | null {
  const existing = tenants.get(accountId);
  if (existing) return existing;
  if (tenants.size >= MAX_TENANTS) return null;
  const isPrimary = accountId === ownerId;
  if (!profileStore.getProfile(accountId)) {
    profileStore.upsertProfile(accountId, { nickname: '', birthday: '', gender: '' });
  }
  const memory = new PersonalMemoryActions(dataDir!, accountId, () => recall.evidence(accountId, nowMs()).map(e => ({
    version: evidenceId(e), rawId: e.id, sourceId: e.sourceMsgId, kind: e.kind, topic: e.topic,
  })), sharedProfileDb);
  const turnDeletion = new TurnDeletionService(dataDir!, accountId, sharedProfileDb);
  const notesStore = new PersonalNotesStore(dataDir!, accountId, sharedProfileDb);
  const listsStore = new PersonalListsStore(dataDir!, accountId, sharedProfileDb);
  const handoff = new PersonalHandoff(dataDir!, accountId, sharedProfileDb);
  const routines = new PersonalRoutines(dataDir!, accountId, isPrimary ? home : null, listsStore, sharedProfileDb);
  const ctx: TenantContext = {
    accountId,
    isPrimary,
    owner: { accountId, role: 'device' },
    memory,
    turnDeletion,
    notesStore,
    listsStore,
    handoff,
    routines,
    extraction: Promise.resolve(),
    extractionPending: 0,
    lastChatActivityAt: 0,
    extractWake: null,
  };
  for (const { room, context } of handoff.openRooms()) {
    commitRoomOwner(room, accountId);
    restoreHandoff(ctx, room, context);
  }
  tenants.set(accountId, ctx);
  if (!isPrimary && adminRef) adminRef.sampleAccountState(accountId, snapshotSigCache);
  return ctx;
}

const primaryTenant = getOrCreateTenant(ownerId)!;
try {
  const persistedRooms = sharedProfileDb.prepare('SELECT room, owner FROM personal_handoff_room ORDER BY updated_at DESC LIMIT 2048').all() as { room: string; owner: string }[];
  for (const row of persistedRooms.reverse()) {
    if (row.room && row.owner) commitRoomOwner(row.room, row.owner);
  }
} catch { /* table initialized by PersonalHandoff */ }

function tenantForRoom(room: string): TenantContext {
  const acct = roomOwners.get(room) ?? PersonalHandoff.ownerOfRoom(sharedProfileDb, room) ?? ownerId!;
  return getOrCreateTenant(acct) ?? primaryTenant;
}

const { OwnerConsole } = await import('./owner-console.js');
const admin = new OwnerConsole(dataDir, ownerId, primaryTenant.memory, recall, {
  notes: primaryTenant.notesStore,
  lists: primaryTenant.listsStore,
  turnDeletion: primaryTenant.turnDeletion,
});
adminRef = admin;
const domains = ['news.cctv.com', 'cctv.com', 'gov.cn', 'news.cn', 'cas.cn', 'nasa.gov', 'chnmuseum.cn', 'dpm.org.cn'];
const persona = '你是个人语音伙伴小可。中文口语自然、温暖、好奇，日常先直接回答，主人要求详细讲时讲完整。';
const relaySearchEnabled = cpaWebSearchEnabled && !process.env.BRAIN_STRICT_LLM_MODEL;
function capabilities(tools:ReturnType<typeof admin.tools>) {
  const availableSearch = officialSearchKey() || relaySearchEnabled ? '可以联网查公开资料和最新消息' : '可以查央视新闻和航天动态';
  return [tools.search && availableSearch,tools.weather && '可以查天气',tools.clock && '可以查时间'].filter(Boolean).join('，') || '当前已关闭天气、时间和联网查询';
}
const base = persona + '回复会直接播报，只输出要说的话。系统提示中带有【主人偏好】【近期动态】【主人近期挂心事】【主人的约定/计划】【人物关系】【上一通对话衔接】或已核实信息时，可在相关话题或日常陪伴中自然融入、贴心呼应，无需生硬背诵标签；未提供的细节绝不脑补。主人直接问某项记忆而提示中无依据时，坦诚回答不记得；不要把你的猜测、此前助手的话或用户问题里的假设说成主人曾经讲过的事实。只有本次实际保存、纠正或遗忘成功才可以确认操作。有查询工具时，对需要核实或随时间变化的公开事实直接调用工具；只用本轮用户明确说的公开主题，不从历史、画像或记忆拼出查询。主题不清先问。无工具回执时禁止宣称已联网、已查到或操作了设备。';
const weather = new FixedWeather();
const dialogue = new PrivateDialogue({
  translationProvider: {
    status: () => ({
      available: process.env.BRAIN_TRANSLATION_ENABLED !== '0',
      reason: process.env.BRAIN_TRANSLATION_ENABLED === '0' ? '语言翻译服务已关闭' : undefined,
    }),
    async translate(req, signal) {
      const res = await chatCompletion(req.systemPrompt, [{ role: 'user', content: req.userPrompt }], signal, { maxTokens: 1024 });
      return {
        text: res.text,
        model: res.receipt.responseModel ?? undefined,
        provider: res.receipt.provider,
        receipt: res.receipt,
      };
    },
  },
  practiceResponder: {
    async nextQuestion(ctx, signal) {
      const turns: TextTurn[] = [];
      for (const item of ctx.qaLog.slice(-6)) {
        turns.push({ role: 'assistant', content: item.question });
        turns.push({ role: 'user', content: item.answer });
      }
      if (!ctx.lastAnswer) {
        turns.push({ role: 'user', content: `请以「${ctx.role}」身份开始第 ${ctx.questionIndex} 题。` });
      }
      const res = await chatCompletion(ctx.systemPrompt, turns, signal, { maxTokens: 512 });
      return { text: res.text, modelReceipt: res.receipt };
    },
    async giveFeedback(ctx, signal) {
      const res = await chatCompletion(
        ctx.systemPrompt,
        [{ role: 'user', content: JSON.stringify(ctx.qaLog.map(({questionIndex, question, answer}) => ({questionIndex, question, answer}))) }],
        signal,
        { maxTokens: 768 },
      );
      return { text: res.text, modelReceipt: res.receipt };
    },
  },
});
const documents = new PersonalDocuments();
const reports = new ReportFollowups();
const background = new PersonalBackground((q,room,signal,store)=>querySearch(tenantForRoom(room),q,room,signal,undefined,store,false));
setInterval(()=>{
  documents.sweep();
  background.sweep();
  for (const acctId of tenants.keys()) {
    if (acctId !== ownerId) admin.sampleAccountState(acctId, snapshotSigCache);
  }
},60_000).unref();
function verifiedHeadline(evidence: readonly { title: string; url: string; date: string | null; text?:string }[], limit = 1): SearchResult | undefined {
  const sources = evidence.filter(({title, date}) => date && Number.isFinite(Date.parse(date)) && title.length <= 100
    && !/[<>]|\[\[|\]\]|https?:\/\//i.test(title)).slice(0, limit)
    .map(({title, url, date, text}) => reportSource(title, url, date!, text));
  if (!sources.length) return;
  const fmt = new Intl.DateTimeFormat('zh-CN', {month:'long', day:'numeric', timeZone:'Asia/Shanghai'});
  let previousDay = '';
  const text = sources.map(({title, date}) => {
    const day = fmt.format(Date.parse(date!));
    const intro = day === previousDay ? '另一条，' : `央视网${day}报道，`;
    previousDay = day;
    return intro + title + (/[。！？]$/u.test(title) ? '' : '。');
  }).join('');
  return { text, sources };
}
async function officialAnswer(query:string,key:string,signal:AbortSignal,url?:string,previous='',previousPublication?:string):Promise<SearchResult> {
  const citedRows=new Map<string,{id:number,publication?:string}>();
  const executor=new SearchExecutor({grounding:true,domains:[],apiKey:key,fetch:searchFetch,priorPublicAnswer:previous,
    async evidenceProvider(question,deadline) {
      const rows=await officialEvidence(question,key,deadline,report,url);
      for(const row of rows)citedRows.set(row.url,row);
      return rows;
    },
    validationAudit: event => report('deepseek_answer_'+event.phase+'_'+event.codes.join('_'))});
  const dateOnly=/哪天|哪一天|几月几[日号]|具体日期/u.test(query);
  const result=await executor.run(query,signal,persona+(dateOnly?'问题问哪一天，直接说原文能核实的日期。没有年份依据就只说月日。':''));

  const quotes=result.grounding?.claims.flatMap(claim=>claim.evidence)??[];
  result.sources=result.sources.map(source=>{
    const row=citedRows.get(source.url);
    const cited=new Set(quotes.filter(q=>q.source_id===row?.id).map(q=>q.quote));
    const published=row?.publication ?? (source.url===url ? previousPublication??null : null);
    return {...reportSource(source.title,source.url,published,[...cited].join('\n')),
      date:published??source.date,...(source.date?{search_index_date:source.date}:{})};
  });
  return result;
}

async function executeSearchCore(tenant: TenantContext, query: string, signal: AbortSignal, createdAt: number, deadline: number, room?: string): Promise<SearchResult> {
  const intent = weatherIntent(query);
  if(room && tempSessions.isExternalSearchBlocked(room)) throw new Error('external_search_blocked');
  const tenantTools = admin.toolsFor(tenant.accountId);
  const searchAllowed = tenantTools.search;
  if (!(intent ? tenantTools.weather : searchAllowed)) throw new Error('tool_disabled');
  const target = intent?.request;
  if (target) {
    if (target.metric !== 'forecast') return weather.run(target, signal, createdAt);
    const stop = new AbortController();
    const budget = AbortSignal.any([stop.signal, signal]);
    // Start the independent forecast immediately on failure, or after a slow primary.
    let startBackup!: () => void;
    const backupReady = new Promise<void>(resolve => { startBackup = resolve; });
    const timer = setTimeout(startBackup, 750);
    const primary = weather.run(target, budget, createdAt).catch(error => { startBackup(); throw error; });
    try {
      return await Promise.any([primary, backupReady.then(() => {
        budget.throwIfAborted();
        return forecastFallback(target, budget, createdAt);
      })]);
    } finally { clearTimeout(timer); stop.abort(); startBackup(); }
  }
  const index=comparisonIndex(query);
  if(index) return compareIndexReports(index,signal,createdAt);
  const marketNews = marketNewsIntent(query);
  if (marketNews === 'today' || marketNews === 'recent') return domesticMarketNews(marketNews, signal, createdAt);
  if (cnMarket(query) === 'cn') {
    try { return await marketSnapshot(signal); }
    catch {
      signal.throwIfAborted();
      report('market_snapshot_unavailable');
      return {text:'暂时没有取得可核实的最新 A 股指数行情。',sources:[]};
    }
  }
  const searchKey = officialSearchKey();
  const bulletin = domesticBulletin(query);
  if (bulletin) {
    try {
      const items = await cctvNews.run(bulletin.query, AbortSignal.any([signal, AbortSignal.timeout(2_500)]));
      const quick = verifiedHeadline(items, bulletin.count);
      if (quick) { report('search_verified_domestic_bulletin'); return {...quick, text:'国内新闻，' + quick.text}; }
    } catch { signal.throwIfAborted(); }
    // Preserve the actual wording and requested date when falling back to the web.
    if (!searchKey && !relaySearchEnabled) return { text: '暂时没查到可核实的这条国内新闻。', sources: [] };
  }
  if (searchKey && !cctvNews.supports(query)) return officialAnswer(query, searchKey, signal);
  const useWebFallback = relaySearchEnabled && !cctvNews.supports(query);
  const webFallback = async () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('search_deadline');
    const result = await cpaWebSearch(query, AbortSignal.any([signal, AbortSignal.timeout(remaining)]));
    if (result) return result;
    report('cpa_search_no_citation');
    return { text: '这次没能查到可核实的来源，可以稍后再试。', sources: [] };
  };
  if (useWebFallback && !searchKey) return webFallback();

  let headline: SearchResult | undefined;
  const executor = new SearchExecutor({
    grounding: true, domains, apiKey: searchKey ?? 'cctv-public', fetch: searchFetch,
    onCctvEvidence(evidence) {
      headline = verifiedHeadline(evidence);
    },
  });
  try {
    const primarySignal = useWebFallback ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : signal;
    const result = await executor.run(query, primarySignal, persona);
    if (result.sources.length || (!useWebFallback && !headline)) return result;
  } catch (error) {
    signal.throwIfAborted();
    if (!useWebFallback && !headline) throw error;
  }
  signal.throwIfAborted();
  if (useWebFallback) return webFallback();
  if (!headline) throw new Error('search_no_headline');
  report('search_verified_headline');
  return headline;
}

const tasks = new SearchTasks({
  dbPath: join(dataDir, 'search.sqlite'),
  enabled: () => true,
  allowed: (id) => tenants.has(id),
  // Per-tenant shared service (<= 20 tenants).
  dailyDeviceLimit: Infinity,
  dailyGlobalLimit: Infinity,
  execute(query, signal, task) {
    const t = tenants.get(task.subject) ?? primaryTenant;
    return executeSearchCore(t, query, signal, task.createdAt, task.deadline, task.session);
  },
});
setInterval(() => tasks.tick(), 30_000).unref();

const content = z.union([
  z.string().max(12_000),
  z.array(z.object({ type: z.literal('text'), text: z.string().max(12_000) })).max(8)
    .transform((parts) => parts.map((part) => part.text).join('')),
]);
const requestBody = z.object({
  model: z.string().max(80).optional(),
  messages: z.array(z.object({ role: z.enum(['system', 'developer', 'user', 'assistant']), content })).min(1).max(64),
  stream: z.boolean().default(false),
  max_tokens: z.number().int().positive().optional(),
  store: z.boolean().default(true),
  request_id: z.string().trim().min(1).max(128).optional(),
});
// Spoken requests often include a vocative or a question before the actual subject.
const searchPrefix = /^(?:小可[，,\s]*)?(?:(?:你可不可以|你能不能|可不可以|能不能|可以|你能|请你?|麻烦你?|帮我|给我|替我|帮忙|到网上|去网上|在网上|上网|联网)\s*)*(?:搜索|检索|查询|搜一搜|查一查|查查|搜搜|搜|查)(?:一下|下)?[，,：:\s]*/u;
const capability = /^(?:[啊嗯哦诶那]+\s*)?(?:小可[，,\s]*)?(?:请问)?(?:你|小可)?(?:到底|现在|目前|真的|还|也)?(?:能不能|可不可以|能否|能|可以|会不会|会|支持|有没有|有)(?:帮我)?(?:联网|上网|访问互联网|搜索|查询)(?:搜索|检索|查询|查资料|查东西|找资料|信息|网页|功能|能力|吗|么|呢|啊|呀|了|不能)*$/u;
const toolList = /^(?:[啊嗯哦诶那]+\s*)?(?:小可[，,\s]*)?(?:请问)?你(?:都|现在|目前|到底)?(?:能做什么|会什么|能干什么|能帮我做什么|能帮(?:我)?什么忙?|有什么用|有啥用|有哪些(?:功能|工具)|有什么(?:功能|工具))(?:呢|啊|呀|吗|么)*$/u;
const noWeb = /(?:不(?:要|用|准|许|需要)|别|禁止)(?:再|去|帮我)?(?:联网|上网|搜索|查询|搜|查)|(?:离线回答|只凭记忆|别发到网上)/u;
const currentFacts = [
  /(?:最新|实时|现任|现行|当日|今日).{0,24}(?:版本|发布|规则|进展|动态|新闻|行情|汇率|价格|比分|政策|消息|赛果|排名|总统|总理|市长|董事长|负责人)/u,
  /(?:汇率|油价|金价|股价|票价|比分|航班动态|最新版本)(?:今天|现在|目前|是多少|怎么样|如何|多少)/u,
  /(?:今天|现在|目前|最近|本周|这周).{0,32}(?:汇率|油价|金价|股价|比分|价格|发布了|上映|发布会|新政策|有哪些新|稳定版)/u,
];
const cancelSearch = /^(?:取消搜索|停止搜索|不用查了|别查了|取消查询)[。！？!?.\s]*$/u;
const resumeSearch = /^(?:继续|接着)(?:播报|说)?(?:刚才的)?(?:搜索|查询)结果[。！？!?.\s]*$/u;
const privateSearch = /(?:长(?:期|远)记忆|个人记忆|私有记忆|私密|聊天记录|对话记录|通讯录|联系人|收藏夹|备忘录|(?:我|你|咱们)(?:以前|之前|上次|刚才|昨天|曾经)?(?:说过|提过|告诉过|记过|记得|记下|存过|聊过|提到|留下|喜欢|不喜欢|偏好|住在)|(?:刚才|上次|之前)(?:那|的|聊|说)|怎么称呼我)/u;
const active = new Map<string, AbortController>();
const activeSpeculative = new Map<string, { controller: AbortController; accountId: string; specId?: string }>();
function countTenantSpeculative(accountId: string): number {
  let n = 0;
  for (const item of activeSpeculative.values()) {
    if (item.accountId === accountId) n++;
  }
  return n;
}
const extractIdleMs = Math.max(0, Math.min(5_000, Number(process.env.BRAIN_EXTRACT_IDLE_MS ?? 0) || 0));
const TRIVIAL_NO_FACT_RE = /^(?:[啊嗯哦诶那好行])?(?:随便|都可以|都行|你继续|继续(?:吧|讲|说)?|你可以问|不用(?:不用|了)?|不聊了|算了|好的?|行|对|是的|可以|没问题|换一个|再说一遍|知道了|嗯+|哦+)[呀吧呢啊啦~～]*$/u;
let activeExtractions = 0;
const extractWaiters: (() => void)[] = [];

async function withExtractSemaphore<T>(fn: () => Promise<T>): Promise<T> {
  if (activeExtractions >= MAX_CONCURRENT_EXTRACTIONS) {
    await new Promise<void>(resolve => extractWaiters.push(resolve));
  }
  activeExtractions++;
  try {
    return await fn();
  } finally {
    activeExtractions--;
    const next = extractWaiters.shift();
    next?.();
  }
}

function hasActiveTenantChat(accountId: string): boolean {
  for (const r of active.keys()) {
    if ((roomOwners.get(r) ?? ownerId) === accountId) return true;
  }
  for (const r of activeSpeculative.keys()) {
    if ((roomOwners.get(r) ?? ownerId) === accountId) return true;
  }
  return false;
}

async function waitForTenantExtractIdle(tenant: TenantContext): Promise<void> {
  if (extractIdleMs <= 0) return;
  const maxDeadline = Date.now() + 8_000;
  while (Date.now() < maxDeadline) {
    const idleFor = Date.now() - tenant.lastChatActivityAt;
    if (!hasActiveTenantChat(tenant.accountId) && idleFor >= extractIdleMs) return;
    const waitMs = Math.min(Math.max(80, extractIdleMs - Math.max(0, idleFor)), maxDeadline - Date.now());
    if (waitMs <= 0) return;
    let woken = false;
    await new Promise<void>(resolve => {
      const t = setTimeout(() => { if (tenant.extractWake === wake) tenant.extractWake = null; resolve(); }, waitMs);
      t.unref?.();
      function wake() {
        woken = true;
        clearTimeout(t);
        if (tenant.extractWake === wake) tenant.extractWake = null;
        resolve();
      }
      tenant.extractWake = wake;
    });
    if (woken) return;
  }
}
const activeImages = new Map<AbortController,{room:string;requestId?:string}>();
function cancelRoomImages(room:string,before?:AbortController) {
  for(const [controller,upload] of activeImages){
    if(controller===before)break;
    if(upload.room===room){
      if(upload.requestId)consumeImageRequest(room,upload.requestId);
      controller.abort();
    }
  }
}
// The Worker consumes at most 256 request IDs per room. A recent duplicate
// HTTP delivery must not send the same authorized photo to the provider twice.
const recentImageRequests = new Map<string,Set<string>>();
function consumeImageRequest(room:string,id:string) {
  let used=recentImageRequests.get(room);
  if(!used){
    if(recentImageRequests.size>=128)recentImageRequests.delete(recentImageRequests.keys().next().value!);
    used=new Set();
    recentImageRequests.set(room,used);
  }
  if(used.has(id) || used.size>=256)return false;
  used.add(id);
  return true;
}
const latestSearch = new Map<string, {id:string;tool:'weather'|'search'}>();
// Keep only a typed weather slot or an explicitly public query for a short voice follow-up.
const followups = new Map<string, {expires: number, weather?: NonNullable<ReturnType<typeof weatherIntent>>['target'], market?: true, retry?: string, place?: NearbyRequest}>();
function remember(room: string, entry: Omit<NonNullable<ReturnType<typeof followups.get>>, 'expires'>) {
  if (!/^pv-[a-f0-9]{32}$/.test(room) && !isDiagnosticRoom(room)) return;
  if (followups.size >= 100) followups.delete(followups.keys().next().value!);
  followups.set(room, {...entry, expires: Date.now() + 90000});
}
sharedProfileDb.exec(`
  CREATE TABLE IF NOT EXISTS personal_speculative_settled (
    account_id TEXT NOT NULL,
    room TEXT NOT NULL,
    spec_id TEXT NOT NULL,
    reply_id TEXT,
    stored INTEGER NOT NULL,
    settled_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, room, spec_id)
  ) WITHOUT ROWID
`);
const findSpecSettledStmt = sharedProfileDb.prepare(
  'SELECT reply_id, stored FROM personal_speculative_settled WHERE account_id = ? AND room = ? AND spec_id = ?',
);
const insertSpecSettledStmt = sharedProfileDb.prepare(
  'INSERT OR IGNORE INTO personal_speculative_settled (account_id, room, spec_id, reply_id, stored, settled_at) VALUES (?, ?, ?, ?, ?, ?)',
);
const pruneSpecSettledStmt = sharedProfileDb.prepare(
  'DELETE FROM personal_speculative_settled WHERE settled_at < ?',
);
let specSettledWrites = 0;
function recordSpecSettled(accountId: string, room: string, specId: string, replyId: string | null, stored: boolean, now = Date.now()) {
  insertSpecSettledStmt.run(accountId, room, specId, replyId, stored ? 1 : 0, now);
  if ((++specSettledWrites % 64) === 0) {
    try { pruneSpecSettledStmt.run(now - 7 * 86_400_000); } catch { /* best-effort cleanup */ }
  }
}

type SpeculativeCachedEntry = {
  user: string;
  selection?: { memoryIds: string[]; sourceIds: string[]; itemIds?: string[] };
  privacyRevision: number;
  modelReceipt?: PersonalModelReceipt;
  at: number;
};
const speculativeCache = new Map<string, SpeculativeCachedEntry>();
function specCacheKey(accountId: string, room: string, specId?: string): string {
  return specId ? `${accountId}:${room}:${specId}` : `${accountId}:${room}`;
}
function rememberSpeculative(accountId: string, room: string, entry: SpeculativeCachedEntry, specId?: string) {
  const key = specCacheKey(accountId, room, specId);
  if (!speculativeCache.has(key) && speculativeCache.size >= 256) {
    speculativeCache.delete(speculativeCache.keys().next().value!);
  }
  speculativeCache.set(key, entry);
}
function peekSpeculativeRevisionMismatch(
  accountId: string,
  room: string,
  privacyRevision: number,
  specId?: string,
): boolean {
  if (!specId) return false;
  const key = specCacheKey(accountId, room, specId);
  const entry = speculativeCache.get(key);
  if (!entry) return false;
  if (entry.privacyRevision !== privacyRevision) {
    speculativeCache.delete(key);
    return true;
  }
  return false;
}
function takeSpeculativeEntry(
  accountId: string,
  room: string,
  user: string,
  privacyRevision: number,
  specId?: string,
  now = Date.now(),
): SpeculativeCachedEntry | undefined {
  const key = specCacheKey(accountId, room, specId);
  const entry = speculativeCache.get(key);
  if (!entry) return undefined;
  const fresh = now - entry.at <= 120_000 && entry.privacyRevision === privacyRevision;
  if (!fresh) {
    speculativeCache.delete(key);
    return undefined;
  }
  if (!softSpecTextMatches(entry.user, user)) {
    return undefined;
  }
  speculativeCache.delete(key);
  return entry;
}
function clearRoomSpeculativeCache(accountId: string, room: string) {
  const legacyKey = `${accountId}:${room}`;
  const prefix = `${legacyKey}:`;
  speculativeCache.delete(legacyKey);
  for (const k of [...speculativeCache.keys()]) {
    if (k.startsWith(prefix)) speculativeCache.delete(k);
  }
}

const NON_PRIMARY_ASR_LEXICON_RE = /^(?:(?:请)?(?:把|将).{1,24}(?:加到|加进|加入|添加到)(?:我的|个人)?(?:语音)?识别热词(?:表|库)?|(?:(?:请)?(?:从|在)(?:我的|个人)?(?:识别)?热词(?:表|库)?(?:里|中)?(?:删除|移除|删掉)|(?:删除|移除)(?:识别)?热词).{1,24})$/u;
const NON_PRIMARY_MSG_DRAFT_RE = /^(?:(?:帮我|请)?(?:拟一句|拟一条(?:消息)?|起草一条(?:消息)?|起草消息|拟短信)[，,：:\s]*.{1,500}|确认发送(?:第(?:[0-9]{1,8}|[一二三四五六七八九十])版)?|(?:查|看|核对)(?:一下)?(?:这条|第[0-9]{1,8}版)?(?:消息)?发送回执|用原编号重试发送第(?:[0-9]{1,8}|[一二三四五六七八九十])版|取消发送|取消(?:这份)?(?:消息|短信)草稿)$/u;
function isExplicitHomeCommand(raw: string): boolean {
  const t = raw.replace(/[，,。？?！!、\s]/gu, '').replace(/^小可/u, '').replace(/^(?:麻烦|请|帮我|请帮我|麻烦帮我)+/u, '');
  if (/如果|假如|要不要|怎么|怎么做|能不能教|不要|别关|别开|告诉|如何|假设|说一句|举例|能否|可不可以|可以吗|好吗|[“”「」]/u.test(t)) return false;
  const noun = '(?:灯|灯带|插座|开关|风扇|台灯|吊灯|落地灯)';
  return new RegExp('^(?:看一下|看看|看下|查询|查一下|查看)?(.+?' + noun + '|' + noun + ')(?:现在)?(?:是开还是关|亮着吗|开着吗|关着吗|的?状态|是什么状态|开了没)$', 'u').test(t)
    || new RegExp('^(?:把|将)(.+?' + noun + '|' + noun + ')(?:给我)?(打开|开启|关掉|关闭|关上|关了)(?:吧|一下)?$', 'u').test(t)
    || new RegExp('^(打开|开启|开|关掉|关闭|关上|关)(?:一下)?(.+?' + noun + '|' + noun + ')(?:吧)?$', 'u').test(t);
}
function isExplicitMessageDraftCommand(raw: string): boolean {
  return NON_PRIMARY_MSG_DRAFT_RE.test(raw.trim().replace(/[。！!]+$/u, '').trim());
}
function isExplicitAsrLexiconCommand(raw: string): boolean {
  return NON_PRIMARY_ASR_LEXICON_RE.test(raw.trim().replace(/[。！？!?，,\s]+$/u, ''));
}

function persist(tenant: TenantContext, session: string, user: string, reply: Reply, voiceTurn:number|null) {
  const {text: answer, excluded} = reply;
  const replyFeedback = isReplyFeedback(user);
  const [feedback,assistant] = conversationStore.addTurn({
    account_id: tenant.accountId, session_id: session, memory_excluded: excluded || replyFeedback,
  }, user, answer, !!reply.feedbackEligible && !replyFeedback);
  try { tenant.memory.recordTrace(session,feedback.id,assistant.id,reply.route??reply.tool??'direct',voiceTurn,reply.style??null,reply.modelReceipt); }
  catch { report('turn_trace_failed'); }
  try { tenant.memory.recordRecall(assistant.id,reply.selection,reply.tool==='memory'); }
  catch { report('recall_receipt_failed'); }
  if (excluded) return assistant.id;
  const recentTurns=conversationStore.list({ accountId: tenant.accountId, sessionId: session, limit: 12 });
  const recent = tenant.memory.filterSnapshot(recentTurns);
  // Inspect adjacency before removing excluded turns: a tool response breaks the pair.
  const [, actualFeedback, priorReply, priorRequest] = recent;
  const paired = actualFeedback?.id === feedback.id && priorReply?.role === 'assistant' && priorRequest?.role === 'user'
    && recentTurns[2]?.id===priorReply.id && recentTurns[3]?.id===priorRequest.id;
  if (replyFeedback) {
    if (paired) {
      try { storyFeedback.record(tenant.accountId,priorRequest,priorReply,feedback); }
      catch { report('story_feedback_failed'); }
    }
    return assistant.id;
  }
  const adjacent = paired && !priorReply.memory_excluded && !priorRequest.memory_excluded;
  // Older binaries persisted pure feedback without an exclusion flag. Keep those
  // pairs out of subsequent extraction windows without rewriting the transcript.
  const snapshot = recent.filter((row, index) => {
    const request = row.role === 'user' ? row : recent[index + 1];
    return !row.memory_excluded && request?.role === 'user' && !isReplyFeedback(request.text);
  }).reverse()
    .map((row) => ({ role: row.role, content: row.text, id: row.id, ts:row.ts }));
  const compactForExtract = user.replace(/[，。！？、?！,!.\s~～…]/gu, '');
  if (compactForExtract.length <= 7 && TRIVIAL_NO_FACT_RE.test(compactForExtract)) return assistant.id;
  const decision = scheduler.onTurn(tenant.accountId, tenant.owner.role, user, snapshot.filter((t) => t.role === 'user').length);
  if (!decision.run) return assistant.id;
  if (tenant.extractionPending >= 12) {
    report('extract_backpressure_skip');
    return assistant.id;
  }
  const snapshotRevision = tenant.memory.revision;
  tenant.extractionPending++;
  tenant.extraction = tenant.extraction.then(async () => {
    await waitForTenantExtractIdle(tenant);
    if (snapshotRevision !== tenant.memory.revision) return;
    await withExtractSemaphore(async () => {
      if (snapshotRevision !== tenant.memory.revision) return;
      const remaining = tenant.memory.filterSnapshot(snapshot.slice(-decision.windowMessages));
      if (!remaining.some(row => row.id === feedback.id)) return;
      const previousReplyId = adjacent && remaining.some(row => row.id === priorReply.id) ? priorReply.id : undefined;
      await extractAndPersist(
        tenant.accountId, remaining, session, {
          reason: decision.reason, previousReplyId,
          relationValence: relationshipFeedback(user, !!previousReplyId && conversationStore.canRateReply(previousReplyId, tenant.accountId)),
        },
      );
      // Defense-in-depth: never allow a late or replayed extraction to resurrect tombstoned/masked facts.
      tenant.memory.purgeTombstonedAfterExtraction();
    });
  }).catch(() => report('extract_failed')).finally(() => { tenant.extractionPending--; });
  return assistant.id;
}

function report(event: string) {
  process.stderr.write(JSON.stringify({ service: 'personal-brain', event }) + '\n');
}

async function querySearch(tenant: TenantContext, query: string, room: string, signal: AbortSignal, onSearch?: () => void, store = true, rememberResult = true, onTask?: (id:string)=>void): Promise<SearchResult> {
  const empty = (text: string) => ({ text, sources: [] });
  if (!query || /^(?:一下|一下子|个|这个|那|那个|天气|深|北|上)[。！？?\s]*$/u.test(query)) {
    return empty(query === '天气' ? '你想查哪个城市的天气？' : '你想查什么？');
  }
  try {
    if (privateSearch.test(query)) throw new Error('private_query');
    query = validateQuery(publicMarketNewsQuery(query));
  }
  catch { return empty('这条查询不能直接发到网上，可以换一个不含个人信息的公开问题。'); }
  if(tempSessions.isExternalSearchBlocked(room)) return empty('本通已关闭外部查询。');
  const tenantTools = admin.toolsFor(tenant.accountId);
  const weatherRequest = weatherIntent(query);
  const searchAllowed = tenantTools.search && !tempSessions.isExternalSearchBlocked(room);
  if (!(weatherRequest ? tenantTools.weather : searchAllowed)) {
    return empty(weatherRequest ? '私人后台已关闭天气查询。' : '已关闭外部搜索，本次不会发出外部查询请求。');
  }
  if (weatherRequest?.unsupported) return empty('可以查今天、明天或后天的天气预报，空气质量只支持今天的实况。你想查哪一种？');
  if (weatherRequest?.ambiguous) return empty('有好几个地方同名，可以加上省或市吗？');
  if (weatherRequest && !weatherRequest.request) return empty('你想查哪个城市的天气？');
  const marketNews = marketNewsIntent(query);
  if (!comparisonIndex(query) && !cnMarket(query) && !weatherRequest && (!marketNews || marketNews === 'other-market') && !domesticBulletin(query) && !cctvNews.supports(query) && !officialSearchKey() && !relaySearchEnabled) {
    return empty('目前可查央视国内新闻和航天动态，这个主题暂时没有可用的查询来源。');
  }
  // Temporary conversations (store=false) must never persist search queries into search.sqlite.
  if (!store && !isDiagnosticRoom(room)) {
    try {
      signal.throwIfAborted();
      onSearch?.();
      const createdAt = Date.now();
      return await executeSearchCore(tenant, query, signal, createdAt, createdAt + 20_000, room);
    } catch {
      signal.throwIfAborted();
      return empty('这次没能查到可核实的来源，可以稍后再试。');
    }
  }
  const taskOwner: SearchOwner = { subject: tenant.accountId, session: room };
  let task;
  const delivery = randomUUID();
  try {
    signal.throwIfAborted();
    task = tasks.submit(taskOwner, { turn: delivery, query, protocol: 1, phase: 'committed' });
    onTask?.(task.id);
    if (task.status === 'queued' || task.status === 'running') onSearch?.();
    while (task.status === 'queued' || task.status === 'running') {
      await delay(100, undefined, { signal });
      tasks.tick();
      task = tasks.get(taskOwner, task.id);
    }
    signal.throwIfAborted();
    if (task.status === 'ready' || task.status === 'failed') {
      const claimed = tasks.handoffToChat(taskOwner, task.id, delivery);
      if (rememberResult && claimed.result?.sources.length) {
        if (latestSearch.size >= 100) latestSearch.delete(latestSearch.keys().next().value!);
        latestSearch.set(room, {id:task.id,tool:weatherRequest?'weather':'search'});
      }
      if (claimed.result) {
        report('search_' + (claimed.result.sources.length ? 'cited' : 'no_evidence') + '_ms=' + ((task.readyAt ?? Date.now()) - task.createdAt));
        return claimed.result;
      }
    }
    report('search_no_result' + (task.failure ? ':' + task.failure.stage + ':' + task.failure.reason : ''));
    return empty('这次没能查到可核实的来源，可以稍后再试。');
  } catch {
    if (task) tasks.cancel(taskOwner, task.id);
    signal.throwIfAborted();
    return empty('这次没能查到可核实的来源，可以稍后再试。');
  }
}

type Reply = {
  dialogue?:DialogueTurnMetadata;
  document?:DocumentCitation|{cleared:true}; operation?:{verified:boolean;transaction?:string;steps?:{number:number;action:string;status:string;dependsOn?:number}[]}; modelReceipt?:PersonalModelReceipt;
  text: string; route?:string; style?:string; committedReplyId?:string|null;
  sources?: SearchResult['sources']; tool?: string; excluded: boolean; feedbackEligible?: boolean;
  selection?:{memoryIds:string[];sourceIds:string[];itemIds?:string[]};
  delivery?: DeliveryProfile;
  skipPersist?: boolean;
  privacy?: { temporary: boolean; externalSearchEnabled: boolean; retentionNotice: string; cloudSpeechBoundary: string; unverifiedRetention: readonly string[] };
};

async function answer(tenant: TenantContext, room: string, messages: TextTurn[], store: boolean, signal: AbortSignal,
  onText: (text: string) => Promise<void>, onSearch?: () => void, voice = false, suppressCue?: () => void, voiceTurn:number|null=null, requestId?:string, onDelivery?:(profile:DeliveryProfile, translation?:{source:string;translated:string})=>Promise<void>, onTask?:(id:string)=>void): Promise<Reply> {
  const { owner: tenantOwner, memory, listsStore, notesStore, turnDeletion, handoff, routines } = tenant;
  const tenantTools = () => admin.toolsFor(tenant.accountId);
  let raw = messages.at(-1)!.content;
  const trailingUser = messages.slice(0, -1).findLast(t => t.role === 'user')?.content ?? '';
  const trailingAssistant = messages.slice(0, -1).findLast(t => t.role === 'assistant')?.content ?? '';
  // A landmark or provider reply only completes the immediately preceding question.
  const topicSwitch=startsNewTopic(raw, trailingUser, trailingAssistant);
  const pendingPlace=followups.get(room);
  const mapRequest=!topicSwitch && pendingPlace?.place && pendingPlace.expires>=Date.now() ? pendingPlace.place : undefined;
  if(pendingPlace?.place)followups.delete(room);
  const {sources:priorReports,text:priorPublicAnswer}=reports.take(room);
  const previousWord = tenant.isPrimary ? takeWordCandidate(room) : undefined;
  if(topicSwitch){
    if (tenant.isPrimary) messageDrafts.cancel(room);
    memory.clearRoomPending(room);
    listsStore.clearRoomState(room);
    tempSessions.consumePendingDelete(room,nowMs());
    clearPendingStyle(tenantOwner.accountId,room);
    followups.delete(room);
  }
  const effectiveStore = store && !tempSessions.isTemporary(room);
  const currentNow = nowMs();
  const buildPrivacy = () => (!store || tempSessions.isTemporary(room)) ? {
    temporary: true,
    externalSearchEnabled: tenantTools().search && !tempSessions.isExternalSearchBlocked(room),
    retentionNotice: PRIVACY_BOUNDARIES.temporaryRetentionNotice,
    cloudSpeechBoundary: PRIVACY_BOUNDARIES.cloudSpeechBoundary,
    unverifiedRetention: PRIVACY_BOUNDARIES.unverifiedRetention,
  } : undefined;

  // Scenario 17: Privacy controls (temporary mode toggle, external search toggle, exact turn deletion preview/confirm).
  const privacyCmd = parsePrivacyCommand(raw, tempSessions.hasPendingDelete(room, currentNow));
  if (privacyCmd) {
    const sayPrivacy = async (text: string, skipPersist = true): Promise<Reply> => {
      signal.throwIfAborted();
      await onText(text);
      return { text, tool: 'privacy', excluded: true, skipPersist, privacy: buildPrivacy() };
    };
    if (privacyCmd.op === 'temp_start') {
      tempSessions.setTemporary(room, true);
      handoff.save(room,handoffContext(tenant, room));
      background.cancelRoom(room);
      dialogue.clearRoom(room); followups.delete(room);
      const visibility = privacyCmd.explainRetention ? '后台仍可看到此前已保存的记录和不含谈话正文的运行指标。' : '';
      return sayPrivacy('已开启临时谈话。' + PRIVACY_BOUNDARIES.temporaryRetentionNotice + visibility + PRIVACY_BOUNDARIES.cloudSpeechBoundary + '云服务是否留存无法由本机核验。', true);
    }
    if (privacyCmd.op === 'temp_stop') {
      tempSessions.setTemporary(room, false);
      handoff.save(room,handoffContext(tenant, room));
      dialogue.clearRoom(room); followups.delete(room);
      return sayPrivacy('已退出临时谈话，后续对话恢复正常保存。', true);
    }
    if (privacyCmd.op === 'search_block') {
      tempSessions.setExternalSearchBlocked(room, true);
      handoff.save(room,handoffContext(tenant, room));
      background.cancelRoom(room);
      return sayPrivacy('已关闭本通话的外部搜索，外部查询请求将被阻断。' + PRIVACY_BOUNDARIES.cloudSpeechBoundary, true);
    }
    if (privacyCmd.op === 'search_allow') {
      tempSessions.setExternalSearchBlocked(room, false);
      handoff.save(room,handoffContext(tenant, room));
      return sayPrivacy(tenantTools().search ? '已恢复本通话的外部搜索。' : '已解除本通话的搜索限制。私人后台仍关闭外部搜索。', true);
    }
    if (privacyCmd.op === 'status') {
      const searchOn = tenantTools().search && !tempSessions.isExternalSearchBlocked(room);
      const modeText = effectiveStore ? '当前为正常保存模式。' : PRIVACY_BOUNDARIES.temporaryRetentionNotice;
      return sayPrivacy(`${modeText}外部搜索当前${searchOn ? '已开启' : '已关闭'}。${PRIVACY_BOUNDARIES.cloudSpeechBoundary}`, true);
    }
    if (privacyCmd.op === 'delete_last_preview') {
      const targetId = turnDeletion.latestDeletableTurnId(room);
      if (!targetId) return sayPrivacy('当前通话没有已保存的可删原话轮次。', true);
      const preview = turnDeletion.preview(targetId);
      if (!preview) return sayPrivacy('未找到可删除的原话轮次。', true);
      tempSessions.setPendingDelete(room, targetId, deletionFingerprint(preview), currentNow);
      const coverage=(preview.turn.pairVerified?'':'问答配对无法核实，只清理可识别的这条消息。')+'未关联的搜索任务会保留。';
      return sayPrivacy(
        `将删除原话${preview.turn.messageIds.length}条、派生记忆${preview.derived.facts.length + preview.derived.memoryItems.length + preview.derived.interests.length + preview.derived.growthEvents.length + preview.derived.styleExamples.length}条、诊断${preview.derived.traceReceipts + preview.derived.recallReceipts + preview.diagnostics.extractionLogs + preview.diagnostics.toolResults + preview.diagnostics.searchTasks}条。${coverage}说“确认删除”即可清理，或说“取消删除”放弃。这次只清理私人大脑运行库。既有备份不会随之更新，云供应商留存无法由本机核验。`,
        true,
      );
    }
    if (privacyCmd.op === 'delete_last_cancel') {
      tempSessions.consumePendingDelete(room, currentNow);
      return sayPrivacy('好的，已取消删除。', true);
    }
    if (privacyCmd.op === 'delete_last_confirm') {
      const pending = tempSessions.consumePendingDelete(room, currentNow);
      if (!pending) return sayPrivacy('当前没有待删除的原话轮次。', true);
      const completed = tenant.extraction.then(() => {
        signal.throwIfAborted();
        return turnDeletion.deleteTurn(pending.turnId,current=>{
          if(deletionFingerprint(current)!==pending.fingerprint)throw Error('turn_preview_changed');
        });
      });
      tenant.extraction = completed.then(() => {}, () => {});
      let receipt;
      try {receipt=await completed;} catch(error){
        if(error instanceof Error && error.message==='turn_preview_changed')return sayPrivacy('删除范围已变化，请重新预览后再确认。');
        throw error;
      }
      if (!receipt) return sayPrivacy('未找到对应的原话轮次。', true);
      recall.clearRoomCache(room, tenant.accountId);
      clearRoomSpeculativeCache(tenant.accountId, room);
      dialogue.clearRoom(room); followups.delete(room);
      memory.clearRoomPending(room);
      return sayPrivacy(
        `已清理该轮原话${receipt.deleted.messages}条、派生记忆${receipt.deleted.facts + receipt.deleted.memoryItems + receipt.deleted.interests + receipt.deleted.growthEvents + receipt.deleted.styleExamples}条及可删诊断${receipt.deleted.traceReceipts + receipt.deleted.recallReceipts + receipt.deleted.extractionLogs + receipt.deleted.toolResults + receipt.deleted.searchTasks}条。这次只清理私人大脑运行库。既有备份不会随之更新，云供应商留存无法由本机核验。`,
        true,
      );
    }
  }

  const rawHistory = messages.slice(0, -1);
  const history = effectiveStore
    ? memory.replyHistory(room, rawHistory)
    : (/^pv-[a-f0-9]{32}$/.test(room) || !rawHistory.length ? tempSessions.getTempHistory(room, currentNow) : rawHistory);

  const runDialogue=async (text:string) => dialogue.handleTurn({
    room, userText:text, history, store:effectiveStore, signal, ownerId:tenantOwner.accountId,
    tools: tenantTools(), now:currentNow, allowNetwork: !noWeb.test(text) && !tempSessions.isExternalSearchBlocked(room),
    callbacks:{runWeather:(req:PlaceWeatherRequest,sig:AbortSignal)=>{
      const metric={current:'实时天气',aqi:'空气质量',forecast:'天气'}[req.metric];
      return querySearch(tenant, req.place+['今天','明天','后天'][req.day_offset]+metric,room,sig,onSearch,effectiveStore,true,onTask);
    }},
  });
  const fromDialogue=(out:Extract<NonNullable<Awaited<ReturnType<typeof runDialogue>>>,{handled:true}>):Reply=>({
    text:out.text,tool:out.tool,sources:out.sources,excluded:out.excluded,route:out.route,dialogue:out.metadata,
    skipPersist:out.metadata?.simulated || out.metadata?.holdingFragment,
    feedbackEligible:out.feedbackEligible,privacy:buildPrivacy(),
    modelReceipt:out.modelReceipt ? {locked:process.env.BRAIN_STRICT_LLM_MODEL || null,profile:out.modelReceipt.profile,
      requested:out.modelReceipt.requestedModel,reported:out.modelReceipt.responseModel} : undefined,
  });
  if(dialogue.isPracticeActive(room)){
    const result=await runDialogue(raw);
    if(result?.handled){signal.throwIfAborted(); await onText(result.text);return fromDialogue(result);}
    if(result?.rewrittenText) raw=result.rewrittenText;
  }
  // A correction about a glyph refers to the current dictionary lookup. Phrases such
  // as “我说的是填空的填” also resemble a general request about the owner's memory.
  if(parseHanziQuery(raw,dialogue.getRoomState(room)?.hanziSlot)){
    const result=await runDialogue(raw);
    if(result?.handled){signal.throwIfAborted();await onText(result.text);return fromDialogue(result);}
  }
  if (tenant.isPrimary) {
    const wordResult=await correctedRecognition(room,raw,previousWord,effectiveStore,requestId,signal);
    if(wordResult) {
      signal.throwIfAborted();
      await onText(wordResult.text);
      return {text:wordResult.text,tool:'asr_words',excluded:true,privacy:buildPrivacy(),
        ...(wordResult.revision!==undefined?{operation:{verified:true,transaction:'asr-words-'+wordResult.revision}}:{})};
    }
  } else if (isExplicitAsrLexiconCommand(raw)) {
    const text = '当前账号未开通私人识别热词库修改。';
    signal.throwIfAborted();
    await onText(text);
    return { text, tool: 'asr_words', excluded: true, privacy: buildPrivacy(), operation: { verified: false } };
  }
  // Scenario 10: Explicit single- or multi-dimension feedback on the preceding reply.
  const feedbackAck = replyFeedbackAcknowledgement(raw);
  if (feedbackAck) {
    signal.throwIfAborted();
    await onText(feedbackAck);
    return {text: feedbackAck, excluded:false, route:'feedback', privacy: buildPrivacy()};
  }

  const prior = followups.get(room);
  followups.delete(room);
  const context = prior && prior.expires >= Date.now() ? prior : undefined;
  const spoken = spokenClock(raw);
  const queryRemember = parseQueryAndRemember(raw);
  const command = (spoken.remember || queryRemember) ? undefined : (memory.resolveCommand(room, raw, currentNow) ?? (effectiveStore ? memory.dateLabelCommand(room,raw,currentNow) : undefined));
  const style = !command || command.op === 'clarify' ? resolvePersonalStyle(tenantOwner.accountId, raw, effectiveStore, history, room) : undefined;
  let user = style?.request || raw;
  const limit = briefReplyLimit(tenantOwner.accountId, user, effectiveStore, style);
  const delivery = resolveDeliveryProfile(tenantOwner.accountId, effectiveStore, style, limit);
  if (voice && (delivery.speechRate !== 'normal' || delivery.motionIntensity !== 'normal')) await onDelivery?.(delivery);
  if (limit) suppressCue?.();
  const styleNames={default:'默认',quiet:'简短',chatty:'健谈',funny:'幽默'};
  const appliedStyle=style?.key && (style.policyLine || style.reply) ?
    (style.temporary?'仅本轮':'长期')+' · '+styleNames[style.key] : undefined;
  const direct = async (text: string, tool?: string, sources?: SearchResult['sources']): Promise<Reply> => {
    signal.throwIfAborted();
    if (limit) text = briefToolSpeech(text, tool, limit);
    await onText(text);
    return { text, sources, tool, excluded: true, style:appliedStyle, delivery, privacy: buildPrivacy() };
  };
  if(/(?:(?:这一轮|现在|当前|我(?:的|现在的|眼前的)|这张)(?:屏幕上?|截图|图片里?)|这张图|^屏幕上).{0,22}(?:显示|开关|按钮|错误码|字符|写的|什么字|哪边|什么位置|有什么)/u.test(raw))
    return direct('这轮没有收到截图。可以点选单张图片，预览后把问题和图片一起发送。','vision');
  const bg=backgroundAction(raw);
  const link=parseLinkRequest(raw);
  if(link && !bg) {
    if(!tenantTools().search || tempSessions.isExternalSearchBlocked(room) || noWeb.test(raw))
      return direct('这轮已关闭外部查询。','search');
    if(link.kind==='ambiguous') return direct('你想读哪一个链接？请指定序号或发单个网址。','search');
    if(link.kind==='url' && /(?:^|\s)-?site:/iu.test(raw))
      return direct('请将站内搜索和单个网页链接分开查询。','search');
    const target=link.kind==='url'?link.url:priorReports[link.index]?.url;
    if(!target) return direct('上一轮没有这个序号的出处，可以把链接发给我。','search',priorReports);
    const url=publicWebUrl(target);
    if(!url) return direct('我只能读公开网页，请提供不含账号信息的公开链接。','search');
    let question:string;
    try {
      const topic=link.kind==='source' ? link.question.replace(/(?:刚才|刚刚|上轮|上一轮)(?:的|说的|提到的)?(?=第)/u,'') : link.question;
      question=validateQuery(topic);
      if(privateSearch.test(question)) throw new Error('private_query');
    }
    catch {return direct('请用一个不含个人信息的公开问题来问这篇网页。','search');}
    const key=officialSearchKey();
    if(!key)return direct('私人后台还没有可用于读取网页的 DeepSeek 配置。','search');
    onSearch?.();
    try {
      const result=await officialAnswer(question,key,signal,url,link.kind==='source'?priorPublicAnswer:'',
        link.kind==='source'?priorReports[link.index]?.published_at:undefined);
      return direct(result.sources.length?result.text:'这篇网页的正文里没有足够依据回答这个问题。','search',result.sources);
    }catch{
      signal.throwIfAborted();
      return direct('这次没能核实网页内容，可以稍后再试。','search');
    }
  }
  const place=await nearby(raw,signal,tenantTools().search && !tempSessions.isExternalSearchBlocked(room) && !noWeb.test(raw),currentNow,undefined,mapRequest);
  if(place){
    if(place.followup)remember(room,{place:place.followup});
    return {...await direct(place.text,'search',place.sources),skipPersist:true};
  }
  const dateKind=reportDateKind(raw);
  const needsArticleDate=(source:OriginalSource)=>source.search_index_date && !source.published_at &&
    (dateKind==='published_at' || (dateKind==='event_date' && !source.event_date && source.quote));
  if(priorReports.some(needsArticleDate) &&
      tenantTools().search && !tempSessions.isExternalSearchBlocked(room) && !noWeb.test(raw)){
    const key=officialSearchKey();
    if(key){
      onSearch?.();
      const deadline=AbortSignal.any([signal,AbortSignal.timeout(4500)]);
      await Promise.all(priorReports.map(async (source:OriginalSource)=>{
        if(!needsArticleDate(source))return;
        try{
          const page=await fetchOfficial(source.url,key,deadline);
          const date=articlePublication(page.content);
          if(date) Object.assign(source,reportSource(source.title,source.url,date,source.quote));
          report('deepseek_fetch_content');
        }catch{signal.throwIfAborted();}
      }));
    }
  }
  const reportReply=reports.answer(raw,priorReports);
  if(reportReply) return direct(reportReply.text,'search',reportReply.sources);
  if(bg){
    if(bg.kind==='start'){
      if(!tenantTools().search || tempSessions.isExternalSearchBlocked(room) || noWeb.test(raw))
        return direct('本通已关闭外部查询，没有启动后台任务。','search_cancel');
      if(!bg.query) return direct('你想让我在后台查什么？','search');
      let query:string;
      try {query=validateQuery(bg.query); if(privateSearch.test(bg.query)) throw new Error('private_query');}
      catch {return direct('请给我一个不含个人信息的公开查询主题。','search');}
      const id=background.start(room,query,effectiveStore,requestId,tenant.accountId);
      return direct(id?'我在后台查，任务号'+id.split('').join(' ')+'。':'当前后台队列已满，请稍后再试。','search');
    }
    const result=background.command(room,bg,effectiveStore,tenant.accountId);
    return direct(result.text,bg.kind==='cancel'?'search_cancel':'search',result.sources);
  }
  const doc=documents.answer(room,raw);
  if(doc) return {...await direct(doc.text,'document'),document:doc.citation ?? (doc.cleared ? {cleared:true} : undefined)};
  if (tenant.isPrimary) {
    const message=await messageDrafts.handle(room,raw,effectiveStore,signal,requestId);
    if(message) return {...await direct(message.text,'message_draft'),operation:{verified:message.verified,transaction:message.transaction}};
  } else if (isExplicitMessageDraftCommand(raw)) {
    return {...await direct('当前账号未开通私人消息草稿与发送通道。','message_draft'),operation:{verified:false}};
  }
  const routine=await routines.handle(room,raw,effectiveStore,signal,requestId);
  if(routine) return {...await direct(routine.text,'routine'),operation:{verified:routine.verified,transaction:routine.transaction,steps:routine.steps}};
  if (tenant.isPrimary) {
    const homeReply=await home.handle(room,raw,signal,requestId);
    if (homeReply) return {...await direct(homeReply.text,'home'),operation:{verified:homeReply.verified,transaction:homeReply.transaction}};
  } else if (isExplicitHomeCommand(raw)) {
    return {...await direct('当前账号未绑定智能家居设备。','home'),operation:{verified:false}};
  }
  if (/^(?:(?:请问|小可)[，, ]*)?(?:刚才|上(?:一|个)?(?:轮|次|句)|刚刚).{0,12}(?:(?:用|是|走|调).{0,5}(?:哪|什么).{0,4}(?:版|型号|模型)|查过资料|用过工具)/u.test(raw)) {
    const last=effectiveStore ? memory.lastRoute(room) : null;
    if (!last?.route) return direct('这通没有可核对的上一轮回执。','route_receipt');
    const model=last.model;
    const routeLabel:Record<string,string>={clock:'时钟',weather:'天气',search:'搜索',memory:'记忆查询',model:'模型回答',
      model_unavailable:'模型不可用',memory_action:'记忆操作',direct:'直接回答'};
    const path=routeLabel[last.route] ?? last.route;
    const evidence=model?.reported ? '上游回包型号是 '+model.reported+'。'
      : model?.requested ? '请求的型号是 '+model.requested+'，上游回包型号缺测。' : '没有上游型号回执。';
    return direct('上一轮记录为'+path+'。'+evidence,'route_receipt');
  }

  // Scenario 11: Two-step “query verified fact/date first, then persist once with requestId”.
  if (queryRemember) {
    const tools = tenantTools();
    if (!tools.clock) return direct('私人后台已关闭时间查询，没有查到日期，也没有保存记忆。', 'clock');
    const clockReq = resolveClock(queryRemember.queryText, history.filter(turn => turn.role === 'user').map(turn => spokenClock(turn.content).text));
    if (!clockReq) return direct('我没有查到这个地点的日期，因此没有保存记忆。', 'clock');
    if (clockReq.kind !== 'clock') return direct(answerClock(clockReq, currentNow) + '日期尚未确认，所以我还没有记下来。', 'clock');
    let clockText: string;
    try { clockText = answerClock(clockReq, currentNow); }
    catch { return direct('查询日期时出错，没有查到有效日期，也没有保存记忆。', 'clock'); }
    const resolvedDate = extractResolvedDate(clockText);
    if (!resolvedDate) return direct('查询到的日期结果不完整，因此没有保存记忆。', 'clock');
    if (!effectiveStore) return direct(`${clockText}当前是临时对话，我没有把这一天保存为长期记忆。`, 'clock');
    const completed = tenant.extraction.then(() => {
      signal.throwIfAborted();
      return memory.applyWithReceipt(
        {op:'set', facts:[{kind:'fact', topic:queryRemember.label, value:resolvedDate, quote:queryRemember.quote, speaker:'user', subject:'owner'}]},
        room, raw, undefined, voiceTurn, {requestId, now: currentNow},
      );
    });
    tenant.extraction = completed.then(() => {}, () => {});
    let receipt: ReturnType<typeof memory.applyWithReceipt>;
    try { receipt = await completed; }
    catch {
      signal.throwIfAborted();
      report('memory_action_failed');
      return direct(`我查到${clockText}但这次保存记忆失败了，还没有记下来。`, 'memory');
    }
    recall.clearRoomCache(room, tenant.accountId);
    clearRoomSpeculativeCache(tenant.accountId, room);
    return {...await direct(`${clockText}已经记下，你的${queryRemember.label}是${resolvedDate}。`, 'memory_action'), committedReplyId: receipt.replyId};
  }

  if (command && !(command.op === 'clarify' && style && !style.consume)) {
    if (!effectiveStore) return direct('这次是临时对话，不能修改长期记忆。','memory_action');
    if (command.op === 'clarify') return direct(command.text, 'memory');
    const completed = tenant.extraction.then(() => {
      signal.throwIfAborted();
      return memory.applyWithReceipt(command,room,raw,undefined,voiceTurn,{requestId,now:currentNow});
    });
    tenant.extraction = completed.then(() => {}, () => {});
    let receipt: ReturnType<typeof memory.applyWithReceipt>;
    try { receipt = await completed; }
    catch { signal.throwIfAborted(); report('memory_action_failed'); return direct('这次没有成功修改记忆。','memory'); }
    recall.clearRoomCache(room, tenant.accountId);
    clearRoomSpeculativeCache(tenant.accountId, room);
    return {...await direct(receipt.text, 'memory_action'),committedReplyId:receipt.replyId};
  }
  if (style?.reply) return direct(style.reply, 'style');

  // Scenarios 21 & 22: Dictated notes/drafts and lists (strictly separated from owner preferences).
  const dbNoteHistory = effectiveStore
    ? memory.filterSnapshot(conversationStore.list({ accountId: tenantOwner.accountId, sessionId: room, limit: 8 }))
      .reverse()
      .map(row => ({ role: row.role, content: row.text }))
    : [];
  const noteHistory = dbNoteHistory.some(t => t.role === 'user') ? dbNoteHistory : history;
  const noteReply = notesStore.handleVoice(room, raw, effectiveStore, noteHistory);
  if (noteReply) {
    const reply = await direct(noteReply.text, 'notes');
    if (noteReply.savedNoteId) reply.operation = {verified:true,transaction:noteReply.savedNoteId};
    return reply;
  }
  const listReply = listsStore.handleVoice(room, raw, effectiveStore, requestId, currentNow);
  if (listReply) return direct(listReply.text, 'lists');

  // Answer questions about personal facts from the owner's evidence, before chat or any public lookup.
  const explicitLookup = searchPrefix.test(user) && !noWeb.test(user);
  const used=new Map<string,ReturnType<typeof recall.evidence>[number]>();
  if (asksFirstContact(user, history)) {
    const text = effectiveStore ? firstContactAnswer(relationStateStore.getState(tenantOwner.accountId)?.first_seen_at, currentNow, user)
      : '这次是临时对话，我没有读取你的首次互动日期。';
    return direct(text, 'memory');
  }
  const tempInSessionRef = !effectiveStore && history.length > 0 && /(?:刚才|刚刚|上一句|这通|临时)/u.test(user);
  const recalled = (explicitLookup || tempInSessionRef) ? undefined : recall.answer(tenantOwner.accountId, user, effectiveStore, used, {room, now: currentNow});
  if (recalled !== undefined) return {...await direct(recalled,'memory'),selection:{
    memoryIds:[...used.keys()],sourceIds:[...used.values()].map(e=>e.sourceMsgId??'')}};

  const handled=await runDialogue(user);
  if(handled?.handled){
    const result=fromDialogue(handled);
    const translation=handled.metadata?.translation;
    if(voice && translation?.ok && translation.playback && translation.bilingual){
      const rate=translation.playback.rate==='slow'?'slow':delivery.speechRate;
      await onDelivery?.({...delivery,speechRate:rate},{source:translation.bilingual.source,translated:translation.bilingual.translated});
      signal.throwIfAborted();
      await onText(translation.playback.text);
      return {...result,delivery:{...delivery,speechRate:rate}};
    }
    const spokenReply=await direct(result.text,result.tool,result.sources);
    return {...spokenReply,...result,text:spokenReply.text};
  }
  if(handled?.rewrittenText)user=handled.rewrittenText;
  const question = user === raw ? spoken : spokenClock(user);
  const clock = resolveClock(question.text, history.filter(turn => turn.role === 'user')
    .map(turn => spokenClock(turn.content).text));
  const tools = tenantTools();
  const effectiveSearchAllowed = tools.search && !tempSessions.isExternalSearchBlocked(room);
  const effectiveTools = {...tools, search: effectiveSearchAllowed};
  if (clock) {
    if (!tools.clock) return direct('私人后台已关闭时间查询。');
    const note = question.remember && clock.kind === 'clock' && clock.requested === 'date'
      ? (effectiveStore ? '你想把这一天记作什么日子？' : '临时对话不保存日期。') : '';
    return direct(answerClock(clock, currentNow) + note, 'clock');
  }
  if (cancelSearch.test(user)) return direct('好，这轮不继续查询。', 'search_cancel');
  if (resumeSearch.test(user)) {
    const last = latestSearch.get(room);
    if (last && !effectiveTools[last.tool]) return direct('私人后台已关闭这项查询。');
    const result = last ? tasks.searchResult({ subject: tenantOwner.accountId, session: room }, last.id) : undefined;
    return direct(result?.text ?? '这次会话还没有可以接续的搜索结果。', 'search', result?.sources);
  }
  const compact = user.replace(/[，。！？、?！,!.\s]/gu, '');
  if (/^(?:那+)?你(?:能|会|可以|支持)(?:查|用)?导航吗?$/u.test(compact)) return direct(effectiveTools.search?'我可以查询公开的出行信息，目前不能打开手机导航或提供实时转向指引。':'私人后台已关闭联网搜索，我也不能打开手机导航。', 'capabilities');
  if (capability.test(compact) || toolList.test(compact) || /^(?:那+)?你(?:都)?(?:能|会|可以)(?:查询|查|搜)什么(?:呢|啊)?$/u.test(compact)) {
    return direct(capabilities(effectiveTools)+'。', 'capabilities');
  }
  const search = searchPrefix.exec(user);
  const spokenQuery = search ? user.slice(search[0].length).trim() : user;
  if (search && /^(?:点|些|个)?(?:什么|啥)(?:呢|好|好呢|东西|内容|资料)?[。！？!?.\s]*$/u.test(spokenQuery)) {
    return direct('你想查哪方面的内容？比如天气、新闻或者指数行情，告诉我具体主题我就帮你查。');
  }
  const lookupText = automaticLookupText(spokenQuery);
  // Keep explicit web searches available. Scenery and science discussion stay on the
  // ordinary chat path, including the point where the model might request a lookup.
  const allowNetwork = !noWeb.test(user) && (explicitLookup || lookupText !== undefined);
  let query = lookupText ?? spokenQuery;
  const retry = /^(?:那|你|帮我|请|就)*(?:再|重新)(?:查查|查一下|搜搜|搜一下|查|搜)(?:看|吧|呗|呢|啊)*$/u.test(compact);
  if (retry) {
    if (!context?.retry) return direct('你想再查什么？告诉我主题就行。');
    query = context.retry;
  }
  if (context?.weather) {
    if (/^(?:[啊嗯哦诶那好行])*(?:不用(?:不用|了)?|不查了?|算了|没事了?|先不查|不要了)[呀吧呢啊啦]*$/u.test(compact)) {
      return direct('好，那先不查天气啦。');
    }
    if (/^(?:[啊嗯哦诶那])*(?:随便|都可以|都行|你定|随便查(?:一个|个)?|看你的)[呀吧呢啊啦]*$/u.test(compact)) {
      remember(room, {weather: context.weather});
      return direct('告诉我一个城市名我就能马上查，比如北京、上海或者深圳？');
    }
    if (allowNetwork) {
      const place = followupPlace(query);
      if (place) {
        const w = context.weather;
        query = place + ['今天','明天','后天'][w.day_offset] + ({current:'实时天气',aqi:'空气质量',forecast:'天气'}[w.metric]);
      }
    }
  }
  const prevUserInHistory = history.findLast(t => t.role === 'user')?.content ?? '';
  const prevAssistantInHistory = history.findLast(t => t.role === 'assistant')?.content ?? '';
  if (!isGenerativeSwapOne(user, prevUserInHistory, prevAssistantInHistory)
      && /^(?:[啊嗯哦诶那])?(?:还没想到|没想好|没事换一个|换一个|嗯+|哦+|算了|没事|不用了|不用不用)[呀吧呢啊啦]?$/u.test(compact)) {
    return direct(/换/u.test(compact) ? '好，换个话题。' : '好。');
  }
  const marketReply = context?.market && /^(?:那+|看看|就)?(港股|美股)(?:的|呢|吧|呗)*$/u.exec(compact);
  if (marketReply) query = marketReply[1] + '市场最新指数行情，请注明行情时间';
  const market = cnMarket(query);
  if (allowNetwork && market === 'unspecified') {
    if (!effectiveTools.search) return direct('私人后台已关闭联网搜索。');
    remember(room, {market: true});
    return direct('你想了解哪个市场？比如 A 股、港股还是美股。');
  }
  const weatherRequest = weatherIntent(query);
  const automatic = currentFacts.some((pattern) => pattern.test(query)) && !/(?:故事|作文|虚构|编一个|写一首|翻译|模拟|假设|是什么意思|是什么原理)/u.test(query);
  if (allowNetwork && (search || retry || marketReply || market || weatherRequest || comparisonIndex(query) || marketNewsIntent(query) || domesticBulletin(query) || cctvNews.supports(query) || automatic)) {
    if (!effectiveTools[weatherRequest?'weather':'search']) return direct(weatherRequest?'私人后台已关闭天气查询。':'私人后台已关闭联网搜索。');
    const result = await querySearch(tenant, query, room, signal, onSearch, effectiveStore,true,onTask);
    if (weatherRequest?.target && !weatherRequest.request) remember(room, {weather: weatherRequest.target});
    else if (!result.sources.length && !privateSearch.test(query)) {
      try { remember(room, {retry: validateQuery(query)}); } catch { /* Private or invalid text is never retained for retry. */ }
    }
    return direct(result.text, weatherRequest ? 'weather' : 'search', result.sources);
  }
  const clarify = searchDialogueClarification(user);
  if (clarify) return direct(clarify);

  const policy = [style?.policyLine, limit && `当前回答最多${limit}个完整句子。直接说重点，每句尽量不超过四十字，先说结论。`].filter(Boolean).join('\n');
  const brief = limit ? new BriefSpeech(limit) : undefined;
  const instructions = base + '当前工具配置：' + capabilities(effectiveTools) + '。';
  const promptT0 = performance.now();
  const previousUser=history.findLast(turn=>turn.role==='user')?.content??'';
  const selection=effectiveStore ? recall.chatPrompt(instructions,tenantOwner,user,previousUser,false,currentNow,{room,isFirstRoomTurn:history.length===0}) : undefined;
  const prompt=selection?.prompt??instructions;
  const promptMs = Math.round((performance.now() - promptT0) * 10) / 10;
  if (process.env.BRAIN_VERIFY_PROMPT === '1') {
    report(`prompt_rel=${Number(prompt.includes('【小可当下状态·数据】'))} trait=${Number(prompt.includes('【小可对这个主人的相处倾向·数据】'))} quiet=${Number(prompt.includes('主人设定：安静小可'))}`);
  }
  const claimFilter = createSearchClaimFilter(true);
  const parens = createParenFilter();
  const exits = createExitMarkerStripper();
  let text = '';
  const forward = async (value: string) => {
    if (!value) return;
    signal.throwIfAborted();
    text += value;
    if (text.length > 12_000) throw new Error('chat_reply_too_large');
    await onText(value);
  };
  // Use the server's completed history for extraction. Only the current
  // trusted worker's context is used for the voice reply.
  // The model may request a lookup without supplying arguments. Only the user's
  // current, validated words may leave the service as a search query.
  let allowLookup = effectiveTools.search && allowNetwork && !privateSearch.test(user) && Boolean(officialSearchKey() || relaySearchEnabled);
  if (allowLookup) {
    try { validateQuery(user); } catch { allowLookup = false; }
  }
  const quickConversation = voice && !/仔细分析|深入|详细推导|分步推理|深度思考|认真分析|详细分析/u.test(user);
  const modelReceipt: PersonalModelReceipt = { locked:process.env.BRAIN_STRICT_LLM_MODEL || null,
    profile:null, requested:null, reported:null };
  const llmT0 = performance.now();
  let firstDeltaMs: number | null = null;
  for await (const delta of chatDeltas(policy ? `${prompt}\n\n${policy}` : prompt,
    [...stripClockTurns(styleHistory(history)), { role: 'user', content: user }], signal, allowLookup, quickConversation, modelReceipt)) {
    if (firstDeltaMs === null) firstDeltaMs = Math.round(performance.now() - llmT0);
    if ('search' in delta) {
      const result = await querySearch(tenant, user, room, signal, undefined, effectiveStore,true,onTask);
      const remaining = limit && brief ? Math.max(1, limit - brief.count) as 1|2 : undefined;
      await forward(remaining ? briefToolSpeech(result.text, 'search', remaining) : result.text);
      return { text, sources: result.sources, tool: 'search', excluded: true, selection, style:appliedStyle, delivery, modelReceipt, privacy: buildPrivacy() };
    }
    const cleaned = claimFilter.feed(parens.feed(exits.feed(delta.text).text));
    await forward(brief ? brief.feed(cleaned) : cleaned);
    if (brief?.done) break; // chatDeltas.finally cancels and releases the upstream body reader.
  }
  if (!brief?.done) {
    const tail = claimFilter.feed(parens.feed(exits.flush().text) + parens.flush()) + claimFilter.flush();
    await forward(brief ? brief.feed(tail) + brief.finish() : tail);
  }
  if (!text.trim()) throw new Error('chat_empty');
  if (voice) {
    const raceTag = modelReceipt.raceWinner ? `,win=${modelReceipt.raceWinner},hedge=${Number(Boolean(modelReceipt.raceHedged))}` : '';
    report(`voice_llm_ms:prompt=${promptMs},ttft=${firstDeltaMs ?? -1},total=${Math.round(performance.now() - llmT0)},spec=0${raceTag}`);
  }
  style?.consume?.();
  dialogue.recordExternalTurn(room,{userText:user,replyText:text,topic:'chat'});
  return { text, excluded: Boolean(style && !style.consume), feedbackEligible:true, selection, route:'model', style:appliedStyle, delivery, modelReceipt, privacy: buildPrivacy() };
}

const SPECULATIVE_STATEFUL_RE = /(?:记一下|记下来|记住|忘掉|别记|删掉|删除|撤回|备忘|笔记|清单|待办|购物单|草稿|发消息|发微信|发飞书|例程|日常流程|(?:打开|关闭|关掉|关上|开启|调高|调低|调亮|调暗|看看|查一下).{0,10}(?:灯|灯带|台灯|吊灯|落地灯|空调|窗帘|插座|开关|风扇|电视|家庭影院)|(?:灯|灯带|台灯|空调|窗帘|插座|电视)(?:打开|关闭|关掉|关上|开着吗|关着吗|亮着吗|的状态)|提醒我|设个?(?:提醒|闹钟)|日程|日历|闹钟|隐私|临时谈话|临时对话|外部搜索|截图|这张图|屏幕上|文档|PDF|第.{1,4}页|翻译|英文怎么说|中文怎么说|多等我|恢复正常等待|简短点|安静点|健谈|幽默|说话快|说话慢|不对我说的|我刚才说的是|怎么读|笔顺|偏旁|部首|(?:\d|[零一二两三四五六七八九十百千万])[\s]*(?:加|减|乘(?:以)?|除以)[\s]*(?:\d|[零一二两三四五六七八九十百千万])|等于多少|百分之|摄氏度|华氏度|附近.{0,8}(?:咖啡|药店|餐厅|医院|超市|地铁|车站|公园)|上一轮|刚才.{0,8}(?:型号|模型|工具|查过))/u;

function softSpecTextMatches(spec: string, committed: string): boolean {
  const canon = (s: string) => {
    const chars = [...s.normalize('NFKC')];
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      if (/[\p{Z}\s]/u.test(ch)) continue;
      if (ch === '.' && i > 0 && i < chars.length - 1 && /[0-9]/.test(chars[i - 1]!) && /[0-9]/.test(chars[i + 1]!)) {
        out += ch;
        continue;
      }
      if (/\p{P}/u.test(ch)) continue;
      out += ch.toLowerCase();
    }
    return out;
  };
  const a = canon(spec);
  const b = canon(committed);
  if (!a || !b) return false;
  if (a === b) return true;
  const soft = (s: string) => {
    const chars = [...s];
    if (chars.length >= 5 && ['啊', '嗯', '哦', '诶', '哎', '那', '噢'].includes(chars[0]!)) {
      chars.shift();
    }
    if (chars.length >= 4) {
      const last = chars.at(-1);
      if (last === '呀') chars[chars.length - 1] = '啊';
      else if (last === '啦') chars[chars.length - 1] = '了';
      else if (last === '呐') chars[chars.length - 1] = '呢';
    }
    return chars.join('');
  };
  const na = soft(a);
  const nb = soft(b);
  return [...na].length >= 4 && na === nb;
}

function prepareSpeculativeAnswer(
  tenant: TenantContext,
  room: string,
  messages: TextTurn[],
  store: boolean,
  specId?: string,
): ((signal: AbortSignal, onText: (text: string) => Promise<void>, onDelivery?: (profile: DeliveryProfile) => Promise<void>) => Promise<Reply>) | null {
  const { owner: tenantOwner, memory, listsStore, notesStore, routines } = tenant;
  const raw = messages.at(-1)?.content?.trim() ?? '';
  if (!raw || raw.length > 300 || active.has(room)) return null;
  const currentNow = nowMs();
  if (!dialogue.canSpeculate(room, raw, currentNow)) return null;
  const pendingFollowup = followups.get(room);
  if (pendingFollowup && pendingFollowup.expires >= Date.now()) return null;
  if (listsStore.selectedList(room) || notesStore.activeDraft(room) || reportDateKind(raw)) return null;
  if (parsePrivacyCommand(raw, tempSessions.hasPendingDelete(room, currentNow))) return null;
  if (replyFeedbackAcknowledgement(raw) || isReplyFeedback(raw)) return null;
  if (SPECULATIVE_STATEFUL_RE.test(raw)) return null;
  if (isExplicitHomeCommand(raw) || isExplicitMessageDraftCommand(raw) || isExplicitAsrLexiconCommand(raw)) return null;
  if (matchesAsrLexiconTurn(room, raw, currentNow)) return null;
  if (routines.matchesCommand(raw)) return null;
  if (tenant.isPrimary && (home.hasPending(room, currentNow) || messageDrafts.hasActiveDraft(room))) return null;
  const effectiveStore = store && !tempSessions.isTemporary(room);
  const spoken = spokenClock(raw);
  if (spoken.remember || parseQueryAndRemember(raw)) return null;
  if (memory.resolveCommand(room, raw, currentNow) || (effectiveStore && memory.dateLabelCommand(room, raw, currentNow))) return null;
  if (resolvePersonalStyle(tenantOwner.accountId, raw, false, [], undefined)) return null;
  if (parseLinkRequest(raw) || backgroundAction(raw)) return null;
  const search = searchPrefix.exec(raw);
  const spokenQuery = search ? raw.slice(search[0].length).trim() : raw;
  const lookupText = automaticLookupText(spokenQuery);
  const allowNetwork = !noWeb.test(raw) && (Boolean(search) || lookupText !== undefined);
  const query = lookupText ?? spokenQuery;
  const automatic = currentFacts.some((pattern) => pattern.test(query)) && !/(?:故事|作文|虚构|编一个|写一首|翻译|模拟|假设|是什么意思|是什么原理)/u.test(query);
  if (allowNetwork && (search || cnMarket(query) || weatherIntent(query) || comparisonIndex(query) || marketNewsIntent(query) || domesticBulletin(query) || cctvNews.supports(query) || automatic)) {
    return null;
  }
  if (cancelSearch.test(raw) || resumeSearch.test(raw)) return null;

  return async (signal, onText, onDelivery) => {
    const rawHistory = messages.slice(0, -1);
    const history = effectiveStore
      ? memory.replyHistory(room, rawHistory)
      : (/^pv-[a-f0-9]{32}$/.test(room) || !rawHistory.length ? tempSessions.getTempHistory(room, currentNow) : rawHistory);
    const limit = briefReplyLimit(tenantOwner.accountId, raw, effectiveStore, undefined);
    const delivery = resolveDeliveryProfile(tenantOwner.accountId, effectiveStore, undefined, limit);
    if (delivery.speechRate !== 'normal' || delivery.motionIntensity !== 'normal') {
      await onDelivery?.(delivery);
    }
    const direct = async (text: string, tool?: string): Promise<Reply> => {
      signal.throwIfAborted();
      if (limit) text = briefToolSpeech(text, tool, limit);
      await onText(text);
      return { text, tool, excluded: true, delivery };
    };
    if (asksFirstContact(raw, history)) {
      const text = effectiveStore ? firstContactAnswer(relationStateStore.getState(tenantOwner.accountId)?.first_seen_at, currentNow, raw)
        : '这次是临时对话，我没有读取你的首次互动日期。';
      return direct(text, 'memory');
    }
    const used = new Map<string, ReturnType<typeof recall.evidence>[number]>();
    const tempInSessionRef = !effectiveStore && history.length > 0 && /(?:刚才|刚刚|上一句|这通|临时)/u.test(raw);
    const recalled = tempInSessionRef ? undefined : recall.answer(tenantOwner.accountId, raw, effectiveStore, used, {room, now: currentNow});
    if (recalled !== undefined) {
      const selection = { memoryIds: [...used.keys()], sourceIds: [...used.values()].map(e => e.sourceMsgId ?? '') };
      rememberSpeculative(tenant.accountId, room, { user: raw, selection, privacyRevision: memory.revision, at: Date.now() }, specId);
      return { ...(await direct(recalled, 'memory')), selection };
    }

    const clock = resolveClock(spoken.text, history.filter(t => t.role === 'user').map(t => spokenClock(t.content).text));
    const tools = admin.toolsFor(tenant.accountId);
    const effectiveTools = {...tools, search: tools.search && !tempSessions.isExternalSearchBlocked(room)};
    if (clock) {
      if (!tools.clock) return direct('私人后台已关闭时间查询。');
      return direct(answerClock(clock, currentNow), 'clock');
    }
    const compact = raw.replace(/[，。！？、?！,!.\s]/gu, '');
    if (/^(?:那+)?你(?:能|会|可以|支持)(?:查|用)?导航吗?$/u.test(compact)) {
      return direct(effectiveTools.search ? '我可以查询公开的出行信息，目前不能打开手机导航或提供实时转向指引。' : '私人后台已关闭联网搜索，我也不能打开手机导航。', 'capabilities');
    }
    if (capability.test(compact) || toolList.test(compact) || /^(?:那+)?你(?:都)?(?:能|会|可以)(?:查询|查|搜)什么(?:呢|啊)?$/u.test(compact)) {
      return direct(capabilities(effectiveTools) + '。', 'capabilities');
    }
    const specPrevUser = history.findLast(t => t.role === 'user')?.content ?? '';
    const specPrevAssistant = history.findLast(t => t.role === 'assistant')?.content ?? '';
    if (!isGenerativeSwapOne(raw, specPrevUser, specPrevAssistant)
        && /^(?:[啊嗯哦诶那])?(?:还没想到|没想好|没事换一个|换一个|嗯+|哦+|算了|没事|不用了|不用不用)[呀吧呢啊啦]?$/u.test(compact)) {
      return direct(/换/u.test(compact) ? '好，换个话题。' : '好。');
    }

    const policy = limit ? `当前回答最多${limit}个完整句子。直接说重点，每句尽量不超过四十字，先说结论。` : '';
    const brief = limit ? new BriefSpeech(limit) : undefined;
    const instructions = base + '当前工具配置：' + capabilities(effectiveTools) + '。';
    const previousUser = history.findLast(t => t.role === 'user')?.content ?? '';
    const specPromptT0 = performance.now();
    const selection = effectiveStore ? recall.chatPrompt(instructions, tenantOwner, raw, previousUser, true, currentNow, { room, isFirstRoomTurn: history.length === 0 }) : undefined;
    const specPromptMs = Math.round(performance.now() - specPromptT0);
    const initialSpecPrivacyRev = memory.revision;
    if (specId) {
      rememberSpeculative(tenant.accountId, room, {
        user: raw,
        selection,
        privacyRevision: initialSpecPrivacyRev,
        at: Date.now(),
      }, specId);
    }
    const prompt = selection?.prompt ?? instructions;
    const claimFilter = createSearchClaimFilter(true);
    const parens = createParenFilter();
    const exits = createExitMarkerStripper();
    let text = '';
    const specLlmT0 = performance.now();
    let specFirstDeltaMs: number | undefined;
    const forward = async (value: string) => {
      if (!value) return;
      signal.throwIfAborted();
      if (specFirstDeltaMs === undefined) specFirstDeltaMs = Math.round(performance.now() - specLlmT0);
      text += value;
      if (text.length > 12_000) throw new Error('chat_reply_too_large');
      await onText(value);
    };
    const quickConversation = !/仔细分析|深入|详细推导|分步推理|深度思考|认真分析|详细分析/u.test(raw);
    const modelReceipt: PersonalModelReceipt = {
      locked: process.env.BRAIN_STRICT_LLM_MODEL || null,
      profile: null, requested: null, reported: null,
    };
    for await (const delta of chatDeltas(policy ? `${prompt}\n\n${policy}` : prompt,
      [...stripClockTurns(styleHistory(history)), { role: 'user', content: raw }], signal, false, quickConversation, modelReceipt)) {
      if ('search' in delta) throw new Error('speculative_lookup_abort');
      const cleaned = claimFilter.feed(parens.feed(exits.feed(delta.text).text));
      await forward(brief ? brief.feed(cleaned) : cleaned);
      if (brief?.done) break;
    }
    if (!brief?.done) {
      const tail = claimFilter.feed(parens.feed(exits.flush().text) + parens.flush()) + claimFilter.flush();
      await forward(brief ? brief.feed(tail) + brief.finish() : tail);
    }
    if (!text.trim()) throw new Error('chat_empty');
    const specRaceTag = modelReceipt.raceWinner ? `,win=${modelReceipt.raceWinner},hedge=${Number(Boolean(modelReceipt.raceHedged))}` : '';
    report(`voice_llm_ms:prompt=${specPromptMs},ttft=${specFirstDeltaMs ?? -1},total=${Math.round(performance.now() - specLlmT0)},spec=1${specRaceTag}`);
    rememberSpeculative(tenant.accountId, room, {
      user: raw,
      selection,
      privacyRevision: initialSpecPrivacyRev,
      modelReceipt,
      at: Date.now(),
    }, specId);
    return { text, excluded: false, feedbackEligible: true, selection, route: 'model', delivery, modelReceipt };
  };
}

const app = new Hono<{Variables:{visionSignal:AbortSignal;visionController:AbortController;tenant:TenantContext}}>();
app.route('/internal/console', admin.routes(op=>{
  primaryTenant.extractWake?.();
  const completed=primaryTenant.extraction.then(op);
  primaryTenant.extraction=completed.then(()=>{},()=>{});
  return completed;
},()=>primaryTenant.extractionPending));
app.get('/health', (c) => c.json({
  ok: true, service: 'personal-brain', build: process.env.BRAIN_BUILD ?? null, providers: publicProviderStatus(),
}));
app.use('/v1/*', async (c, next) => {
  if (!timingSafeEqual(digest(c.req.header('authorization') ?? ''), expectedAuth)) {
    return c.json({ error: { message: 'unauthorized', type: 'invalid_request_error' } }, 401);
  }
  const sessionHeader = c.req.header('x-personal-session');
  const roomQuery = c.req.query('room');
  if (sessionHeader !== undefined && roomQuery !== undefined && sessionHeader !== roomQuery) {
    return c.json({ error: 'conflicting_session_identifiers' }, 400);
  }
  const resolved = resolveCanonicalOwner(c.req.header('x-personal-owner'));
  if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
  const tenant = getOrCreateTenant(resolved.accountId);
  if (!tenant) return c.json({ error: 'tenant_limit_reached' }, 429);
  c.set('tenant', tenant);
  const room = sessionHeader ?? roomQuery;
  if (!room) return next();
  if (!checkRoomOwner(room, tenant.accountId)) return c.json({ error: 'room_owner_mismatch' }, 409);
  if (c.req.path === '/v1/handoff') return next();
  if (process.env.PERSONAL_HANDOFF_ENABLED === '1' && /^pv-[0-9a-f]{32}$/.test(room) && !tenant.handoff.enrolled(room)) {
    return c.json({ error: 'room_not_admitted' }, 409);
  }
  commitRoomOwner(room, tenant.accountId);
  if (c.req.path === '/v1/speculative-settle') {
    if (tenant.handoff.phaseOf(room) === 'retired') return c.json({ error: 'room_retired' }, 409);
    return next();
  }
  if (!tenant.handoff.enter(room)) return c.json({ error: 'room_retired' }, 409);
  try { await next(); }
  finally { tenant.handoff.leave(room); }
});
app.post('/v1/handoff',bodyLimit({maxSize:512}),async c=>{
  const tenant = c.get('tenant');
  const room=c.req.header('x-personal-session')??'';
  const validRoom=/^pv-[0-9a-f]{32}$/;
  if(!validRoom.test(room))return c.json({error:'invalid_room'},400);
  const data=await c.req.json().catch(()=>null);
  if(data?.op==='open'){
    const previous=data.previous??null;
    if(previous!==null && (typeof previous!=='string'||!validRoom.test(previous)||previous===room))return c.json({error:'invalid_previous'},400);
    if(previous!==null && !checkRoomOwner(previous, tenant.accountId))return c.json({error:'room_owner_mismatch'},409);
    const context=tenant.handoff.open(room,previous);
    if(!context)return c.json({error:'handoff_unavailable'},409);
    commitRoomOwner(room, tenant.accountId);
    if(context.initial)restoreHandoff(tenant,room,context.context);
    void prewarmUpstreamPools();
    return c.json({state:'open'});
  }
  if(data?.op!=='retire')return c.json({error:'invalid_request'},400);
  // A confirmed edge recovery can precede Brain admission if the old Worker
  // crashed between binding the room and opening the Brain.
  if(data.recover===true && !tenant.handoff.enrolled(room)){
    if(!tenant.handoff.open(room,null))return c.json({error:'handoff_unavailable'},409);
    commitRoomOwner(room, tenant.accountId);
  }
  tenant.handoff.save(room,handoffContext(tenant,room));
  if(tenant.handoff.startDrain(room)){
    active.get(room)?.abort();
    activeSpeculative.get(room)?.controller.abort();
    activeSpeculative.delete(room);
    clearRoomSpeculativeCache(tenant.accountId, room);
    cancelRoomImages(room);
    recentImageRequests.delete(room);
    background.disconnect(room);
    if (tenant.isPrimary) messageDrafts.cancel(room, true);
    tenant.memory.clearRoomPending(room);
    tenant.listsStore.clearRoomState(room);clearPendingStyle(tenant.accountId,room);
    dialogue.clearRoom(room);documents.clear(room);
    if (tenant.isPrimary) takeWordCandidate(room);
    followups.delete(room);
  }
  const state=tenant.handoff.finishDrain(room);
  if(state==='missing')return c.json({error:'unknown_room'},409);
  if(state==='draining')return c.json({state},202);
  tempSessions.setTemporary(room,false);tempSessions.setExternalSearchBlocked(room,false);
  return c.json({state});
});
app.post('/v1/places',bodyLimit({maxSize:1024}),async c=>{
  const tenant = c.get('tenant');
  const room=c.req.header('x-personal-session')??'';
  if(!/^pv-[0-9a-f]{32}$/u.test(room)) return c.json({error:'invalid_room'},400);
  const data=await c.req.json().catch(()=>null);
  if(!data || !validPoint(data.lat,data.lon) || !['咖啡店','药店','餐厅'].includes(data.category))return c.json({error:'invalid_point'},400);
  const reply=await nearby('附近还开门的'+data.category,c.req.raw.signal,
    admin.toolsFor(tenant.accountId).search && !tempSessions.isExternalSearchBlocked(room),nowMs(),{lat:data.lat,lon:data.lon});
  return c.json({...reply,tool:'search'});
});
app.get('/v1/vision',c=>{
  const tenant = c.get('tenant');
  const room=c.req.header('x-personal-session')??'';
  if(!/^pv-[a-f0-9]{32}$/.test(room))return c.json({error:'invalid_room'},400);
  return c.json({enabled:visionConfigured() && !tempSessions.isExternalSearchBlocked(room),
    device_location:locationEnabled() && admin.toolsFor(tenant.accountId).search && !tempSessions.isExternalSearchBlocked(room)});
});
app.post('/v1/vision',async(c,next)=>{
  const room=c.req.header('x-personal-session')??'';
  if(!/^pv-[a-f0-9]{32}$/.test(room))return c.json({error:'invalid_room'},400);
  if(!visionConfigured()||tempSessions.isExternalSearchBlocked(room))return c.json({text:'本通未启用外部视觉服务，可以继续用文字提问。'});
  if(activeImages.size>=8)return c.json({error:'busy'},429);
  const controller=new AbortController();
  const id=c.req.header('x-personal-request-id');
  activeImages.set(controller,{room,requestId:process.env.BRAIN_PERSONAL_VISION_PROVIDER==='private-deepseek' && id && /^[0-9a-f]{32}$/.test(id) ? id : undefined});
  // Remember ownership before bodyLimit buffers a chunked upload. A new turn
  // or a retired room can cancel this request while bytes are still arriving.
  c.set('visionSignal',AbortSignal.any([controller.signal,c.req.raw.signal]));
  c.set('visionController',controller);
  try{await next();}finally{activeImages.delete(controller);}
},bodyLimit({maxSize:590_000}),async c=>{
  const tenant = c.get('tenant');
  const room=c.req.header('x-personal-session')!;
  const signal=c.get('visionSignal');
  const payload=await c.req.json().catch(()=>null),image=checkedImage(payload?.image);
  if(tenant.handoff.fenced(room))return c.json({error:'room_retired'},409);
  if(signal.aborted)return c.json({error:'image_cancelled'},409);
  if(!image || typeof payload?.question!=='string' || !payload.question.trim() || payload.question.length>4096)
    return c.json({text:'这张图没有完整收到，请重新选择或用文字提问。'});
  const requestId=c.req.header('x-personal-request-id');
  const needsApproval=process.env.BRAIN_PERSONAL_VISION_PROVIDER==='private-deepseek';
  if(needsApproval && !imageRequestApproved(requestId,payload))
    return c.json({text:'这张图还没有本次发送的确认。请用支持逐图确认的版本重新选图并发送。'});
  if(tempSessions.isExternalSearchBlocked(room) || noWeb.test(payload.question) ||
    /(?:不(?:要|用|准|许|能)|别|禁止)(?:再|把.{0,8})?(?:上传|外发|外传|外送|发给云端)|(?:仅|只)(?:在)?本地(?:识别|处理|查看)/u.test(payload.question))
    return c.json({text:'这张图没有发送给外部视觉服务，可以继续用文字提问。'});
  if(needsApproval && !consumeImageRequest(room,requestId!))
    return c.json({text:'这张图的发送请求已用过，请重新选图并发送。'});
  // An unapproved or duplicate late packet must not interrupt a valid upload.
  cancelRoomImages(room,c.get('visionController'));
  try{return c.json({text:await inspectImage(image,payload.question,signal)});}
  catch(error){if(signal.aborted)return c.json({error:'image_cancelled'},409);throw error;}
});
app.post('/v1/background',bodyLimit({maxSize:1024}),async c=>{
  const tenant = c.get('tenant');
  const room=c.req.header('x-personal-session')??'';
  if(!/^pv-[0-9a-f]{32}$/.test(room)) return c.json({error:'invalid_room'},400);
  const input=await c.req.json().catch(()=>null);
  if(tenant.handoff.fenced(room))return c.json({error:'room_retired'},409);
  if(typeof input?.worker!=='string' || !/^[a-f0-9-]{36}$/.test(input.worker)) return c.json({error:'invalid_worker'},400);
  if(input?.op==='take'){
    if(!admin.toolsFor(tenant.accountId).search || tempSessions.isExternalSearchBlocked(room)) background.cancelRoom(room);
    return c.json({delivery:background.take(room,input.worker,tenant.accountId)??null});
  }
  if(input?.op==='disconnect'){background.disconnect(room,input.worker);return c.json({ok:true});}
  if(input?.op==='receipt' && ['completed','interrupted','unheard','deferred'].includes(input.outcome))
    return c.json({ok:background.receipt(room,input.id,input.token,input.outcome, result=>reports.record(room,{tool:'search',text:result.text,sources:result.sources}),tenant.accountId)});
  return c.json({error:'invalid_request'},400);
});
app.put('/v1/document',bodyLimit({maxSize:1_500_000}),async c=>{
  const tenant = c.get('tenant');
  const room=c.req.header('x-personal-session')??'';
  if(!/^pv-[0-9a-f]{32}$/.test(room)) return c.json({error:'invalid_room'},400);
  const pdf=readSelectedPdf(await c.req.json().catch(()=>null));
  if(tenant.handoff.fenced(room))return c.json({error:'room_retired'},409);
  if(!pdf) return c.json({error:'invalid_document'},400);
  if(!documents.set(room,pdf)) return c.json({error:'busy'},429);
  return c.json({version:pdf.version,pages:pdf.pages.length});
});
app.delete('/v1/document',c=>{
  const room=c.req.header('x-personal-session')??'';
  if(!/^pv-[0-9a-f]{32}$/.test(room)) return c.json({error:'invalid_room'},400);
  documents.clear(room,c.req.header('if-match'));
  return c.json({cleared:true});
});
app.get('/v1/pause-window', c => {
  const tenant = c.get('tenant');
  const room = c.req.header('x-personal-session') ?? '';
  if (!/^pv-[0-9a-f]{32}$/u.test(room)) return c.json({error:'invalid_room'}, 400);
  const {pauseWindowMs} = dialogue.getWaitPreference(tempSessions.isTemporary(room) ? room : tenant.accountId);
  return c.json({pauseWindowMs});
});

app.get('/v1/cue-phrases', c=>{
  const tenant = c.get('tenant');
  return c.json(tenant.isPrimary ? admin.cuePhrases() : { revision: 0, phrases: [] });
});

const speculativeSettleBody = z.object({
  user: z.string().trim().min(1).max(8_000),
  assistant: z.string().trim().min(1).max(12_000),
  turn: z.number().int().positive().nullable().optional(),
  store: z.boolean().default(true),
  tool: z.string().max(40).optional(),
  spec_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
});

app.post('/v1/speculative-settle', bodyLimit({ maxSize: 32_768 }), async (c) => {
  const tenant = c.get('tenant');
  const room = c.req.header('x-personal-session') ?? c.req.query('room') ?? '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(room)) return c.json({ error: 'invalid_session' }, 400);
  const parsed = speculativeSettleBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
  const { user, assistant, turn, store, tool, spec_id: specId } = parsed.data;
  tenant.lastChatActivityAt = Date.now();
  if (specId) {
    const already = findSpecSettledStmt.get(tenant.accountId, room, specId) as { reply_id: string | null; stored: number } | undefined;
    if (already) {
      return c.json({
        ok: true,
        stored: Boolean(already.stored),
        ...(already.reply_id ? { replyId: already.reply_id } : {}),
        idempotent: true,
      });
    }
    if (peekSpeculativeRevisionMismatch(tenant.accountId, room, tenant.memory.revision, specId)) {
      recordSpecSettled(tenant.accountId, room, specId, null, false);
      return c.json({ ok: true, stored: false });
    }
  }
  const matchedEntry = takeSpeculativeEntry(tenant.accountId, room, user, tenant.memory.revision, specId);
  const effectiveStore = store && !isDiagnosticRoom(room) && !tempSessions.isTemporary(room);
  if (!tool) {
    dialogue.recordExternalTurn(room, { userText: user, replyText: assistant, topic: 'chat' });
  }
  if (!effectiveStore) {
    tempSessions.appendTempTurn(room, user, assistant, nowMs());
    if (specId) recordSpecSettled(tenant.accountId, room, specId, null, false);
    return c.json({ ok: true, stored: false });
  }
  if (matchedEntry?.selection?.itemIds?.length) {
    try { memoryItemStore.markInjected(matchedEntry.selection.itemIds, tenant.accountId); }
    catch { report('speculative_inject_receipt_failed'); }
  }
  const voiceTurn = typeof turn === 'number' ? turn : null;
  const reply: Reply = {
    text: assistant,
    tool,
    route: tool ?? 'model',
    excluded: Boolean(tool),
    feedbackEligible: !tool,
    selection: matchedEntry?.selection,
    modelReceipt: matchedEntry?.modelReceipt,
  };
  const replyId = persist(tenant, room, user, reply, voiceTurn);
  if (specId) recordSpecSettled(tenant.accountId, room, specId, replyId ?? null, true);
  return c.json({ ok: true, stored: true, replyId });
});

app.post('/v1/chat/completions', bodyLimit({ maxSize: 65_536 }), async (c) => {
  const tenant = c.get('tenant');
  const parsed = requestBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: { message: 'invalid request', type: 'invalid_request_error' } }, 400);
  const body = parsed.data;
  const messages = body.messages.filter((m): m is TextTurn => m.role === 'assistant' || m.role === 'user')
    .map((m) => ({ ...m, content: m.content.trim() })).slice(-25);
  const user = messages.at(-1);
  if (user?.role !== 'user' || !user.content || user.content.length > 8_000) {
    return c.json({ error: { message: 'last user message required', type: 'invalid_request_error' } }, 400);
  }
  const tagged = c.req.header('x-personal-session') ?? c.req.query('room');
  if (tagged !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(tagged)) {
    return c.json({ error: { message: 'invalid session', type: 'invalid_request_error' } }, 400);
  }
  // The Rust worker clears the room for its transport prewarm.
  const room = tagged ?? randomUUID();
  const store = body.store && tagged !== undefined && !isDiagnosticRoom(tagged);
  const requestId = c.req.header('x-personal-request-id') ?? c.req.header('idempotency-key') ?? body.request_id;
  const turnValue=c.req.header('x-personal-turn');
  const voiceTurn=store && !tempSessions.isTemporary(room) && isVoiceCompletion(tagged,!!c.req.header('x-personal-session')) && turnValue && /^[1-9][0-9]{0,9}$/.test(turnValue) ?
    Number(turnValue) : null;
  if (tagged === undefined && body.stream && body.max_tokens === 8 && messages.length === 1 && user.content === 'hi') {
    void prewarmUpstreamPools();
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ data: JSON.stringify({
        id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000),
        object: 'chat.completion.chunk', model: 'personal-brain',
        choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: 'stop' }],
      }) });
      await stream.writeSSE({ data: '[DONE]' });
    });
  }
  const speculative = c.req.header('x-personal-speculative') === '1';
  if (speculative) {
    const existingRoomSpec = activeSpeculative.get(room);
    const tenantSpecCount = countTenantSpeculative(tenant.accountId) - (existingRoomSpec?.accountId === tenant.accountId ? 1 : 0);
    const globalSpecCount = activeSpeculative.size - (existingRoomSpec ? 1 : 0);
    if (
      !body.stream
      || tagged === undefined
      || active.has(room)
      || active.size >= MAX_ACTIVE_CHATS
      || globalSpecCount >= MAX_ACTIVE_SPECULATIVE
      || tenantSpecCount >= MAX_TENANT_SPECULATIVE
      || (active.size + Math.ceil((globalSpecCount + 1) / 2)) > (MAX_ACTIVE_CHATS + 4)
    ) {
      return c.body(null, 204);
    }
    const rawSpecId = c.req.header('x-personal-spec-id')?.trim();
    const specId = rawSpecId && /^[A-Za-z0-9_-]{8,64}$/.test(rawSpecId) ? rawSpecId : undefined;
    const runner = prepareSpeculativeAnswer(tenant, room, messages, store, specId);
    if (!runner) return c.body(null, 204);
    if (!tenant.handoff.enter(room)) return c.body(null, 204);
    existingRoomSpec?.controller.abort();
    const specController = new AbortController();
    activeSpeculative.set(room, { controller: specController, accountId: tenant.accountId, specId });
    tenant.lastChatActivityAt = Date.now();
    const specSignal = AbortSignal.any([specController.signal, c.req.raw.signal, AbortSignal.timeout(25_000)]);
    const specResponse = { id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000), model: 'personal-brain' };
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => specController.abort());
      const chunk = (delta: object, reason: string | null, metadata = {}) => stream.writeSSE({ data: JSON.stringify({
        ...specResponse, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }], ...metadata,
      }) });
      try {
        await chunk({ role: 'assistant', content: '' }, null);
        const emitSpecDelivery = async (profile: DeliveryProfile) => {
          await chunk({}, null, { personal_delivery: { speech_rate: profile.speechRate, motion: profile.motionIntensity } });
        };
        const reply = await runner(specSignal, text => chunk({ content: text }, null), emitSpecDelivery);
        await chunk({}, 'stop', {
          ...(reply.tool ? { tool: reply.tool } : {}),
          ...(reply.modelReceipt ? { model_receipt: reply.modelReceipt } : {}),
          ...(reply.delivery && (reply.delivery.speechRate !== 'normal' || reply.delivery.motionIntensity !== 'normal' || reply.delivery.sentenceLimit > 0) ? { delivery: reply.delivery } : {}),
        });
        await stream.writeSSE({ data: '[DONE]' });
      } catch {
        // Speculative cancellation or skip simply closes the stream quietly.
      } finally {
        if (activeSpeculative.get(room)?.controller === specController) activeSpeculative.delete(room);
        tenant.lastChatActivityAt = Date.now();
        tenant.handoff.leave(room);
      }
    });
  }
  if (!active.has(room) && active.size >= MAX_ACTIVE_CHATS) {
    return c.json({ error: { message: 'busy', type: 'rate_limit_error' } }, 429);
  }

  activeSpeculative.get(room)?.controller.abort();
  activeSpeculative.delete(room);
  // Keep spec_id-scoped entries isolated across turns; only clear legacy unscoped key.
  speculativeCache.delete(`${tenant.accountId}:${room}`);
  tenant.lastChatActivityAt = Date.now();
  if (active.has(room)) {
    active.get(room)!.abort();
    clearPendingStyle(tenant.accountId, room);
  }
  cancelRoomImages(room);
  if(!tenant.handoff.enter(room))return c.json({error:'room_retired'},409);
  const controller = new AbortController();
  active.set(room, controller);
  const signal = AbortSignal.any([controller.signal, c.req.raw.signal, AbortSignal.timeout(60_000)]);
  const response = { id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000), model: 'personal-brain' };
  const finish = () => {
    tenant.lastChatActivityAt = Date.now();
    if (active.get(room) === controller) active.delete(room);
    try {tenant.handoff.save(room,handoffContext(tenant,room));}
    finally {tenant.handoff.leave(room);}
  };
  let savedReplyId:string|undefined, sentCue:CueReceipt|undefined;
  let emitDelivery:((profile:DeliveryProfile, translation?:{source:string;translated:string})=>Promise<void>)|undefined;
  const run = async (onText: (text: string) => Promise<void>, onSearch?: () => void, suppressCue?: () => void) => {
    const started=performance.now();
    const revision = tenant.memory.revision;
    let reply: Reply;
    const taskIds:string[]=[];
    try {
      reply = await answer(tenant, room, messages, store, signal, onText, onSearch,
        isVoiceCompletion(tagged, !!c.req.header('x-personal-session')), suppressCue,voiceTurn,requestId,emitDelivery,id=>taskIds.push(id));
    } catch (error) {
      if (!(error instanceof PersonalModelUnavailable)) throw error;
      signal.throwIfAborted();
      const text = '锁定的模型暂时不可用，这次没有切换到其他模型。';
      await onText(text);
      reply = { text, excluded:true, route:'model_unavailable', modelReceipt:error.receipt,
        skipPersist:dialogue.isPracticeActive(room) || Boolean(parsePracticeStart(user.content)) };
    }
    signal.throwIfAborted();
    reports.record(room,reply);
    const effectiveStore = store && !tempSessions.isTemporary(room) && !reply.skipPersist;
    if (!effectiveStore && tagged !== undefined && !reply.skipPersist) {
      tempSessions.appendTempTurn(room, user.content, reply.text, nowMs());
    }
    const replyId=effectiveStore && reply.tool!=='memory_action' && tenant.memory.revision===revision ?
      persist(tenant,room,user.content,reply,voiceTurn) : reply.committedReplyId;
    savedReplyId=replyId??undefined;
    if (effectiveStore && replyId && taskIds.length) {
      try {tenant.turnDeletion.linkSearchTasks(room,replyId,taskIds);}
      catch {report('search_task_link_failed');}
    }
    if (effectiveStore && reply.tool) {
      try {admin.recordToolFor(tenant.accountId,reply.tool,reply.sources,performance.now()-started,room,replyId??null,reply.operation);}
      catch {report('tool_result_record_failed');}
    }
    return reply;
  };
  const details = (reply: Reply) => ({
    ...(reply.dialogue ? {dialogue:reply.dialogue} : {}),
    ...(reply.document ? {document:reply.document} : {}),
    ...(reply.operation ? { operation:reply.operation } : {}),
    ...(reply.modelReceipt ? { model_receipt: reply.modelReceipt } : {}),
    ...(reply.sources ? { sources: reply.sources } : {}),
    ...(reply.tool ? { tool: reply.tool } : {}),
    ...(reply.delivery && (reply.delivery.scope === 'once' || reply.delivery.speechRate !== 'normal' || reply.delivery.motionIntensity !== 'normal' || reply.delivery.sentenceLimit > 0) ? { delivery: reply.delivery } : {}),
    ...(reply.privacy ? { privacy: reply.privacy } : {}),
  });

  if (!body.stream) {
    try {
      const reply = await run(async () => {});
      return c.json({ ...response, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: reply.text }, finish_reason: 'stop' }],
        ...details(reply),
      });
    } catch {
      report(signal.aborted ? 'request_interrupted' : 'chat_failed');
      return c.json({ error: { message: 'brain request did not complete', type: 'server_error' } }, 502);
    } finally { finish(); }
  }

  return streamSSE(c, async (stream) => {
    stream.onAbort(() => {
      clearPendingStyle(tenant.accountId, room);
      controller.abort();
    });
    const chunk = (delta: object, reason: string | null, metadata = {}) => stream.writeSSE({ data: JSON.stringify({
      ...response, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }], ...metadata,
    }) });
    try {
      await chunk({ role: 'assistant', content: '' }, null);
      emitDelivery=async(profile,bilingual)=>{
        await chunk({},null,{personal_delivery:{speech_rate:profile.speechRate,motion:profile.motionIntensity,
          ...(bilingual?{bilingual:{source:bilingual.source.slice(0,700),translated:bilingual.translated.slice(0,700)}}:{})}});
      };
      const write = (text: string) => chunk({ content: text }, null);
      // Workers advertising this protocol play progress immediately, separately from answer text.
      const writeCue = c.req.header('x-personal-cue') === '1'
        ? (text: string) => chunk({}, null, {xiaoke_cue:{text}}) : undefined;
      const reply = isVoiceCompletion(tagged, !!c.req.header('x-personal-session'))
        ? await withVoiceProgress(room, run, write, signal,{text:user.content,writeCue,useDefaultLibrary:!tenant.isPrimary,onCue:cue=>{sentCue=cue;}})
        : await run(write);
      if (savedReplyId && sentCue) {
        try {tenant.memory.recordCue(room,savedReplyId,sentCue);} catch {report('cue_receipt_failed');}
      }
      await chunk({}, 'stop', details(reply));
      await stream.writeSSE({ data: '[DONE]' });
    } catch {
      if (!stream.aborted) {
        report('stream_interrupted_or_failed');
        await stream.writeSSE({ data: JSON.stringify({ error: { message: 'brain request did not complete', type: 'server_error' } }) });
      }
    } finally { finish(); }
  });
});

serve({ fetch: app.fetch, port: 8080, hostname: '0.0.0.0' });
