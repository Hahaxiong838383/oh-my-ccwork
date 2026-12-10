import dns from 'node:dns/promises';
import {BlockList, isIP} from 'node:net';

export type OfficialSearchResult = {
  title: string;
  url: string;
  summary: string;
  content: string;
  score: number | null;
  date: string | null;
};
export type OfficialPage = {title: string; content: string};

const ENDPOINT = 'https://api.deepseek.com/v1/tools/';
const MAX_BYTES = 4 * 1024 * 1024;
const COUNT = 5;
const PRIVATE_SUFFIX = /(?:^|\.)(?:localhost|localdomain|local|lan|home|corp|internal|intranet|private|invalid|test|example|onion|alt|arpa)$/i;
const SENSITIVE_PARAM = /(?:token|password|passwd|passphrase|credential|secret|signature|session|authorization|apikey|accesskey|privatekey|signkey)|^(?:auth|key|sig|sign|code|ticket|jwt|sid|pwd|oauth|bearer|cookie|state|samlresponse|policy|keypairid|securitytoken)$/i;

/** Syntax checks for user-supplied and provider-supplied links. Fetch also checks resolution. */
export function publicWebUrl(value: string): string | undefined {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\/[^/]/i.test(value) || /[\s\\\x00-\x1f\x7f]/u.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.port || url.username || url.password || /^https?:\/\/[^/?#]*@/i.test(value)) return;
  const host = url.hostname.replace(/\.$/, '');
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 || isIP(host) || PRIVATE_SUFFIX.test(host)) return;
  if (labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return;
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/i.test(labels[labels.length - 1])) return;
  for (const [key, param] of url.searchParams) {
    const normalizedKey = key.normalize('NFKC').replace(/[\W_]+/g, '');
    if (SENSITIVE_PARAM.test(normalizedKey) || /(?:^|[?&])(?:access_token|token|api[_-]?key|password|signature|sig)=/i.test(param)) return;
  }
  url.hostname = host;
  url.hash = '';
  return url.href.length <= 8192 ? url.href : undefined;
}

// The caller still checks privacy and length on the entire normalized question.
export function publicSiteQuery(query: string): string {
  let quoted = false;
  let result = query;
  for (const match of query.matchAll(/\S+/gu)) {
    const token = match[0];
    const selector = !quoted && /^-?site:(.*)$/iu.exec(token);
    if (selector) {
      let host = selector[1];
      if (match.index + token.length === query.length && /[.。?!？！]$/u.test(host)) {
        host = host.slice(0, -1);
        if (/[.。?!？！]$/u.test(host)) throw new Error('private_query');
        result = query.slice(0, -1);
      }
      if (!/^[\p{L}\p{M}\p{N}.。-]+$/u.test(host) || !publicWebUrl('https://' + host)) throw new Error('private_query');
    } else if (/www\./iu.test(token)) {
      throw new Error('private_query');
    }
    for (const character of token) if (character === '"') quoted = !quoted;
  }
  return result;
}

// DNS answers with any private/special address are unsuitable for forwarding to the external reader.
const nonPublicV4 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) nonPublicV4.addSubnet(net, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const nonPublicV6 = new BlockList();
for (const [net, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  nonPublicV6.addSubnet(net, prefix, 'ipv6');
}
function publicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !nonPublicV4.check(ip);
  return isIP(ip) === 6 && globalV6.check(ip, 'ipv6') && !nonPublicV6.check(ip, 'ipv6');
}

class OfficialError extends Error {}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function clipped(value: unknown, length: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, length).replace(/[\uD800-\uDBFF]$/, '');
}

