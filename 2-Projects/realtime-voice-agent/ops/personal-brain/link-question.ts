export type LinkRequest =
  | { kind: 'url'; url: string; question: string }
  | { kind: 'source'; index: number; question: string }
  | { kind: 'ambiguous' };

const defaultQuestion = '请总结这篇网页的主要内容。';
const sourceWord = /链接|网址|网页|出处|来源|原文|信源|搜索结果|引用/u;
const readAction = /打开|阅读|朗读|读|念|看看|看一下|看一看|总结|概括|解读|梳理|提炼|讲讲|分析/u;
const aboutContent = /(?:说|写|讲)(?:了|的)?(?:什么|啥)|说的是|讲的是|主要内容|要点|观点|结论|提到|作者|正文|里面|文中|文内|为什么|何时|什么时候|哪天|多少|哪些|是否|有没有|谁写的|是什么/u;
const ordinal = /第\s*([0-9０-９]+|[零〇一二两三四五六七八九十]+)\s*(?:个|条|篇|项|份|则|(?=个?链接|来源|出处|网址|网页))/gu;
const chineseDigits = '零一二三四五六七八九';

// Keep query strings, fragments, Unicode paths, and embedded parentheses intact.
// The fetcher owns scheme, host, DNS, redirect and size policy.
const urlToken = /(?<![a-z0-9_.@/-])(?:[a-z][a-z0-9+.\-]*:\/\/|www\.|(?:[a-z0-9-]+\.)+(?:com|org|net|edu|gov|cn|io|dev|ai|app|co|uk|jp)(?![a-z0-9_.@-]))(?:(?![,;](?:[a-z][a-z0-9+.\-]*:\/\/|www\.))[^\s<>"`，。！？、；：（）【】《》“”‘’])*/giu;

function position(raw: string): number {
  const value = raw.normalize('NFKC').replace(/两/gu, '二').replace(/〇/gu, '零');
  if (/^\d+$/u.test(value)) return Number(value) - 1;
  if (value.length === 1 && value !== '十') return chineseDigits.indexOf(value) - 1;
  const parts = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(value);
  return parts ? (parts[1] ? chineseDigits.indexOf(parts[1]) : 1) * 10
    + (parts[2] ? chineseDigits.indexOf(parts[2]) : 0) - 1 : -1;
}

function withoutClosingPunctuation(token: string): string {
  let end = token.replace(/[.,!;]+$/u, '');
  for (const [open, close] of [['(', ')'], ['[', ']']]) {
    const excess = end.split(close).length - end.split(open).length;
    if (excess > 0) {
      let count = 0;
      while (count < excess && end.endsWith(close)) {
        end = end.slice(0, -1);
        count++;
      }
    }
  }
  return end;
}

export function parseLinkRequest(text: string): LinkRequest | undefined {
  if (/(?:不要|别|不用)(?:再)?(?:打开|读|看|访问)/u.test(text)) return;
  const urls: string[] = [];
  const question = text.replace(urlToken, (token:string, offset:number) => {
    if (/(?:^|\s)-?site:$/iu.test(text.slice(0,offset))) return token;
    const url = withoutClosingPunctuation(token);
    const explicit = /^(?:[a-z][a-z0-9+.\-]*:\/\/|www\.)/iu.test(url);
    if (!explicit && !sourceWord.test(text) && text.trim() !== token) return token;
    urls.push(/^[a-z][a-z0-9+.\-]*:\/\//iu.test(url) ? url : 'https://' + url);
    return '\uFFFC' + token.slice(url.length);
  }).replace(/\[([^\]\n]*)\]\(\uFFFC\)/gu, '$1')
    .replace(/[(（<【《“‘]\s*\uFFFC\s*[)）>】》”’]|\uFFFC/gu, ' ')
    .replace(/^[\s，,。.!！？?；;：:、]+|[\s，,；;：:、]+$/gu, '').trim();

  if (urls.length === 1) return { kind: 'url', url: urls[0], question: question || defaultQuestion };
  const ordinals = Array.from(question.matchAll(ordinal));
  const indices: number[] = [];
  let hasSourceReference = false;
  for (const [i, match] of ordinals.entries()) {
    const before = question.slice(0, match.index).trimEnd();
    const after = question.slice(match.index + match[0].length).trimStart();
    if (/(?:列为|作为|当作|排在|放在|标为)$/u.test(before)) continue;
    const bareChoice = /^(?:$|[\s，。！？,:：?!]|讲|写|说|提到|主要|里|都)/u.test(after);
    const source = /^(?:新闻|报道|文章|结果)?的?(?:链接|网址|网页|出处|来源|原文|信源|搜索结果|引用)/u.test(after)
      || (bareChoice && /(?:链接|网址|网页|出处|来源|原文|信源|搜索结果|引用)(?:列表)?(?:里|中)?(?:面)?的?$/u.test(before))
      || (/^(?:新闻|报道|文章)/u.test(after) && /(?:刚才|刚刚|上轮|上一轮)(?:的|说的|提到的)?$/u.test(before));
    hasSourceReference ||= source;
    const shortChoice = urls.length > 0 && bareChoice;
    const next = ordinals[i + 1];
    const joined = next && /^(?:和|或|及|以及|还有|跟|与|、)$/u.test(question.slice(match.index + match[0].length, next.index).trim());
    if (source || shortChoice || joined) indices.push(position(match[1]));
  }
  if (urls.length) {
    if (urls.length === 2) {
      if (/前者/u.test(question)) indices.push(0);
      if (/后者/u.test(question)) indices.push(1);
    }
    const unique = new Set(indices);
    const index = indices[0];
    if (unique.size !== 1 || !Number.isSafeInteger(index) || index < 0 || index >= urls.length) return { kind: 'ambiguous' };
    return { kind: 'url', url: urls[index], question };
  }

  if (!hasSourceReference) return;
  const metadata = /(?:出处|来源|链接|网址|原文)(?:是(?:哪[个条里家]|什么)|在哪[里儿]?|呢)[？?。！!\s]*$/u;
  if (!readAction.test(question) && (metadata.test(question) || !aboutContent.test(question))) return;
  if (new Set(indices).size !== 1 || !Number.isSafeInteger(indices[0]) || indices[0] < 0) return { kind: 'ambiguous' };
  return { kind: 'source', index: indices[0], question };
}
