// Personal voice stream guard: preserves 100% interception of ungrounded search/denial
// claims while releasing safe conversational clauses (including first-person "我/小可"
// clauses) immediately at full-width or space-followed ASCII clause separators.
import { isAsciiAbbreviationBeforeDot } from './brief-speech.js';

const IGNORABLE = /[\s，,：:—]/;
const CLAUSE_BREAK = /[，：]/;
const END = /[。！？!?；;…~～\n]/;
const ACTORS = ['我', '小可'];
const MODIFIERS = ['现在','这就','马上','已经','刚刚','刚','正在','会','来','可以','能','帮你','替你','先','没有','没','还没','还没有','为你','帮您','去','在网上','上网','联网','试着'];
const DENIALS = ['还查不到','还没法查','不能查','无法查','没有搜索能力'];
const WAIT = ['稍等','请稍等','等我'];
const CLAIM = /(?:我|小可)(?:现在|这就|马上|已经|刚刚|刚|正在|会|来|可以|能|帮你|替你|先|没有|没|还没|还没有|为你|帮您|去|在网上|上网|联网|试着){0,6}(?:查|搜)|(?:正在|已经|还在|马上|这就)(?:为你|帮你)?(?:查|搜)|(?:搜索|查询)(?:已经|已|正在|还没|没有)?(?:完成|开始|接单|取消|结束|失败)|(?:我|小可)(?:来|会)?帮你看看|(?:我|小可)[^。！？!?]{0,18}(?:还查不到|还没法查|不能查|无法查|没有搜索能力)|等我长大/;
const POST_ACTOR_DENIAL = /(?:还查不到|还没法查|不能查|无法查|没有搜索能力)/;
const INITIAL_CLAIM = /^(?:好[的呀]?|嗯|刚才)?(?:查到|搜到|查完|搜完)/;
const STANDALONE_WAIT = /^(?:稍等|请稍等|等我)[一下会儿哦呀啦]*[。！!？?；;…~～]?$/;

