/**
 * Unified Private Dialogue Orchestrator for Personal Xiaoke Brain.
 *
 * Covers Scenarios:
 *   01 - Sourced Hanzi orthography, pronunciation, polyphones, homophones (hanzi-dict.ts)
 *   02 - Re-verify ("你确定吗"), replay ("没听清"), target replacement ("我说的是...")
 *   03 - Incomplete utterance buffering & continuation, complete elliptical follow-up,
 *        and "多等我一下" personal wait preference
 *   04 - Explicit topic switching & unambiguous short-confirmation guard
 *   05 - Independent city/date/metric weather & timezone-aware clock slot follow-ups
 *   18 - Deterministic arithmetic, dimensional unit conversion & oral revision (units-math.ts)
 *   19 - Bilingual translation via locked model, preserved tokens & slow playback (private-translation.ts)
 *   20 - Role-play / interview practice, deferred feedback, simulated isolation & clean exit (practice-mode.ts)
 *
 * Design invariants:
 *   - Strictly per-room isolated state (bounded LRU, TTL-scoped, zero cross-room leakage).
 *   - Cancellable at every async boundary via AbortSignal.
 *   - External facts always carry verifiable provenance; challenged old replies are never fact sources.
 *   - Compatible with server.ts types (TextTurn, SearchResult, PlaceWeatherRequest, ClockRequest)
 *     and build.sh (tsc --strict --module nodenext + esbuild + Node 22 native TS stripping).
 */

import { randomUUID } from 'node:crypto';
import type { PlaceWeatherRequest } from './p003/tools/baidu-weather.js';
import { answerClock, resolveClock, type ClockRequest } from './p003/tools/clock-query.js';
import type { SearchResult } from './p003/tools/search-tasks.js';
import { inspectWeatherPlace } from './p003/tools/weather-places.js';
import { resolveCityTimezone, resolveDateInTimeZone, spokenClock, weatherCalendarDate, weatherCalendarOffset, type WeatherCalendarDate } from './personal-clock.js';
import { automaticLookupText, followupPlace, weatherIntent } from './public-queries.js';
import {
  HanziDictionary,
  parseHanziQuery,
  type HanziAnswer,
  type HanziProvider,
  type HanziQuery,
} from './hanzi-dict.js';
import { resolveCalculation, type CalcResult, type CalcState } from './units-math.js';
import {
  PrivateTranslator,
  parseTranslationIntent,
  type TranslationOutcome,
  type TranslationProvider,
  type TranslationState,
} from './private-translation.js';
import {
  PracticeController,
  classifyPracticeTurn,
  defaultPracticeResponder,
  type PracticeResponder,
  type PracticeSession,
} from './practice-mode.js';

export type TextTurn = { role: 'user' | 'assistant'; content: string };

export type DialogueTopic = 'hanzi' | 'weather' | 'clock' | 'calc' | 'translation' | 'practice' | 'chat';

export type WeatherSlot = {
  place?: string;
  calendarDate?: WeatherCalendarDate;
  dayOffset: 0 | 1 | 2;
  metric: 'forecast' | 'current' | 'aqi';
  updatedAt: number;
};

export type ClockSlot = {
  place?: string;
  iana: string;
  placeLabel: string;
  requested: 'time' | 'date' | 'weekday';
  updatedAt: number;
};

export type HanziSlot = {
  char: string;
  words: string[];
  asked: 'writing' | 'radical' | 'components' | 'pinyin' | 'strokes';
  updatedAt: number;
};

export type PendingConfirmationKind = 'expand_reply' | 'memory_write' | 'action_confirm' | 'clarify_choice';

export type PendingConfirmation = {
  id: string;
  kind: PendingConfirmationKind;
  prompt: string;
  sourceAssistantText?: string;
  payload?: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
  execute?: (signal: AbortSignal) => Promise<{
    text: string;
    tool?: string;
    route?: string;
    sources?: SearchResult['sources'];
    excluded?: boolean;
  }>;
};

export type RecordedTurn = {
  turnId: string;
  userText: string;
  replyText: string;
  topic: DialogueTopic;
  tool?: string;
  sources?: SearchResult['sources'];
  verified: boolean;
  hanziQuery?: Extract<HanziQuery, { kind: 'char' }>;
  weatherRequest?: PlaceWeatherRequest;
  clockRequest?: ClockRequest;
  at: number;
};

export type WaitMode = 'normal' | 'extended';

export type WaitPreference = {
  mode: WaitMode;
  pauseWindowMs: number;
  updatedAt: number;
};

export type RoomDialogueState = {
  room: string;
  currentTopic?: DialogueTopic;
  lastTurn?: RecordedTurn;
  weatherSlot?: WeatherSlot;
  clockSlot?: ClockSlot;
  hanziSlot?: HanziSlot;
  calcSlot?: CalcState;
  translationSlot?: TranslationState;
  practice?: PracticeSession;
  pendingConfirmation?: PendingConfirmation;
  incompleteFragment?: { text: string; at: number };
  hydratedHistoryTail?: string;
  updatedAt: number;
};

export type DialogueToolFlags = {
  weather: boolean;
  clock: boolean;
  search: boolean;
};

export type DialogueCallbacks = {
  runWeather?: (req: PlaceWeatherRequest, signal: AbortSignal, requestedAt: number) => Promise<SearchResult>;
  runClock?: (req: ClockRequest, now: number) => string;
  runExpand?: (
    ctx: { prompt: string; priorAssistant: string; history: readonly TextTurn[] },
    signal: AbortSignal,
  ) => Promise<string>;
};

export type DialogueModelReceipt = {
  provider: string;
  profile: string | null;
  requestedModel: string;
  responseModel: string | null;
};

export type DialogueTurnRequest = {
  room: string;
  userText: string;
  history?: readonly TextTurn[];
  store?: boolean;
  signal: AbortSignal;
  now?: number;
  ownerId?: string;
  tools?: Partial<DialogueToolFlags>;
  allowNetwork?: boolean;
  callbacks?: DialogueCallbacks;
};

export type DialogueTurnMetadata = {
  topic?: DialogueTopic;
  simulated?: boolean;
  toolExecuted?: boolean;
  replayedTurnId?: string;
  disputedTurnId?: string;
  corrected?: boolean;
  holdingFragment?: boolean;
  mergedFragment?: boolean;
  waitPreference?: WaitPreference;
  confirmedKind?: PendingConfirmationKind;
  executedPending?: boolean;
  exitedPractice?: boolean;
  weatherRequest?: PlaceWeatherRequest;
  resolvedDate?: { iana: string; isoDate: string; zhDate: string; day: number };
  hanzi?: {
    char?: string;
    display?: string;
    verifiedFields: string[];
    missingFields: string[];
    cacheHit: boolean;
    providerCalls: number;
  };
  calc?: {
    args: CalcResult['args'];
    value?: number;
    unitSymbol?: string;
    exact?: boolean;
    needsClarification?: boolean;
  };
  translation?: TranslationOutcome;
  practice?: {
    active: boolean;
    role?: string;
    questionIndex?: number;
    referencedRounds?: number[];
  };
};

export type DialogueTurnResult =
  | {
      handled: true;
      text: string;
      route: string;
      tool?: string;
      sources?: SearchResult['sources'];
      excluded: boolean;
      feedbackEligible?: boolean;
      modelReceipt?: DialogueModelReceipt;
      metadata?: DialogueTurnMetadata;
    }
  | {
      handled: false;
      rewrittenText?: string;
      weatherRequest?: PlaceWeatherRequest;
      route?: string;
      metadata?: DialogueTurnMetadata;
    };

export type PrivateDialogueOptions = {
  hanziProvider?: HanziProvider;
  translationProvider?: TranslationProvider;
  practiceResponder?: PracticeResponder;
  maxRooms?: number;
  slotTtlMs?: number;
  fragmentTtlMs?: number;
  now?: () => number;
};

const MAX_ROOMS_DEFAULT = 128;
const SLOT_TTL_DEFAULT = 10 * 60_000;
const FRAGMENT_TTL_DEFAULT = 30_000;
const CONFIRM_TTL_DEFAULT = 2 * 60_000;

// --- Intent matchers for Scenarios 02, 03, 04, 05 ---

const TOPIC_SWITCH_RE =
  /^(?:小可[，,\s]*)?(?:咱们|我们|先|算了[，,\s]*)?(?:换个话题|换一个话题|聊点别的|说点别的|不说这个了|不聊这个了|先不聊这个|先不说这个|跳过这个话题)(?:吧|呗|啊|呀|好了|行吗)?(?:[，,。！!、:：\s]+(.*))?$|^(?:小可[，,\s]*)?(?:没事)?换一个(?:吧|呗|啊|呀)?[。！？!?.\s]*$/u;

const PICK_TOPIC_RE =
  /^(?:小可[，,\s]*)?(?:那)?你(?:来)?(?:挑个话题|选个话题|找个话题|定个话题)(?:吧|呗|啊|呀)?[。！？!?.\s]*$/u;