async function readBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new OfficialError(response.status === 200 ? 'deepseek_web_body' : `deepseek_web_http_${response.status}`);
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, {once: true});
  const decoder = new TextDecoder('utf-8', {fatal: true});
  const parts: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw new OfficialError('deepseek_web_body');
      parts.push(decoder.decode(value, {stream: true}));
    }
    signal.throwIfAborted();
    parts.push(decoder.decode());
    return JSON.parse(parts.join(''));
  } catch (error) {
    cancel();
    if (error instanceof OfficialError) throw error;
    throw new OfficialError('deepseek_web_body');
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

async function request(tool: 'fetch' | 'search', payload: {url: string} | {query: string; count: number; need_content: boolean; ori_question?: string}, key: string, caller?: AbortSignal): Promise<unknown> {
  if (!key || !/^[\x21-\x7e]+$/.test(key)) throw new OfficialError('deepseek_web_key');
  const deadline = AbortSignal.timeout(15000);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  const aborted = () => new DOMException('DeepSeek web request interrupted', signal.reason?.name === 'TimeoutError' ? 'TimeoutError' : 'AbortError');
  if (signal.aborted) throw aborted();
  // A system DNS lookup cannot be cancelled. End the caller's wait and check again before sending.
  let onAbort!: () => void;
  const interruption = new Promise<never>((_, reject) => { onAbort = () => reject(aborted()); });
  signal.addEventListener('abort', onAbort, {once: true});
  async function send() {
    if ('url' in payload) {
      const addresses = await dns.lookup(new URL(payload.url).hostname, {all: true});
      if (!addresses.length || addresses.some(({address}) => !publicAddress(address))) throw new OfficialError('deepseek_web_url');
    }
    signal.throwIfAborted();
    const response = await fetch(ENDPOINT + tool, {
      method: 'POST', redirect: 'error', credentials: 'omit', signal,
      headers: {'Content-Type': 'application/json', Authorization: `Bearer ${key}`},
      body: JSON.stringify(payload),
    });
    if (signal.aborted || response.redirected) {
      void response.body?.cancel().catch(() => {});
      throw new OfficialError('deepseek_web_response');
    }
    return readBody(response, signal);
  }
  try {
    return await Promise.race([send(), interruption]);
  } catch (error) {
    if (signal.aborted) throw aborted();
    if (error instanceof OfficialError) throw error;
    throw new OfficialError('deepseek_web_unavailable');
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function searchOfficial(query: string, key: string, signal?: AbortSignal): Promise<OfficialSearchResult[]> {
  if (typeof query !== 'string' || !query.trim() || query.length > 256 || Array.from(query).length > 128) throw new OfficialError('deepseek_web_query');
  // A named documentation source is a retrieval constraint. A syndicated article can
  // have the same authority score as the publisher, so check the returned host too.
  const sourceClause = /(优先|只|仅)(?:查阅|查询|查|看|参考|使用|用|依据)(?:一下)?\s*(?:Deep\s*Seek|深[度入]求索)\s*(?:的\s*)?官方\s*(?:API\s*)?(?:文档|指南|手册)/iu;
  const site = 'api-docs.deepseek.com';
  const regular = {query, count: COUNT, need_content: true};
  const requested = (clause: RegExp) => {
    const match = clause.exec(query);
    if (match && !/(?:不|不是|并非|不要|不必|不用|不想|不需要|无需|别)\s*$/u.test(query.slice(0,match.index))) return match;
  };
  const preference = requested(sourceClause);
  // A spoken request may have no punctuation. The private recognizer can also transcribe
  // the vendor name in Chinese. Keep that original question for the upstream service.
  const asksForOriginal = /(?:Deep\s*Seek|深[度入]求索)\s*的?官方的?\s*(?:网页|搜索|抓取|接口|文档|API|Search|Fetch)/iu.test(query)
    && requested(/(?:请)?(?:给我|附上|提供|标出)(?:一下)?(?:官方)?(?:原文|原始)(?:出处|链接|来源)/u);
  if (/(?:^|\s)-?site:/iu.test(query) || (!preference && !asksForOriginal))
    return parseResults(await request('search', regular, key, signal));

  const topic = query.replace(sourceClause, ' ').replace(/深[度入]求索/gu,'DeepSeek').replace(/^[\s，,。！？!?；;]+|[\s，,。！？!?；;]+$/gu, '');
  const siteQuery = topic + ' site:' + site;
  // Keep the whole question when adding the domain would exceed the documented limit.
  const first = topic && Array.from(siteQuery).length <= 128 ? {...regular, query: siteQuery, ori_question: query} : regular;
  const rows = parseResults(await request('search', first, key, signal));
  const fromPublisher = (row: OfficialSearchResult) => new URL(row.url).hostname === site && !!(row.content || row.summary);
  const official = rows.filter(fromPublisher);
  if (official.length || (preference && preference[1] !== '优先')) return official;
  const fallback = first === regular ? rows : parseResults(await request('search', regular, key, signal));
  const primary = fallback.filter(fromPublisher);
  return primary.length ? primary : fallback;
}

function parseResults(data: unknown): OfficialSearchResult[] {
  if (!record(data) || !Array.isArray(data.results)) throw new OfficialError('deepseek_web_results');
  const out: OfficialSearchResult[] = [];
  const seen = new Set<string>();
  for (const row of data.results) {
    if (!record(row) || typeof row.url !== 'string') continue;
    const url = publicWebUrl(row.url);
    if (!url || seen.has(url)) continue;
    const title = clipped(row.title, 300);
    const summary = clipped(row.summary, 1600) || clipped(row.snippet, 1600);
    const content = clipped(row.content, 6000);
    if (!title && !summary && !content) continue;
    const score = row.rerank_score;
    const date = row.date;
    out.push({title, url, summary, content,
      score: typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 3 ? score : null,
      date: typeof date === 'string' && date.length <= 64 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(date) && Number.isFinite(Date.parse(date)) ? date : null,
    });
    seen.add(url);
    if (out.length === COUNT) break;
  }
  return out;
}

export async function fetchOfficial(url: string, key: string, signal?: AbortSignal): Promise<OfficialPage> {
  const target = publicWebUrl(url);
  if (!target) throw new OfficialError('deepseek_web_url');
  const data = await request('fetch', {url: target}, key, signal);
  if (!record(data) || typeof data.content !== 'string' || !data.content.trim()) throw new OfficialError('deepseek_web_content');
  return {title: clipped(data.title, 300), content: clipped(data.content, 20000)};
}