function repeatedPrefix(s: string, prefixes: string[], tokens: string[], max: number, endings: string[]): boolean {
  for (const prefix of prefixes) {
    if (prefix.startsWith(s)) return true;
    if (!s.startsWith(prefix)) continue;
    const queue: [number, number][] = [[prefix.length, 0]];
    const seen = new Set<string>();
    while (queue.length) {
      const [at, count] = queue.pop()!;
      const key = `${at}:${count}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rest = s.slice(at);
      if (endings.some(end => end.startsWith(rest))) return true;
      if (count === max) continue;
      for (const token of tokens) {
        if (token.startsWith(rest)) return true;
        if (rest.startsWith(token)) queue.push([at + token.length, count + 1]);
      }
    }
  }
  return false;
}

function coreClaimPrefix(s: string, initial: boolean, actorSeen: boolean): boolean {
  if (repeatedPrefix(s, ACTORS, MODIFIERS, 6, ['查', '搜'])
    || repeatedPrefix(s, ['正在','已经','还在','马上','这就'], ['为你','帮你'], 1, ['查','搜'])
    || repeatedPrefix(s, ['搜索','查询'], ['已经','已','正在','还没','没有'], 1, ['完成','开始','接单','取消','结束','失败'])
    || repeatedPrefix(s, ACTORS, ['来','会'], 1, ['帮你看看'])
    || '等我长大'.startsWith(s)) return true;
  if (actorSeen && DENIALS.some(end => end.startsWith(s))) return true;
  if (!initial) return false;
  if (repeatedPrefix(s, ['', '好', '好的', '好呀', '嗯', '刚才'], [], 0, ['查到','搜到','查完','搜完'])) return true;
  return WAIT.some(prefix => prefix.startsWith(s)
    || (s.startsWith(prefix) && /^[一下会儿哦呀啦]*$/.test(s.slice(prefix.length))));
}

function possibleClaim(s: string, initial: boolean, actorSeen: boolean): boolean {
  if (coreClaimPrefix(s, initial, actorSeen)) return true;
  for (const actor of ACTORS) {
    if (actor.startsWith(s)) return true;
    if (!s.startsWith(actor)) continue;
    const rest = s.slice(actor.length);
    if (rest.length <= 18) return true;
    for (let skip = 0; skip <= 18; skip++) {
      if (DENIALS.some(end => end.startsWith(rest.slice(skip)))) return true;
    }
  }
  return false;
}

function normalized(raw: string): { text: string; offsets: number[] } {
  let text = ''; const offsets: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (!IGNORABLE.test(raw[i])) { text += raw[i]; offsets.push(i); }
  }
  return { text, offsets };
}

export function createSearchClaimFilter(enabled: boolean) {
  let pending = ''; let emitted = 0; let quoted = false; let dropping = false; let warned = false;
  let actorBudget = 0; // remaining post-comma normalized chars that could still complete an actor denial
  const reset = () => { pending = ''; emitted = 0; quoted = false; dropping = false; actorBudget = 0; };
  const fallback = () => {
    if (warned) return '';
    warned = true;
    return '要查询资料，请说“帮我查一下”，再加上具体问题。';
  };
  const forbidden = (text: string, finish: boolean) => CLAIM.test(text)
    || (actorBudget > 0 && POST_ACTOR_DENIAL.test(text))
    || (emitted === 0 && (INITIAL_CLAIM.test(text) || (finish && STANDALONE_WAIT.test(text))));

  return {
    feed(delta: string): string {
      if (!enabled) return delta;
      let out = '';
      for (const char of delta) {
        if (dropping) { if (END.test(char)) reset(); continue; }
        pending += char;
        const { text, offsets } = normalized(pending);
        if (emitted === 0 && /^[“‘"']/.test(text)) quoted = true;
        if (quoted) {
          out += pending; pending = ''; emitted += text.length;
          if (END.test(char)) reset();
          continue;
        }
        const prevChar = pending.length >= 2 ? pending[pending.length - 2] : '';
        const asciiDotFinish = /\s/u.test(char) && prevChar === '.'
          && !isAsciiAbbreviationBeforeDot(pending.slice(0, -2));
        const asciiClauseBreak = /\s/u.test(char) && (prevChar === ',' || prevChar === ':');
        const finish = END.test(char) || asciiDotFinish;
        if (forbidden(text, finish)) {
          out += fallback(); pending = ''; dropping = true;
          if (finish) reset();
        } else if (finish) {
          out += pending; reset();
        } else if (pending.length > 512) {
          out += fallback(); pending = ''; dropping = true;
        } else if (CLAUSE_BREAK.test(char) || pending.endsWith('——') || asciiClauseBreak) {
          // At a full-width clause break (，/：), check whether any suffix can form an active
          // search/denial claim without the blanket 18-char actor hold. If clean, flush the
          // completed clause immediately so TTS can synthesize it, while carrying the remaining
          // 18-char denial window across the comma.
          let keep = text.length;
          for (let i = 0; i < text.length; i++) {
            if (coreClaimPrefix(text.slice(i), emitted === 0 && i === 0, true)) { keep = i; break; }
          }
          if (keep === text.length) {
            for (const actor of ACTORS) {
              const idx = text.lastIndexOf(actor);
              if (idx >= 0) {
                const after = text.length - (idx + actor.length);
                if (after <= 18) actorBudget = Math.max(actorBudget, 18 - after + 5);
              }
            }
            if (actorBudget > 0 && !ACTORS.some(a => text.includes(a))) {
              actorBudget = Math.max(0, actorBudget - text.length);
            }
            out += pending; pending = ''; emitted += text.length;
          } else {
            const at = offsets[keep];
            out += pending.slice(0, at); pending = pending.slice(at); emitted += keep;
          }
        } else {
          let keep = text.length;
          for (let i = 0; i < text.length; i++) {
            if (possibleClaim(text.slice(i), emitted === 0 && i === 0, actorBudget > 0)) { keep = i; break; }
          }
          const at = keep === text.length ? pending.length : offsets[keep];
          out += pending.slice(0, at); pending = pending.slice(at); emitted += keep;
        }
      }
      return out;
    },
    flush(): string {
      if (!enabled || dropping) { reset(); return ''; }
      const out = !quoted && forbidden(normalized(pending).text, true) ? fallback() : pending;
      reset(); return out;
    },
  };
}