const BARE_SWAP_ONE_RE =
  /^(?:小可[，,\s]*)?(?:[啊嗯哦诶哎那])?换一个(?:吧|呗|啊|呀)?[。！？!?.\s]*$/u;
const GENERATIVE_SERIES_RE =
  /(?:故事|童话|寓言|笑话|冷笑话|段子|谜语|脑筋急转弯|首诗|古诗|诗歌|儿歌|顺口溜|点子|主意)/u;

export function isGenerativeSwapOne(rawText: string, prevUserText = '', prevAssistantText = ''): boolean {
  if (!BARE_SWAP_ONE_RE.test(rawText.trim())) return false;
  return GENERATIVE_SERIES_RE.test(prevUserText)
    || /(?:从前有|有一天[，,]|镇上有|森林里|给你讲个)/u.test(prevAssistantText);
}

export function startsNewTopic(text:string, prevUserText = '', prevAssistantText = ''):boolean {
  const t = text.trim();
  if (isGenerativeSwapOne(t, prevUserText, prevAssistantText)) return false;
  return TOPIC_SWITCH_RE.test(t) || PICK_TOPIC_RE.test(t);
}

const WAIT_MORE_ON_RE =
  /^(?:小可[，,\s]*)?(?:请|麻烦|以后|先)?(?:多等我一下|多等一下|等我说完(?:再说|再答|再回答)?|别抢答[，,\s]*多等我一下|说话慢[，,\s]*多等我一下)(?:吧|好吗|行吗|可以吗)?[。！？!?.\s]*$/u;

const WAIT_MORE_OFF_RE =
  /^(?:小可[，,\s]*)?(?:不用多等了|恢复(?:正常|默认)等待|按正常速度等就行)(?:吧)?[。！？!?.\s]*$/u;

const REPLAY_RE =
  /^(?:小可[，,\s]*)?(?:我)?(?:刚才|刚刚)?(?:没听清(?:楚)?|没有听清(?:楚)?|没太听清)(?:[，,\s]*(?:再说一遍|重说一遍|重复一遍|再念一遍|请再说一次|再讲一遍))?[。！？!?.\s]*$|^(?:小可[，,\s]*)?(?:请|麻烦|帮我)?(?:再说一遍|重说一遍|再重复一遍|重复一下刚才的回答|再念一遍刚才的)(?:吧|好吗|行吗)?[。！？!?.\s]*$/u;

const CHALLENGE_RE =
  /^(?:小可[，,\s]*)?(?:你)?(?:确定吗|真的确定吗|你确定|确定没说错吗|不对|不对吧|不对[，,\s]*(?:再看看|再查查|再查一下|再核实一下|你确定吗|错了|不是.*|.{0,12}(?:就是|应该是|明明是|是[\u4e00-\u9fff]{1,6}(?:旁|部|头|底|框)))|不是吧|不是[。！？!?.\s]*$|再核实一下|重新核实一下|重新查一下|再确认一下|是不是搞错了|说错了吧|好像不对)(?:[。！？!?.\s]*)$/u;

const SHORT_CONFIRM_RE =
  /^(?:好|好的|好呀|好啊|好哒|行|行啊|可以|没问题|嗯|嗯嗯|对|对的|是的|是|是吧|展开讲|展开说说|继续讲|继续说|继续吧|继续)[。！？!?.\s]*$/u;

const PURE_BACKCHANNEL_RE = /^(?:嗯|嗯嗯|哦|哦哦|是吧|对吧|行吧)[。！？!?.\s]*$/u;

const EXPAND_OFFER_RE =
  /(?:要(?:我)?(?:展开|详细|接着|继续)(?:讲|说|介绍|聊)(?:一下)?吗|需要(?:我)?(?:展开|详细|继续)(?:讲|说)吗|想听我(?:展开|详细|继续)(?:讲|说)吗)[？?！!。.\s]*$/u;

const INCOMPLETE_ENDINGS =
  /(?:的是|到了个|了个|了一个|的是个|是那个|把那个|帮我把|帮我查那个|我想查那个|我想问那个|我觉得这个|我接到的是|我收到的是|我收到了一个|我刚看到一个|关于|因为|如果|假如|但是|不过|而且|或者|还有|就是|那个|这个|准备去|正准备|刚才说的那个)$/u;

const COMPLETE_QUESTION_CUE =
  /(?:吗|么|呢|几号|几点|多少|怎么样|如何|什么|为什么|谁|哪里|在哪|怎么写|怎么读|怎么念|笔顺|部首|偏旁|帮我看一下|帮我看看|帮我查|告诉我|翻译|点评|退出)/u;

const WEATHER_NON_QUERY_GUARD =
  /^(?:我)?(?:很|挺|蛮|特别|非常|最|不|不太)?(?:喜欢|爱|讨厌|享受|怀念|害怕)(?:下雨|下雪|雨天|雪天|淋雨|看雨|听雨|看雪)|^(?:雨|下雪|下雨|雪)[。！？!?.\s]*$/u;

export function isIncompleteUtterance(rawText: string, state?: RoomDialogueState): boolean {
  const raw = rawText.trim();
  if (!raw || raw.length > 40) return false;

  // Elliptical follow-ups that are complete given active context are never held.
  if (state?.currentTopic) {
    if (/^(?:那|换|换成)?[\u4e00-\u9fff]{1,10}呢[？?]?$/u.test(raw)) return false;
    if (/^(?:改成|改为|换成)\s*[+-]?\d/u.test(raw)) return false;
  }
  if (SHORT_CONFIRM_RE.test(raw) || TOPIC_SWITCH_RE.test(raw) || REPLAY_RE.test(raw) || CHALLENGE_RE.test(raw)) {
    return false;
  }

  const hasTrailingEllipsis = /(?:……|\.\.\.)\s*$/u.test(raw);
  const stripped = raw.replace(/[….,，、\s]+$/gu, '').trim();
  if (!stripped) return false;

  if (COMPLETE_QUESTION_CUE.test(stripped)) return false;

  if (hasTrailingEllipsis && !/[。！？!?]$/u.test(stripped)) {
    return true;
  }

  if (INCOMPLETE_ENDINGS.test(stripped)) {
    return true;
  }

  // Short bare lead-ins like "我接到的是", "我想", "帮我"
  if (/^(?:我|我想|我想问|我想说|我想查|帮我|给我|请问|刚才那个|我接到了|我收到了)$/u.test(stripped)) {
    return true;
  }

  return false;
}

function joinFragment(prefix: string, continuation: string): string {
  const left = prefix.replace(/[….,，、\s]+$/gu, '');
  const right = continuation.replace(/^[….,，、\s]+/gu, '');
  if (!left) return right;
  if (!right) return left;
  // Avoid duplicating overlap if ASR re-sent the prefix inside the continuation
  if (right.startsWith(left)) return right;
  return left + right;
}

function detectRadicalsMentioned(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/(?:三点水|提手旁|提土旁|木字旁|单人旁|双人旁|口字旁|言字旁|食字旁|金字旁|火字旁|四点底|竖心旁|心字底|草字头|宝盖头|走之底|双耳旁|女字旁|日字旁|月字旁|目字旁|禾木旁|竹字头|米字旁|绞丝旁|虫字旁|贝字旁|足字旁|车字旁|雨字头|门字框|国字框|石字旁|示字旁|衣字旁|王字旁|田字旁|山字旁|马字旁|鸟字旁|鱼字旁|反犬旁|反文旁|立刀旁|牛字旁)/gu)) {
    if (!found.includes(m[0])) found.push(m[0]);
  }
  return found;
}

function normalizePlaceToken(raw: string): string {
  return raw.trim().replace(/^那|^换(?:成)?|^看看|^查查/u, '').replace(/(?:那边|那儿|那里|的)?(?:呢|吧|吗|啊|呀)[？?。！!\s]*$/u, '').trim();
}

export class PrivateDialogue {
  private readonly rooms = new Map<string, RoomDialogueState>();
  private readonly waitPrefs = new Map<string, WaitPreference>();
  private readonly hanziDict: HanziDictionary;
  private readonly translator?: PrivateTranslator;
  private readonly practiceController: PracticeController;
  private readonly maxRooms: number;
  private readonly slotTtlMs: number;
  private readonly fragmentTtlMs: number;
  private readonly nowFn: () => number;

  constructor(options: PrivateDialogueOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.maxRooms = options.maxRooms ?? MAX_ROOMS_DEFAULT;
    this.slotTtlMs = options.slotTtlMs ?? SLOT_TTL_DEFAULT;
    this.fragmentTtlMs = options.fragmentTtlMs ?? FRAGMENT_TTL_DEFAULT;
    this.hanziDict = new HanziDictionary({ provider: options.hanziProvider, now: this.nowFn });
    this.translator = options.translationProvider
      ? new PrivateTranslator(options.translationProvider, { now: this.nowFn })
      : undefined;
    this.practiceController = new PracticeController(options.practiceResponder ?? defaultPracticeResponder, {
      now: this.nowFn,
    });
  }

  private touchRoom(room: string, now: number): RoomDialogueState {
    let state = this.rooms.get(room);
    if (state) {
      // LRU bump
      this.rooms.delete(room);
      state.updatedAt = now;
      this.rooms.set(room, state);
      return state;
    }
    if (this.rooms.size >= this.maxRooms) {
      const oldest = this.rooms.keys().next().value;
      if (oldest !== undefined) this.rooms.delete(oldest);
    }
    state = { room, updatedAt: now };
    this.rooms.set(room, state);
    return state;
  }

  getRoomState(room: string): Readonly<RoomDialogueState> | undefined {
    return this.rooms.get(room);
  }

  clearRoom(room: string): void {
    this.rooms.delete(room);
  }

  isPracticeActive(room: string): boolean {
    return Boolean(this.rooms.get(room)?.practice?.active);
  }

  /**
   * Read-only preflight check: returns true only when this utterance has no
   * active multi-turn slot/fragment/confirmation and matches no deterministic
   * PrivateDialogue state machine handler. Never mutates room state.
   */
  canSpeculate(room: string, userText: string, now = this.nowFn()): boolean {
    const raw = userText.trim();
    if (!raw) return false;
    const state = this.rooms.get(room);
    if (state) {
      if (state.practice?.active) return false;
      if (state.incompleteFragment && now - state.incompleteFragment.at <= this.fragmentTtlMs) return false;
      if (state.pendingConfirmation && now <= state.pendingConfirmation.expiresAt) return false;
      if (state.currentTopic && state.currentTopic !== 'chat') {
        const slotAt =
          state.weatherSlot?.updatedAt ??
          state.clockSlot?.updatedAt ??
          state.hanziSlot?.updatedAt ??
          state.calcSlot?.updatedAt ??
          state.translationSlot?.updatedAt ??
          0;
        if (!slotAt || now - slotAt <= this.slotTtlMs) return false;
      }
    }
    if (classifyPracticeTurn(raw, state?.practice)) return false;
    const swapGenerative = !state?.pendingConfirmation && !state?.incompleteFragment
      && isGenerativeSwapOne(raw, state?.lastTurn?.userText, state?.lastTurn?.replyText);
    if (WAIT_MORE_ON_RE.test(raw) || WAIT_MORE_OFF_RE.test(raw) || (!swapGenerative && startsNewTopic(raw))) return false;
    if (isIncompleteUtterance(raw, state)) return false;
    if (SHORT_CONFIRM_RE.test(raw) || REPLAY_RE.test(raw) || CHALLENGE_RE.test(raw)) return false;
    if (parseHanziQuery(raw, state?.hanziSlot)) return false;
    if (resolveCalculation(raw, state?.calcSlot, now)) return false;
    if (parseTranslationIntent(raw, state?.translationSlot, state?.currentTopic === 'translation')) return false;
    const bareCity = /^(?:小可[，,\s]*)?(?:那)?([\u4e00-\u9fff]{2,8}?)(?:市)?(?:那边|那儿|那里)?呢[？?。！!\s]*$/u.exec(raw.normalize('NFKC'));
    if (bareCity && (inspectWeatherPlace(bareCity[1]).status === 'unique' || resolveCityTimezone(bareCity[1]))) return false;
    return true;
  }

  clearTopic(room: string): void {
    const state = this.rooms.get(room);
    if (state) this.clearTopicState(state);
  }

  getWaitPreference(key = 'owner'): WaitPreference {
    return this.waitPrefs.get(key) ?? { mode: 'normal', pauseWindowMs: 900, updatedAt: 0 };
  }

  setWaitPreference(key: string, mode: WaitMode, now = this.nowFn()): WaitPreference {
    const pref: WaitPreference = {
      mode,
      pauseWindowMs: mode === 'extended' ? 2_200 : 900,
      updatedAt: now,
    };
    this.waitPrefs.set(key, pref);
    return pref;
  }

  /**
   * Register an explicit single-room pending confirmation (e.g., pending memory write
   * or binary expand offer). Cleared automatically upon topic switch or expiry.
   */
  registerPendingConfirmation(
    room: string,
    pending: Omit<PendingConfirmation, 'id' | 'createdAt' | 'expiresAt'> & { ttlMs?: number; now?: number },
  ): PendingConfirmation {
    const now = pending.now ?? this.nowFn();
    const state = this.touchRoom(room, now);
    const entry: PendingConfirmation = {
      id: randomUUID(),
      kind: pending.kind,
      prompt: pending.prompt,
      sourceAssistantText: pending.sourceAssistantText,
      payload: pending.payload,
      execute: pending.execute,
      createdAt: now,
      expiresAt: now + (pending.ttlMs ?? CONFIRM_TTL_DEFAULT),
    };
    state.pendingConfirmation = entry;
    return entry;
  }

  /**
   * Record a turn handled outside PrivateDialogue (e.g., ordinary LLM reply in server.ts)
   * so same-room replay ("没听清") and binary offer confirmation ("要展开讲吗？-> 好") work.
   */
  recordExternalTurn(
    room: string,
    turn: {
      userText: string;
      replyText: string;
      topic?: DialogueTopic;
      tool?: string;
      sources?: SearchResult['sources'];
      verified?: boolean;
      preserveTopic?: boolean;
      now?: number;
    },
  ): void {
    const now = turn.now ?? this.nowFn();
    const state = this.touchRoom(room, now);
    const turnId = randomUUID();
    const topic = turn.topic ?? 'chat';
    state.lastTurn = {
      turnId,
      userText: turn.userText,
      replyText: turn.replyText,
      topic,
      tool: turn.tool,
      sources: turn.sources,
      verified: turn.verified ?? false,
      at: now,
    };
    if (!turn.preserveTopic) {
      state.currentTopic = topic;
      if (topic === 'chat') {
        state.weatherSlot = undefined;
        state.clockSlot = undefined;
      }
    }
    if (EXPAND_OFFER_RE.test(turn.replyText)) {
      state.pendingConfirmation = {
        id: randomUUID(),
        kind: 'expand_reply',
        prompt: turn.userText,
        sourceAssistantText: turn.replyText,
        createdAt: now,
        expiresAt: now + CONFIRM_TTL_DEFAULT,
      };
    }
  }

  /**
   * Hydrate same-room trailing history when a room receives an existing message pair
   * (e.g. a previous unverified LLM answer, weather/clock context after memory eviction,
   * or an assistant offer like "要展开讲吗？").
   * Never leaks across rooms; never treats history as a verified fact source.
   */
  private hydrateFromHistory(state: RoomDialogueState, history: readonly TextTurn[] | undefined, now: number): void {
    if (!history || history.length === 0) return;
    const lastAssistant = history.at(-1);
    if (!lastAssistant || lastAssistant.role !== 'assistant') return;
    const prevUser = history.length >= 2 && history.at(-2)?.role === 'user' ? history.at(-2)! : undefined;
    const tailSig = `${prevUser?.content ?? ''}::${lastAssistant.content}`;
    if (state.hydratedHistoryTail === tailSig) return;
    state.hydratedHistoryTail = tailSig;

    // Seed an implicit expand offer if the assistant just asked "要展开讲吗？"
    if (!state.pendingConfirmation && EXPAND_OFFER_RE.test(lastAssistant.content)) {
      state.pendingConfirmation = {
        id: randomUUID(),
        kind: 'expand_reply',
        prompt: prevUser?.content ?? lastAssistant.content,
        sourceAssistantText: lastAssistant.content,
        createdAt: now,
        expiresAt: now + CONFIRM_TTL_DEFAULT,
      };
    }

    // Seed unverified prior turn if room doesn't already have a newer tracked turn.
    if (!state.lastTurn && prevUser) {
      const hq = parseHanziQuery(prevUser.content);
      if (hq && hq.kind === 'char') {
        state.currentTopic = 'hanzi';
        state.hanziSlot = { char: hq.char, words: hq.words, asked: hq.asked, updatedAt: now };
        state.lastTurn = {
          turnId: `hist-${randomUUID()}`,
          userText: prevUser.content,
          replyText: lastAssistant.content,
          topic: 'hanzi',
          verified: false,
          hanziQuery: hq,
          at: now,
        };
        return;
      }

      // Hydrate weather context from trailing history (including 1-step weather follow-up)
      const hydratedWeather = this.inferWeatherSlotFromHistory(history, now);
      if (hydratedWeather) {
        state.currentTopic = 'weather';
        state.weatherSlot = hydratedWeather.slot;
        state.lastTurn = {
          turnId: `hist-${randomUUID()}`,
          userText: prevUser.content,
          replyText: lastAssistant.content,
          topic: 'weather',
          verified: false,
          weatherRequest: hydratedWeather.request,
          at: now,
        };
        return;
      }

      // Hydrate clock context from trailing history
      const prevClockParsed = spokenClock(prevUser.content);
      const prevClock = resolveClock(prevClockParsed.text, []);
      if (prevClock && prevClock.kind === 'clock') {
        const place = prevClock.place_label === '北京时间' ? '北京' : prevClock.place_label;
        state.currentTopic = 'clock';
        state.clockSlot = {
          place,
          iana: prevClock.iana,
          placeLabel: prevClock.place_label,
          requested: prevClock.requested,
          updatedAt: now,
        };
        state.lastTurn = {
          turnId: `hist-${randomUUID()}`,
          userText: prevUser.content,
          replyText: lastAssistant.content,
          topic: 'clock',
          verified: false,
          clockRequest: prevClock,
          at: now,
        };
        return;
      }

      // Hydrate calculation context from trailing history
      const prevCalc = resolveCalculation(prevUser.content, undefined, now);
      if (prevCalc) {
        state.currentTopic = 'calc';
        state.calcSlot = prevCalc.nextState;
        state.lastTurn = {
          turnId: `hist-${randomUUID()}`,
          userText: prevUser.content,
          replyText: lastAssistant.content,
          topic: 'calc',
          verified: false,
          at: now,
        };
        return;
      }

      state.lastTurn = {
        turnId: `hist-${randomUUID()}`,
        userText: prevUser.content,
        replyText: lastAssistant.content,
        topic: state.currentTopic ?? 'chat',
        verified: false,
        at: now,
      };
    }
  }

  private inferWeatherSlotFromHistory(
    history: readonly TextTurn[],
    now: number,
  ): { slot: WeatherSlot; request?: PlaceWeatherRequest } | undefined {
    const prevUser = history.length >= 2 && history.at(-2)?.role === 'user' ? history.at(-2)!.content : undefined;
    if (!prevUser) return undefined;

    const parseWeather = (text: string) => {
      if (WEATHER_NON_QUERY_GUARD.test(text.normalize('NFKC').trim())) return undefined;
      const lookup = automaticLookupText(text);
      if (lookup === undefined) return undefined;
      return weatherIntent(lookup,now);
    };

    const direct = parseWeather(prevUser);
    if (direct?.request) {
      return {
        slot: {
          place: direct.request.place,
          calendarDate: direct.calendarDate,
          dayOffset: direct.request.day_offset as 0 | 1 | 2,
          metric: direct.request.metric,
          updatedAt: now,
        },
        request: direct.request,
      };
    }
    if (direct?.target && !direct.unsupported && !direct.ambiguous) {
      return {
        slot: {
          dayOffset: direct.target.day_offset as 0 | 1 | 2,
          calendarDate: direct.calendarDate,
          metric: direct.target.metric,
          updatedAt: now,
        },
      };
    }

    // Check 1-step follow-up: e.g. [u0="北京明天天气", a0="...", u1="上海呢", a1="..."]
    const earlierUser = history.length >= 4 && history.at(-4)?.role === 'user' ? history.at(-4)!.content : undefined;
    if (!earlierUser) return undefined;
    const base = parseWeather(earlierUser);
    if (!base?.target || base.unsupported || base.ambiguous) return undefined;
    const basePlace = base.request?.place;
    const compact = prevUser.normalize('NFKC').replace(/[\s，。！？,.!?、]/gu, '');
    const dateOnly = /^(?:那|换|换成)?(今天|明天|后天)(?:的)?(?:天气)?(?:呢|吧|吗|啊|呀)?$/u.exec(compact);
    if (dateOnly && basePlace) {
      const dayOffset: 0 | 1 | 2 = dateOnly[1] === '后天' ? 2 : dateOnly[1] === '明天' ? 1 : 0;
      const metric = dayOffset > 0 && base.target.metric === 'current' ? 'forecast' : base.target.metric;
      const request: PlaceWeatherRequest = { place: basePlace, day_offset: dayOffset, metric };
      return { slot: { place: basePlace, dayOffset, metric, updatedAt: now }, request };
    }
    const placeFollow = followupPlace(prevUser) ?? (() => {
      const p = normalizePlaceToken(prevUser);
      return p && inspectWeatherPlace(p).status === 'unique' ? p : undefined;
    })();
    if (placeFollow) {
      const request: PlaceWeatherRequest = {
        place: placeFollow,
        day_offset: base.target.day_offset,
        metric: base.target.metric,
      };
      return {
        slot: {
          place: placeFollow,
          dayOffset: base.target.day_offset as 0 | 1 | 2,
          metric: base.target.metric,
          updatedAt: now,
        },
        request,
      };
    }
    return undefined;
  }

  private clearTopicState(state: RoomDialogueState): void {
    state.currentTopic = undefined;
    state.lastTurn = undefined;
    state.weatherSlot = undefined;
    state.clockSlot = undefined;
    state.hanziSlot = undefined;
    state.calcSlot = undefined;
    state.translationSlot = undefined;
    state.pendingConfirmation = undefined;
    state.incompleteFragment = undefined;
  }

  private expireStaleSlots(state: RoomDialogueState, now: number, waitKey: string): void {
    const fragTtl = this.getWaitPreference(waitKey).mode === 'extended'
      ? Math.max(this.fragmentTtlMs * 2, 60_000)
      : this.fragmentTtlMs;
    if (state.incompleteFragment && now - state.incompleteFragment.at > fragTtl) {
      state.incompleteFragment = undefined;
    }
    if (state.pendingConfirmation && now > state.pendingConfirmation.expiresAt) {
      state.pendingConfirmation = undefined;
    }
    if (state.weatherSlot && now - state.weatherSlot.updatedAt > this.slotTtlMs) {
      state.weatherSlot = undefined;
    }
    if (state.clockSlot && now - state.clockSlot.updatedAt > this.slotTtlMs) {
      state.clockSlot = undefined;
    }
    if (state.hanziSlot && now - state.hanziSlot.updatedAt > this.slotTtlMs) {
      state.hanziSlot = undefined;
    }
    if (state.calcSlot && now - state.calcSlot.updatedAt > this.slotTtlMs) {
      state.calcSlot = undefined;
    }
    if (state.translationSlot && now - state.translationSlot.updatedAt > this.slotTtlMs) {
      state.translationSlot = undefined;
    }
  }

  async handleTurn(req: DialogueTurnRequest): Promise<DialogueTurnResult | undefined> {
    const { room, signal, history = [], callbacks = {} } = req;
    const now = req.now ?? this.nowFn();
    const waitKey = req.store === false ? room : (req.ownerId ?? room);
    const allowNetwork = req.allowNetwork ?? true;
    const tools: DialogueToolFlags = {
      weather: req.tools?.weather ?? true,
      clock: req.tools?.clock ?? true,
      search: req.tools?.search ?? true,
    };

    signal.throwIfAborted();
    const state = this.touchRoom(room, now);
    this.expireStaleSlots(state, now, waitKey);
    this.hydrateFromHistory(state, history, now);

    let effectiveText = req.userText.trim();
    if (!effectiveText) return undefined;

    let exitedPractice = false;
    let mergedFragment = false;

    // -----------------------------------------------------------------------
    // 1. Practice Mode (Scenario 20)
    // -----------------------------------------------------------------------
    const practiceIntent = classifyPracticeTurn(effectiveText, state.practice);
    if (practiceIntent) {
      const outcome = await this.practiceController.handle(practiceIntent, state.practice, signal);
      signal.throwIfAborted();
      state.practice = outcome.session;

      if (outcome.action === 'pass_through_after_exit' && outcome.remainder) {
        // Exited practice cleanly; keep call open and route remainder normally.
        exitedPractice = true;
        effectiveText = outcome.remainder;
        state.currentTopic = undefined;
        state.pendingConfirmation = undefined;
      } else if (outcome.action === 'real_fact_escape' && outcome.remainder) {
        // Explicit real personal fact inside practice: pass to memory pipeline without simulated flag.
        return {
          handled: false,
          rewrittenText: outcome.remainder,
          route: 'practice_real_fact_escape',
          metadata: { simulated: false },
        };
      } else {
        if (outcome.action === 'started') {
          state.pendingConfirmation = undefined;
          state.incompleteFragment = undefined;
          state.currentTopic = 'practice';
        } else if (outcome.action === 'exited') {
          state.currentTopic = undefined;
        }
        state.lastTurn = {
          turnId: randomUUID(),
          userText: effectiveText,
          replyText: outcome.text,
          topic: outcome.session?.active ? 'practice' : 'chat',
          tool: 'practice',
          verified: false,
          at: now,
        };
        return {
          handled: true,
          text: outcome.text,
          route: outcome.action === 'exited' ? 'practice_exit' : 'practice',
          tool: 'practice',
          excluded: outcome.excluded,
          feedbackEligible: false,
          modelReceipt: outcome.modelReceipt,
          metadata: {
            topic: outcome.session?.active ? 'practice' : 'chat',
            simulated: outcome.simulated,
            practice: {
              active: Boolean(outcome.session?.active),
              role: outcome.session?.role,
              questionIndex: outcome.session?.currentQuestionIndex,
              referencedRounds: outcome.referencedRounds,
            },
          },
        };
      }
    }

    // -----------------------------------------------------------------------
    // 2. Owner Wait Preference ("多等我一下", Scenario 03)
    // -----------------------------------------------------------------------
    if (WAIT_MORE_ON_RE.test(effectiveText)) {
      const pref = this.setWaitPreference(waitKey, 'extended', now);
      return {
        handled: true,
        text: '好的，我会多等你一下，等你把话说完再回答。',
        route: 'wait_preference',
        tool: 'dialogue_settings',
        excluded: true,
        metadata: { waitPreference: pref, exitedPractice: exitedPractice || undefined },
      };
    }
    if (WAIT_MORE_OFF_RE.test(effectiveText)) {
      const pref = this.setWaitPreference(waitKey, 'normal', now);
      return {
        handled: true,
        text: '好的，已恢复默认等待节奏。',
        route: 'wait_preference',
        tool: 'dialogue_settings',
        excluded: true,
        metadata: { waitPreference: pref, exitedPractice: exitedPractice || undefined },
      };
    }

    // -----------------------------------------------------------------------
    // 3. Explicit Topic Switch (Scenario 04) — clears pending/fragment/topic
    // -----------------------------------------------------------------------
    if (PICK_TOPIC_RE.test(effectiveText)) {
      this.clearTopicState(state);
      return {
        handled: true,
        text: '好，换个话题。要不聊聊你今天接下来的安排，或者你最近想了解的一个主题？',
        route: 'topic_switch',
        excluded: true,
        metadata: { topic: 'chat', executedPending: false },
      };
    }
    const prevUserForSwap = history.findLast(t => t.role === 'user')?.content ?? state.lastTurn?.userText ?? '';
    const prevAssistantForSwap = history.findLast(t => t.role === 'assistant')?.content ?? state.lastTurn?.replyText ?? '';
    const swapGenerative = !state.pendingConfirmation && !state.incompleteFragment
      && isGenerativeSwapOne(effectiveText, prevUserForSwap, prevAssistantForSwap);
    const topicSwitch = swapGenerative ? null : TOPIC_SWITCH_RE.exec(effectiveText);
    if (topicSwitch) {
      this.clearTopicState(state);
      const remainder = (topicSwitch[1] ?? '').trim();
      if (!remainder) {
        return {
          handled: true,
          text: '好，换个话题，你想聊什么？',
          route: 'topic_switch',
          excluded: true,
          metadata: { topic: 'chat', executedPending: false },
        };
      }
      effectiveText = remainder;
    }

    // -----------------------------------------------------------------------
    // 4. Incomplete Fragment Merge / Hold (Scenario 03)
    // -----------------------------------------------------------------------
    if (state.incompleteFragment) {
      if (/^(?:算了|不用了|没事|没事了)[。！？!?.\s]*$/u.test(effectiveText)) {
        state.incompleteFragment = undefined;
        return {
          handled: true,
          text: '好，有需要再叫我。',
          route: 'incomplete_cancel',
          excluded: true,
        };
      }
      const combined = joinFragment(state.incompleteFragment.text, effectiveText);
      state.incompleteFragment = undefined;
      if (isIncompleteUtterance(combined, state)) {
        state.incompleteFragment = { text: combined.replace(/[….\s]+$/u, ''), at: now };
        return {
          handled: true,
          text: '嗯，你接着说。',
          route: 'incomplete_hold',
          tool: 'dialogue_hold',
          excluded: true,
          metadata: { holdingFragment: true },
        };
      }
      effectiveText = combined;
      mergedFragment = true;
    } else if (isIncompleteUtterance(effectiveText, state)) {
      state.incompleteFragment = { text: effectiveText.replace(/[….\s]+$/u, ''), at: now };
      return {
        handled: true,
        text: '嗯，你接着说。',
        route: 'incomplete_hold',
        tool: 'dialogue_hold',
        excluded: true,
        metadata: { holdingFragment: true },
      };
    }

    // -----------------------------------------------------------------------
    // 5. Short Confirmation / Backchannel Guard (Scenario 04)
    // -----------------------------------------------------------------------
    if (SHORT_CONFIRM_RE.test(effectiveText)) {
      const pending = state.pendingConfirmation;
      if (pending && now <= pending.expiresAt) {
        // Consume one-shot confirmation so a second "好" cannot re-execute.
        state.pendingConfirmation = undefined;

        if (pending.execute) {
          const res = await pending.execute(signal);
          signal.throwIfAborted();
          state.lastTurn = {
            turnId: randomUUID(),
            userText: effectiveText,
            replyText: res.text,
            topic: state.currentTopic ?? 'chat',
            tool: res.tool,
            sources: res.sources,
            verified: true,
            at: now,
          };
          return {
            handled: true,
            text: res.text,
            route: res.route ?? 'confirmed_action',
            tool: res.tool,
            sources: res.sources,
            excluded: res.excluded ?? true,
            metadata: { confirmedKind: pending.kind, executedPending: true },
          };
        }

        if (pending.kind === 'expand_reply') {
          if (callbacks.runExpand) {
            const expanded = await callbacks.runExpand(
              {
                prompt: pending.prompt,
                priorAssistant: pending.sourceAssistantText ?? '',
                history,
              },
              signal,
            );
            signal.throwIfAborted();
            state.lastTurn = {
              turnId: randomUUID(),
              userText: effectiveText,
              replyText: expanded,
              topic: 'chat',
              verified: false,
              at: now,
            };
            return {
              handled: true,
              text: expanded,
              route: 'confirmed_expand',
              excluded: false,
              feedbackEligible: true,
              metadata: { confirmedKind: 'expand_reply', executedPending: true },
            };
          }
          return {
            handled: false,
            rewrittenText: `请接着展开详细讲刚才关于「${pending.prompt}」的内容。`,
            route: 'confirmed_expand',
            metadata: { confirmedKind: 'expand_reply', executedPending: true },
          };
        }
      }

      // No active unambiguous confirmation in this room: never execute any old action.
      const ack = PURE_BACKCHANNEL_RE.test(effectiveText) ? '嗯，我在听。' : '好，你想聊点什么？';
      return {
        handled: true,
        text: ack,
        route: 'short_ack',
        excluded: true,
        metadata: { executedPending: false },
      };
    }

    // Any non-confirmation user turn supersedes a stale pending confirmation.
    state.pendingConfirmation = undefined;

    // -----------------------------------------------------------------------
    // 6. Scenario 02: Replay ("没听清") & Re-verify ("你确定吗" / "不对")
    // -----------------------------------------------------------------------
    if (REPLAY_RE.test(effectiveText)) {
      if (!state.lastTurn) {
        return {
          handled: true,
          text: '这一通刚才还没有播报过内容，你想了解什么？',
          route: 'replay_empty',
          excluded: true,
          metadata: { toolExecuted: false },
        };
      }
      return {
        handled: true,
        text: state.lastTurn.replyText,
        route: 'replay',
        sources: state.lastTurn.sources,
        excluded: true,
        metadata: {
          topic: state.lastTurn.topic,
          toolExecuted: false,
          replayedTurnId: state.lastTurn.turnId,
        },
      };
    }

    if (CHALLENGE_RE.test(effectiveText)) {
      return this.handleChallenge(state, effectiveText, signal, now, tools, allowNetwork, callbacks);
    }

    // -----------------------------------------------------------------------
    // 7. Scenario 01 (+02 target replacement): Hanzi Dictionary
    // -----------------------------------------------------------------------
    const hanziQuery = parseHanziQuery(effectiveText, state.hanziSlot);
    if (hanziQuery) {
      const answer = await this.hanziDict.resolve(hanziQuery, signal, {
        allowProvider: tools.search && allowNetwork,
      });
      signal.throwIfAborted();
      if (hanziQuery.kind === 'char') {
        state.currentTopic = 'hanzi';
        state.hanziSlot = {
          char: hanziQuery.char,
          words: hanziQuery.words,
          asked: hanziQuery.asked,
          updatedAt: now,
        };
      }
      state.lastTurn = {
        turnId: randomUUID(),
        userText: effectiveText,
        replyText: answer.text,
        topic: 'hanzi',
        tool: 'hanzi_dict',
        sources: answer.sources,
        verified: answer.verifiedFields.length > 0,
        hanziQuery: hanziQuery.kind === 'char' ? hanziQuery : undefined,
        at: now,
      };
      return this.buildHanziResult(answer, 'hanzi_dict', {
        mergedFragment: mergedFragment || undefined,
        exitedPractice: exitedPractice || undefined,
      });
    }

    // -----------------------------------------------------------------------
    // 8. Scenario 18: Deterministic Arithmetic & Unit Conversion + Oral Revision
    // -----------------------------------------------------------------------
    // In a weather follow-up, a written calendar date such as 2026-12-01 is not subtraction.
    const calendarQuestion = state.currentTopic === 'weather' && weatherCalendarDate(effectiveText.normalize('NFKC')) &&
      weatherIntent(effectiveText, now, state.weatherSlot);
    const calc = calendarQuestion ? undefined : resolveCalculation(effectiveText, state.calcSlot, now);
    if (calc) {
      state.currentTopic = 'calc';
      state.calcSlot = calc.nextState;
      state.lastTurn = {
        turnId: randomUUID(),
        userText: effectiveText,
        replyText: calc.text,
        topic: 'calc',
        tool: 'calculator',
        verified: !calc.needsClarification,
        at: now,
      };
      return {
        handled: true,
        text: calc.text,
        route: 'calculator',
        tool: 'calculator',
        excluded: true,
        metadata: {
          topic: 'calc',
          toolExecuted: true,
          mergedFragment: mergedFragment || undefined,
          exitedPractice: exitedPractice || undefined,
          calc: {
            args: calc.args,
            value: calc.value,
            unitSymbol: calc.unitSymbol,
            exact: calc.exact,
            needsClarification: calc.needsClarification,
          },
        },
      };
    }

    // -----------------------------------------------------------------------
    // 9. Scenario 19: Bilingual Translation & Slow Playback
    // -----------------------------------------------------------------------
    const translationIntent = parseTranslationIntent(effectiveText, state.translationSlot, state.currentTopic === 'translation');
    if (translationIntent) {
      if (!this.translator) {
        return {
          handled: true,
          text: '当前语言翻译服务未配置或不可用，本次未能完成翻译。',
          route: 'translation',
          tool: 'translation',
          excluded: true,
          metadata: {
            topic: 'translation',
            toolExecuted: false,
            translation: {
              ok: false,
              action: 'unavailable',
              text: '当前语言翻译服务未配置或不可用，本次未能完成翻译。',
              modelCalls: 0,
            },
          },
        };
      }
      const outcome = await this.translator.handle(translationIntent, signal, state.translationSlot);
      signal.throwIfAborted();
      if (!outcome.ok && translationIntent.kind === 'translate') {
        state.currentTopic = 'translation';
        state.translationSlot = undefined;
      }
      if (outcome.ok && outcome.nextState) {
        state.currentTopic = 'translation';
        state.translationSlot = outcome.nextState;
        state.lastTurn = {
          turnId: randomUUID(),
          userText: effectiveText,
          replyText: outcome.text,
          topic: 'translation',
          tool: outcome.action === 'playback' ? 'translation_playback' : 'translation',
          verified: true,
          at: now,
        };
      }
      return {
        handled: true,
        text: outcome.text,
        route: outcome.action === 'playback' ? 'translation_playback' : 'translation',
        tool: outcome.action === 'playback' ? 'translation_playback' : 'translation',
        excluded: true,
        modelReceipt: outcome.modelReceipt,
        metadata: {
          topic: 'translation',
          toolExecuted: outcome.modelCalls > 0,
          mergedFragment: mergedFragment || undefined,
          exitedPractice: exitedPractice || undefined,
          translation: outcome,
        },
      };
    }

    // -----------------------------------------------------------------------
    // 10. Scenario 05 (+03/04): City, Date & Time Elliptical Follow-ups & Direct Clock/Weather
    // -----------------------------------------------------------------------
    const geoTimeResult = await this.handleWeatherAndClock(
      state,
      effectiveText,
      history,
      req.store ?? true,
      signal,
      now,
      tools,
      allowNetwork,
      callbacks,
      { mergedFragment, exitedPractice },
    );
    if (geoTimeResult) return geoTimeResult;

    // If we merged a fragment or exited practice with a general-chat remainder, pass rewrittenText down.
    if (mergedFragment || exitedPractice) {
      return {
        handled: false,
        rewrittenText: effectiveText,
        route: mergedFragment ? 'merged_fragment' : 'practice_exit_forward',
        metadata: {
          mergedFragment: mergedFragment || undefined,
          exitedPractice: exitedPractice || undefined,
        },
      };
    }

    return undefined;
  }

  private async handleChallenge(
    state: RoomDialogueState,
    userText: string,
    signal: AbortSignal,
    now: number,
    tools: DialogueToolFlags,
    allowNetwork: boolean,
    callbacks: DialogueCallbacks,
  ): Promise<DialogueTurnResult> {
    const disputed = state.lastTurn;
    if (!disputed) {
      return {
        handled: true,
        text: '你指的是哪件事或哪条内容？告诉我具体对象我来帮你重新核实。',
        route: 'reverify_clarify',
        excluded: true,
        metadata: { toolExecuted: false },
      };
    }

    if (disputed.topic === 'hanzi' && disputed.hanziQuery) {
      // Never trust disputed.replyText as a factual source; force a fresh dictionary verification.
      const fresh = await this.hanziDict.resolve(disputed.hanziQuery, signal, {
        forceRefresh: true,
        allowProvider: tools.search && allowNetwork,
      });
      signal.throwIfAborted();

      const oldRadicals = detectRadicalsMentioned(disputed.replyText);
      const userClaimedRadicals = detectRadicalsMentioned(userText);
      const verifiedRad = fresh.entry?.radicalName;
      const oldWasWrong = Boolean(verifiedRad && oldRadicals.length > 0 && !oldRadicals.includes(verifiedRad));
      const userInsistsWrong = Boolean(verifiedRad && userClaimedRadicals.length > 0 && !userClaimedRadicals.includes(verifiedRad));

      let replyText: string;
      if (fresh.verifiedFields.length === 0) {
        replyText = `我刚重新查了字典，但目前没有查到「${disputed.hanziQuery.char}」的可核实记录，刚才的回答不能当作定论。`;
      } else if (oldWasWrong) {
        replyText = `刚才说错了，我重新查了字典核实：${fresh.text}`;
      } else if (userInsistsWrong) {
        replyText = `我刚重新核实了字典，不是${userClaimedRadicals[0]}。${fresh.text}`;
      } else {
        replyText = `我刚重新核实了字典，结果一致：${fresh.text}`;
      }

      const verifiedTurn: RecordedTurn = {
        turnId: randomUUID(),
        userText,
        replyText,
        topic: 'hanzi',
        tool: 'hanzi_dict',
        sources: fresh.sources,
        verified: fresh.verifiedFields.length > 0,
        hanziQuery: disputed.hanziQuery,
        at: now,
      };
      state.lastTurn = verifiedTurn;
      return {
        handled: true,
        text: replyText,
        route: 'reverify',
        tool: 'hanzi_dict',
        sources: fresh.sources,
        excluded: true,
        metadata: {
          topic: 'hanzi',
          toolExecuted: true,
          disputedTurnId: disputed.turnId,
          corrected: oldWasWrong,
          hanzi: {
            char: fresh.char,
            display: fresh.display,
            verifiedFields: fresh.verifiedFields,
            missingFields: fresh.missingFields,
            cacheHit: fresh.cacheHit,
            providerCalls: fresh.providerCalls,
          },
        },
      };
    }

    if (disputed.topic === 'weather' && disputed.weatherRequest && callbacks.runWeather) {
      if (!tools.weather || !allowNetwork) {
        return {
          handled: true,
          text: !tools.weather ? '私人后台已关闭天气查询。' : '当前不允许联网查询，无法重新核实天气预报。',
          route: 'reverify',
          tool: 'weather',
          sources: [],
          excluded: true,
        };
      }
      const fresh = await callbacks.runWeather(disputed.weatherRequest, signal, now);
      signal.throwIfAborted();
      const replyText = `我重新核实了天气预报：${fresh.text}`;
      state.lastTurn = {
        turnId: randomUUID(),
        userText,
        replyText,
        topic: 'weather',
        tool: 'weather',
        sources: fresh.sources,
        verified: true,
        weatherRequest: disputed.weatherRequest,
        at: now,
      };
      return {
        handled: true,
        text: replyText,
        route: 'reverify',
        tool: 'weather',
        sources: fresh.sources,
        excluded: true,
        metadata: { topic: 'weather', toolExecuted: true, disputedTurnId: disputed.turnId },
      };
    }

    if (disputed.topic === 'clock' && disputed.clockRequest) {
      if (!tools.clock) {
        return { handled: true, text: '私人后台已关闭时间查询。', route: 'reverify', excluded: true };
      }
      const clockText = (callbacks.runClock ?? answerClock)(disputed.clockRequest, now);
      const replyText = `我重新核对了一下时间：${clockText}`;
      state.lastTurn = {
        turnId: randomUUID(),
        userText,
        replyText,
        topic: 'clock',
        tool: 'clock',
        verified: true,
        clockRequest: disputed.clockRequest,
        at: now,
      };
      return {
        handled: true,
        text: replyText,
        route: 'reverify',
        tool: 'clock',
        excluded: true,
        metadata: { topic: 'clock', toolExecuted: true, disputedTurnId: disputed.turnId },
      };
    }

    return {
      handled: true,
      text: `你刚才问的是「${disputed.userText}」。请告诉我你怀疑哪一部分，或者给出更具体的对象，我来重新核实。`,
      route: 'reverify_clarify',
      excluded: true,
      metadata: { disputedTurnId: disputed.turnId, toolExecuted: false },
    };
  }

  private buildHanziResult(
    answer: HanziAnswer,
    route: string,
    extra: Partial<DialogueTurnMetadata>,
  ): DialogueTurnResult {
    return {
      handled: true,
      text: answer.text,
      route,
      tool: answer.asked === 'homophone' ? 'hanzi_clarify' : 'hanzi_dict',
      sources: answer.sources,
      excluded: true,
      metadata: {
        ...extra,
        topic: 'hanzi',
        toolExecuted: answer.providerCalls > 0,
        hanzi: {
          char: answer.char,
          display: answer.display,
          verifiedFields: answer.verifiedFields,
          missingFields: answer.missingFields,
          cacheHit: answer.cacheHit,
          providerCalls: answer.providerCalls,
        },
      },
    };
  }

  private async handleWeatherAndClock(
    state: RoomDialogueState,
    text: string,
    history: readonly TextTurn[],
    store: boolean,
    signal: AbortSignal,
    now: number,
    tools: DialogueToolFlags,
    allowNetwork: boolean,
    callbacks: DialogueCallbacks,
    flags: { mergedFragment: boolean; exitedPractice: boolean },
  ): Promise<DialogueTurnResult | undefined> {
    const extraMeta: Partial<DialogueTurnMetadata> = {
      mergedFragment: flags.mergedFragment || undefined,
      exitedPractice: flags.exitedPractice || undefined,
    };

    // 10a. Elliptical follow-up on active Weather topic (replace ONLY changed slot)
    if (state.currentTopic === 'weather' && state.weatherSlot) {
      const slot = state.weatherSlot;
      const compact = text.normalize('NFKC').replace(/[\s，。！？,.!?、~～…]/gu, '');
      if (/^(?:[啊嗯哦诶那好行])*(?:不用(?:不用|了)?|不查了?|算了|没事了?|先不查|不要了)[呀吧呢啊啦]*$/u.test(compact)) {
        state.weatherSlot = undefined;
        state.currentTopic = 'chat';
        return {
          handled: true,
          text: '好，那先不查天气啦。',
          route: 'weather_clarify',
          tool: 'weather',
          sources: [],
          excluded: true,
          metadata: { ...extraMeta, topic: 'chat', toolExecuted: false },
        };
      }
      if (!slot.place && /^(?:[啊嗯哦诶那])*(?:随便|都可以|都行|你定|随便查(?:一个|个)?|看你的)[呀吧呢啊啦]*$/u.test(compact)) {
        slot.updatedAt = now;
        return {
          handled: true,
          text: '告诉我一个城市名我就能马上查，比如北京、上海或者深圳？',
          route: 'weather_clarify',
          tool: 'weather',
          sources: [],
          excluded: true,
          metadata: { ...extraMeta, topic: 'weather', toolExecuted: false },
        };
      }
    }
    if (allowNetwork && state.currentTopic === 'weather' && state.weatherSlot) {
      const slot = state.weatherSlot;
      const compact = text.normalize('NFKC').replace(/[\s，。！？,.!?、]/gu, '');

      // Date-only follow-up: "后天呢", "明天呢", "今天呢"
      const dateOnly = /^(?:那|换|换成)?(今天|明天|后天)(?:的)?(?:天气)?(?:呢|吧|吗|啊|呀)?$/u.exec(compact);
      if (dateOnly && slot.place) {
        const dayOffset: 0 | 1 | 2 = dateOnly[1] === '后天' ? 2 : dateOnly[1] === '明天' ? 1 : 0;
        const metric = dayOffset > 0 && slot.metric === 'current' ? 'forecast' : slot.metric;
        if (metric === 'aqi' && dayOffset > 0) {
          return {
            handled: true,
            text: '空气质量只支持查今天的实况，明天或后天可以查天气预报。',
            route: 'weather_clarify',
            tool: 'weather',
            sources: [],
            excluded: true,
            metadata: { ...extraMeta, topic: 'weather', toolExecuted: false },
          };
        }
        return this.executeWeather(state, { place: slot.place, day_offset: dayOffset, metric }, text, signal, now, tools, callbacks, extraMeta);
      }

      // Metric-only follow-up: "空气质量呢", "现在气温呢"
      const metricOnly = /^(?:那)?(空气质量|现在气温|实时气温|当前气温|会下雨吗|下不下雨)(?:呢|吧|吗)?$/u.exec(compact);
      if (metricOnly && slot.place) {
        const metric: WeatherSlot['metric'] = metricOnly[1] === '空气质量'
          ? 'aqi'
          : /现在|实时|当前/u.test(metricOnly[1])
            ? 'current'
            : 'forecast';
        const dayOffset: 0 | 1 | 2 = metric === 'aqi' || metric === 'current' ? 0 : slot.dayOffset;
        return this.executeWeather(state, { place: slot.place, day_offset: dayOffset, metric }, text, signal, now, tools, callbacks, extraMeta);
      }

      // City-only follow-up: "上海呢", "换上海呢", "北京那边呢", "就看看北京的呗"
      const fromFollowup = followupPlace(text);
      const fromNormalized = !fromFollowup ? (() => {
        const p = normalizePlaceToken(text);
        return p && inspectWeatherPlace(p).status === 'unique' ? p : undefined;
      })() : undefined;
      const placeCandidate = fromFollowup ?? fromNormalized;
      if (placeCandidate && slot.calendarDate) {
        const next = weatherCalendarOffset(slot.calendarDate,resolveCityTimezone(placeCandidate) ?? 'Asia/Shanghai',now);
        if (next === undefined || (slot.metric === 'aqi' && next > 0)) return this.calendarUnavailable(extraMeta);
        return this.executeWeather(state,{place:placeCandidate,day_offset:next,metric:slot.metric},text,signal,now,tools,callbacks,extraMeta,slot.calendarDate);
      }
      if (placeCandidate && (fromFollowup || /^(?:那|那去|去|在|到|换|换成|看看|查查)?[\u4e00-\u9fff]{2,12}(?:市)?(?:那边|那儿|那里)?(?:的)?(?:呢|吧|呗|吗|啊|呀)?$/u.test(compact))) {
        return this.executeWeather(
          state,
          { place: placeCandidate, day_offset: slot.dayOffset, metric: slot.metric },
          text,
          signal,
          now,
          tools,
          callbacks,
          extraMeta,
        );
      }
    }

    // 10b. Elliptical follow-up on active Clock topic (replace ONLY changed slot)
    if (state.currentTopic === 'clock' && state.clockSlot) {
      const slot = state.clockSlot;
      const compact = text.normalize('NFKC').replace(/[\s，。！？,.!?、]/gu, '');
      const cityFollow = /^(?:那|换|换成)?([\u4e00-\u9fff]{2,8}?)(?:市)?(?:那边|那儿|那里)?(?:呢|吧|吗)$/u.exec(compact);
      if (cityFollow) {
        const place = cityFollow[1];
        const iana = resolveCityTimezone(place);
        if (iana) {
          const clockReq: ClockRequest = {
            kind: 'clock',
            iana,
            place_label: place === '北京' || place === '中国' ? '北京时间' : place,
            requested: slot.requested,
          };
          return this.executeClock(state, clockReq, place, text, false, store, now, tools, callbacks, extraMeta);
        }
      }
      const fieldFollow = /^(?:那)?(?:现在)?(几点|几号|今天几号|星期几|周几)(?:呢|吧|吗)?$/u.exec(compact);
      if (fieldFollow) {
        const requested: ClockSlot['requested'] = /几号/u.test(fieldFollow[1])
          ? 'date'
          : /星期|周/u.test(fieldFollow[1])
            ? 'weekday'
            : 'time';
        const clockReq: ClockRequest = {
          kind: 'clock',
          iana: slot.iana,
          place_label: slot.placeLabel,
          requested,
        };
        return this.executeClock(state, clockReq, slot.place, text, false, store, now, tools, callbacks, extraMeta);
      }
    }

    // 10c. Bare city follow-up with NO active weather/clock topic in this room (Scenario 04)
    const bareCity = /^(?:小可[，,\s]*)?(?:那)?([\u4e00-\u9fff]{2,8}?)(?:市)?(?:那边|那儿|那里)?呢[？?。！!\s]*$/u.exec(text.normalize('NFKC'));
    if (bareCity && state.currentTopic !== 'weather' && state.currentTopic !== 'clock') {
      const city = bareCity[1];
      if (inspectWeatherPlace(city).status === 'unique' || resolveCityTimezone(city)) {
        return {
          handled: true,
          text: `你是想了解${city}的天气、时间，还是别的信息？`,
          route: 'clarify_topic',
          excluded: true,
          metadata: { ...extraMeta, topic: 'chat', toolExecuted: false },
        };
      }
    }

    // 10d. Direct Clock query (Scenario 05 timezone-accurate resolution)
    const parsedClock = spokenClock(text);
    const prevUserClockTexts = history.filter((t) => t.role === 'user').map((t) => spokenClock(t.content).text);
    const clockReq = resolveClock(parsedClock.text, prevUserClockTexts);
    if (clockReq) {
      const place = clockReq.kind === 'clock'
        ? (clockReq.place_label === '北京时间' ? '北京' : clockReq.place_label)
        : undefined;
      return this.executeClock(state, clockReq, place, text, parsedClock.remember, store, now, tools, callbacks, extraMeta);
    }

    // 10e. Direct Weather query (strictly guarding isolated weather words like "雨后散步很舒服" / "雨" / "下雪")
    if (!allowNetwork || WEATHER_NON_QUERY_GUARD.test(text.normalize('NFKC').trim())) {
      return undefined;
    }
    const lookupText = automaticLookupText(text);
    if (lookupText === undefined) {
      return undefined;
    }
    const weatherReq = weatherIntent(lookupText,now,state.currentTopic === 'weather' ? state.weatherSlot : undefined);
    if (!weatherReq) return undefined;

    if (!tools.weather) {
      return {
        handled: true,
        text: '私人后台已关闭天气查询。',
        route: 'weather',
        tool: 'weather',
        sources: [],
        excluded: true,
        metadata: { ...extraMeta, topic: 'weather', toolExecuted: false },
      };
    }
    if (weatherReq.calendarError) return this.calendarUnavailable(extraMeta,weatherReq.calendarError);
    if (weatherReq.unsupported) {
      return {
        handled: true,
        text: '可以查今天、明天或后天的天气预报，空气质量只支持今天的实况。你想查哪一种？',
        route: 'weather_clarify',
        tool: 'weather',
        sources: [],
        excluded: true,
        metadata: { ...extraMeta, topic: 'weather', toolExecuted: false },
      };
    }
    if (weatherReq.ambiguous) {
      return {
        handled: true,
        text: '有好几个地方同名，可以加上省或市吗？',
        route: 'weather_clarify',
        tool: 'weather',
        sources: [],
        excluded: true,
        metadata: { ...extraMeta, topic: 'weather', toolExecuted: false },
      };
    }
    if (weatherReq.request) {
      return this.executeWeather(state, weatherReq.request, text, signal, now, tools, callbacks, extraMeta,weatherReq.calendarDate);
    }
    if (weatherReq.target) {
      if (state.weatherSlot?.place && !weatherReq.calendarDate) {
        return this.executeWeather(
          state,
          { place: state.weatherSlot.place, day_offset: weatherReq.target.day_offset, metric: weatherReq.target.metric },
          text,
          signal,
          now,
          tools,
          callbacks,
          extraMeta,
        );
      }
      state.currentTopic = 'weather';
      state.weatherSlot = {
        dayOffset: weatherReq.target.day_offset as 0 | 1 | 2,
        calendarDate: weatherReq.calendarDate,
        metric: weatherReq.target.metric,
        updatedAt: now,
      };
      return {
        handled: true,
        text: '你想查哪个城市的天气？',
        route: 'weather_clarify',
        tool: 'weather',
        sources: [],
        excluded: true,
        metadata: { ...extraMeta, topic: 'weather', toolExecuted: false },
      };
    }

    return undefined;
  }

  private calendarUnavailable(meta: Partial<DialogueTurnMetadata>, text = '这个日期没有可核实的预报。'): DialogueTurnResult {
    return {handled:true,text,route:'weather_clarify',tool:'weather',sources:[],excluded:true,
      metadata:{...meta,topic:'weather',toolExecuted:false}};
  }

  private async executeWeather(
    state: RoomDialogueState,
    request: PlaceWeatherRequest,
    userText: string,
    signal: AbortSignal,
    now: number,
    tools: DialogueToolFlags,
    callbacks: DialogueCallbacks,
    extraMeta: Partial<DialogueTurnMetadata>,
    calendarDate?: WeatherCalendarDate,
  ): Promise<DialogueTurnResult> {
    if (!tools.weather) {
      return {
        handled: true,
        text: '私人后台已关闭天气查询。',
        route: 'weather',
        tool: 'weather',
        sources: [],
        excluded: true,
        metadata: { ...extraMeta, topic: 'weather', toolExecuted: false },
      };
    }
    const iana = resolveCityTimezone(request.place) ?? 'Asia/Shanghai';
    const resolvedDate = resolveDateInTimeZone(iana, request.day_offset, now);

    state.currentTopic = 'weather';
    state.weatherSlot = {
      place: request.place,
      calendarDate,
      dayOffset: request.day_offset as 0 | 1 | 2,
      metric: request.metric,
      updatedAt: now,
    };

    if (!callbacks.runWeather) {
      // Allow server.ts to execute its own querySearch with exact resolved parameters.
      const dayWord = ['今天', '明天', '后天'][request.day_offset];
      const metricWord = { current: '实时天气', aqi: '空气质量', forecast: '天气' }[request.metric];
      return {
        handled: false,
        rewrittenText: `${request.place}${dayWord}${metricWord}`,
        weatherRequest: request,
        route: 'weather_followup',
        metadata: {
          ...extraMeta,
          topic: 'weather',
          weatherRequest: request,
          resolvedDate: { iana, isoDate: resolvedDate.isoDate, zhDate: resolvedDate.zhDate, day: resolvedDate.day },
        },
      };
    }

    const result = await callbacks.runWeather(request, signal, now);
    signal.throwIfAborted();
    state.lastTurn = {
      turnId: randomUUID(),
      userText,
      replyText: result.text,
      topic: 'weather',
      tool: 'weather',
      sources: result.sources,
      verified: result.sources.length > 0,
      weatherRequest: request,
      at: now,
    };
    return {
      handled: true,
      text: result.text,
      route: 'weather',
      tool: 'weather',
      sources: result.sources,
      excluded: true,
      metadata: {
        ...extraMeta,
        topic: 'weather',
        toolExecuted: true,
        weatherRequest: request,
        resolvedDate: { iana, isoDate: resolvedDate.isoDate, zhDate: resolvedDate.zhDate, day: resolvedDate.day },
      },
    };
  }

  private executeClock(
    state: RoomDialogueState,
    clockReq: ClockRequest,
    place: string | undefined,
    userText: string,
    rememberDate: boolean,
    store: boolean,
    now: number,
    tools: DialogueToolFlags,
    callbacks: DialogueCallbacks,
    extraMeta: Partial<DialogueTurnMetadata>,
  ): DialogueTurnResult {
    if (!tools.clock) {
      return {
        handled: true,
        text: '私人后台已关闭时间查询。',
        route: 'clock',
        tool: 'clock',
        excluded: true,
        metadata: { ...extraMeta, topic: 'clock', toolExecuted: false },
      };
    }
    const baseText = (callbacks.runClock ?? answerClock)(clockReq, now);
    const note = rememberDate && clockReq.kind === 'clock' && clockReq.requested === 'date'
      ? (store ? '你想把这一天记作什么日子？' : '临时对话不保存日期。')
      : '';
    const replyText = baseText + note;

    let resolvedDate: DialogueTurnMetadata['resolvedDate'];
    if (clockReq.kind === 'clock') {
      const z = resolveDateInTimeZone(clockReq.iana, 0, now);
      resolvedDate = { iana: z.iana, isoDate: z.isoDate, zhDate: z.zhDate, day: z.day };
      state.currentTopic = 'clock';
      state.clockSlot = {
        place,
        iana: clockReq.iana,
        placeLabel: clockReq.place_label,
        requested: clockReq.requested,
        updatedAt: now,
      };
    }
    state.lastTurn = {
      turnId: randomUUID(),
      userText,
      replyText,
      topic: 'clock',
      tool: 'clock',
      verified: true,
      clockRequest: clockReq,
      at: now,
    };
    return {
      handled: true,
      text: replyText,
      route: 'clock',
      tool: 'clock',
      excluded: true,
      metadata: {
        ...extraMeta,
        topic: 'clock',
        toolExecuted: true,
        resolvedDate,
      },
    };
  }
}

export {
  HanziDictionary,
  createPublicHanziProvider,
  parseHanziQuery,
  parseIdsSequence,
  parseMoedictJson,
  parseMoedictWordJson,
  parseZdicHtml,
  type HanziAnswer,
  type HanziEntry,
  type HanziField,
  type HanziProvider,
  type HanziQuery,
} from './hanzi-dict.js';
export {
  evaluateArithmetic,
  lookupUnit,
  parseNumberToken,
  resolveCalculation,
  type CalcResult,
  type CalcState,
  type CalcToolArgs,
} from './units-math.js';
export {
  PrivateTranslator,
  SUPPORTED_LANGUAGES,
  extractPreservedTokens,
  parseTranslationIntent,
  verifyPreservedTokens,
  type TranslationOutcome,
  type TranslationProvider,
  type TranslationState,
} from './private-translation.js';
export {
  PracticeController,
  classifyPracticeTurn,
  defaultPracticeResponder,
  parsePracticeExit,
  parsePracticeStart,
  type PracticeOutcome,
  type PracticeResponder,
  type PracticeSession,
} from './practice-mode.js';
