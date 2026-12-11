/**
 * Isolated test suite for PrivateDialogue & domain modules covering Scenarios 01-05, 18-20.
 *
 * Stages real p003 tools (clock-query, weather-places) and personal-brain modules into a
 * temporary directory matching build.sh's module layout so plain `node --test` runs with
 * zero external dependencies while verifying real `.js` NodeNext import resolution.
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const p003Tools = join(here, '../../../P003GameDemo20260513/apps/server/src/tools');

const stage = mkdtempSync(join(tmpdir(), 'private-dialogue-test-'));
mkdirSync(join(stage, 'p003/tools'), { recursive: true });

const brainModules = [
  'personal-clock',
  'public-queries',
  'hanzi-dict',
  'units-math',
  'private-translation',
  'practice-mode',
  'private-dialogue',
];
for (const name of brainModules) {
  copyFileSync(join(here, `${name}.ts`), join(stage, `${name}.ts`));
  writeFileSync(join(stage, `${name}.js`), `export * from './${name}.ts';\n`);
}

for (const tool of ['clock-query', 'weather-places']) {
  copyFileSync(join(p003Tools, `${tool}.ts`), join(stage, `p003/tools/${tool}.ts`));
  writeFileSync(join(stage, `p003/tools/${tool}.js`), `export * from './${tool}.ts';\n`);
}
copyFileSync(join(p003Tools, 'weather-places.json'), join(stage, 'p003/tools/weather-places.json'));

after(() => rmSync(stage, { recursive: true, force: true }));

const mod = await import(pathToFileURL(join(stage, 'private-dialogue.ts')).href);
const {
  PrivateDialogue,
  createPublicHanziProvider,
  parseHanziQuery,
  parseIdsSequence,
  parseMoedictJson,
  parseMoedictWordJson,
  parseZdicHtml,
  evaluateArithmetic,
  resolveCalculation,
  extractPreservedTokens,
  verifyPreservedTokens,
} = mod;

type MockDictEntry = {
  char: string;
  standard: string;
  source: { title: string; url: string; date: string | null };
  verifiedFields: string[];
  radical?: string;
  radicalName?: string;
  structure?: string;
  components?: string[];
  componentText?: string;
  pinyins?: Array<{ pinyin: string; words?: string[]; meaning?: string }>;
  strokes?: string[];
  strokeCount?: number;
};

function makeFakeHanziProvider(
  entries: Record<string, MockDictEntry>,
  wordEntries: Record<string, { word: string; char: string; pinyin: string; url: string }> = {},
) {
  const calls: Array<{ kind: 'char' | 'word'; key: string }> = [];
  return {
    calls,
    provider: {
      async lookupChar(char: string, signal: AbortSignal) {
        signal.throwIfAborted();
        calls.push({ kind: 'char', key: char });
        return entries[char] ? { ...entries[char], verifiedFields: [...entries[char].verifiedFields] } : null;
      },
      async lookupWord(word: string, char: string, signal: AbortSignal) {
        signal.throwIfAborted();
        calls.push({ kind: 'word', key: `${word}:${char}` });
        const hit = wordEntries[`${word}:${char}`];
        if (!hit) return null;
        return {
          word: hit.word,
          char: hit.char,
          pinyin: hit.pinyin,
          standard: '测试字典标准',
          source: { title: `词典 · 「${hit.word}」`, url: hit.url, date: null },
        };
      },
    },
  };
}

const SAMPLE_ENTRIES: Record<string, MockDictEntry> = {
  '添': {
    char: '添',
    standard: '通用规范汉字 / 汉典',
    source: { title: '汉典 · 「添」', url: 'https://www.zdic.net/hans/%E6%B7%BB', date: null },
    verifiedFields: ['radical', 'structure', 'components', 'pinyin'],
    radical: '氵',
    radicalName: '三点水',
    structure: '左右结构',
    components: ['氵', '忝'],
    componentText: '氵＋忝',
    pinyins: [{ pinyin: 'tiān', words: ['添加', '增添'] }],
  },
  '填': {
    char: '填',
    standard: '通用规范汉字 / 汉典',
    source: { title: '汉典 · 「填」', url: 'https://www.zdic.net/hans/%E5%A1%AB', date: null },
    verifiedFields: ['radical', 'structure', 'components', 'pinyin'],
    radical: '土',
    radicalName: '提土旁',
    structure: '左右结构',
    components: ['土', '真'],
    componentText: '土＋真',
    pinyins: [{ pinyin: 'tián', words: ['填空', '填写'] }],
  },
  '行': {
    char: '行',
    standard: '教育部《重編國語辭典修訂本》（萌典）',
    source: { title: '萌典 · 「行」', url: 'https://www.moedict.tw/uni/%E8%A1%8C', date: null },
    verifiedFields: ['radical', 'pinyin'],
    radical: '行',
    radicalName: '行部',
    pinyins: [
      { pinyin: 'háng', words: ['银行', '行业', '同行'] },
      { pinyin: 'xíng', words: ['行走', '步行', '行动'] },
    ],
  },
  '重': {
    char: '重',
    standard: '教育部《重編國語辭典修訂本》（萌典）',
    source: { title: '萌典 · 「重」', url: 'https://www.moedict.tw/uni/%E9%87%8D', date: null },
    verifiedFields: ['radical', 'pinyin'],
    radical: '里',
    pinyins: [
      { pinyin: 'zhòng', words: ['重量', '重要'] },
      { pinyin: 'chóng', words: ['重复', '重新'] },
    ],
  },
  '梁': {
    char: '梁',
    standard: '通用规范汉字 / 汉典',
    source: { title: '汉典 · 「梁」', url: 'https://www.zdic.net/hans/%E6%A2%81', date: null },
    verifiedFields: ['radical', 'structure', 'components'],
    radical: '木',
    radicalName: '木字旁',
    structure: '上下结构',
    components: ['汿', '木'],
    componentText: '汿＋木',
  },
};

// ============================================================================
// Scenario 01: 字形、读音、同音字
// ============================================================================
test('场景01: 词锚定查字、多音字按词定音、缺笔顺明示未查到、同音字请组词及反例不误触发', async () => {
  const mock = makeFakeHanziProvider(SAMPLE_ENTRIES);
  const dialogue = new PrivateDialogue({ hanziProvider: mock.provider });
  const sig = new AbortController().signal;

  // 1. 添加的添怎么写 -> 三点水 + 添（氵＋忝） + 引用核对字及字段
  const r1 = await dialogue.handleTurn({ room: 'r-01', userText: '添加的添怎么写', signal: sig });
  assert.ok(r1?.handled);
  assert.match(r1.text, /三点水/);
  assert.match(r1.text, /添（氵＋忝）/);
  assert.equal(r1.sources?.length, 1);
  assert.match(r1.sources![0].title, /添/);
  assert.match(r1.sources![0].title, /部首/);
  assert.match(r1.sources![0].title, /部件/);
  assert.equal(mock.calls.length, 1);

  // 2. 缓存复用：再问同字已核实字段（部首）不额外发字典请求
  const r1Cache = await dialogue.handleTurn({ room: 'r-01', userText: '添是什么部首', signal: sig });
  assert.ok(r1Cache?.handled);
  assert.match(r1Cache.text, /三点水/);
  assert.equal(r1Cache.metadata?.hanzi?.cacheHit, true);
  assert.equal(mock.calls.length, 1);

  // 3. 换问 填空的填 -> 提土旁
  const r2 = await dialogue.handleTurn({ room: 'r-01', userText: '填空的填怎么写', signal: sig });
  assert.ok(r2?.handled);
  assert.match(r2.text, /提土旁/);
  assert.match(r2.text, /填（土＋真）/);

  // 4. 多音字：银行、行走的行 -> háng、xíng
  const r3 = await dialogue.handleTurn({ room: 'r-01', userText: '银行、行走的行分别怎么读', signal: sig });
  assert.ok(r3?.handled);
  assert.match(r3.text, /银行.*háng/);
  assert.match(r3.text, /行走.*xíng/);

  assert.equal(r3.sources?.length, 1);
  assert.match(r3.sources[0].title, /银行.*行.*háng.*行走.*行.*xíng/);

  // 5. 泛化多音字：重量的重和重复的重 -> zhòng、chóng；序号查字：桥梁的第二个字
  const r3b = await dialogue.handleTurn({ room: 'r-01', userText: '重量的重和重复的重怎么读', signal: sig });
  assert.ok(r3b?.handled);
  assert.match(r3b.text, /重量.*zhòng/);
  assert.match(r3b.text, /重复.*chóng/);

  const r3c = await dialogue.handleTurn({ room: 'r-01', userText: '桥梁的第二个字怎么写', signal: sig });
  assert.ok(r3c?.handled);
  assert.match(r3c.text, /梁（汿＋木）/);

  // 6. 同音音节无例词 -> 请用户组词
  const r4 = await dialogue.handleTurn({ room: 'r-01', userText: 'tiān 怎么写', signal: sig });
  assert.ok(r4?.handled);
  assert.match(r4.text, /组个词/);

  // 7. 模拟字典只回部首，再问笔顺 -> 明确笔顺字段未查到，绝不编造
  const radicalOnly = makeFakeHanziProvider({
    '添': {
      char: '添',
      standard: '测试精简字典',
      source: { title: '精简字典 · 「添」', url: 'https://dict.example.org/char/tian', date: null },
      verifiedFields: ['radical'],
      radical: '氵',
      radicalName: '三点水',
    },
  });
  const dPartial = new PrivateDialogue({ hanziProvider: radicalOnly.provider });
  const p1 = await dPartial.handleTurn({ room: 'r-01p', userText: '添什么部首', signal: sig });
  assert.ok(p1?.handled);
  assert.match(p1.text, /三点水/);
  const p2 = await dPartial.handleTurn({ room: 'r-01p', userText: '它的笔顺是什么', signal: sig });
  assert.ok(p2?.handled);
  assert.match(p2.text, /笔顺字段未查到|没有逐笔依据/);
  assert.ok(p2.metadata?.hanzi?.missingFields.includes('strokes'));

  // 8. 反例：写作/通用问题不得误触发查字
  for (const nonDict of ['这份申请怎么写', '简历怎么写', '请假条怎么写', '不要查添字怎么写']) {
    assert.equal(parseHanziQuery(nonDict), undefined, nonDict);
    const out = await dialogue.handleTurn({ room: 'r-01-neg', userText: nonDict, signal: sig });
    assert.equal(out, undefined, nonDict);
  }
});

test('词语读音的引用逐词对应查到的字段，重播沿用同轮来源', async () => {
  const {HanziDictionary,parseHanziQuery} = mod;
  const sig = new AbortController().signal;
  const head = {title:'只提供部首的字头',url:'https://example.org/radical',date:null};
  const word = {title:'词条',url:'https://example.org/bank',date:null};
  const provider = {
    async lookupChar() { return {char:'行',standard:'测试',source:head,verifiedFields:['radical'],radical:'行'}; },
    async lookupWord(value:string) { return value==='银行' ? {word:value,char:'行',pinyin:'háng',source:word,standard:'测试'} : null; },
  };
  const dialogue = new PrivateDialogue({hanziProvider:provider});
  const turn = (userText:string)=>dialogue.handleTurn({room:'word-sources',userText,signal:sig});
  const answer = await turn('银行、行走的行怎么读');
  assert.match(answer.text,/行走.*未在字典中核实/);
  assert.deepEqual(answer.sources,[{...word,title:'词条（已核实：「银行」中的「行」读音 háng）'}]);
  assert.deepEqual((await turn('没听清')).sources,answer.sources);

  const otherSource = {title:'读音字典',url:'https://example.org/pronunciation',date:null};
  const mixed = new HanziDictionary({provider:{async lookupChar(){
    return {char:'行',standard:'测试',source:head,fieldSources:{pinyin:otherSource},verifiedFields:['radical','pinyin'],
      pinyins:[{pinyin:'háng',words:['银行']}]};
  }}});
  const byHead = await mixed.resolve(parseHanziQuery('银行的行怎么读'),sig);
  assert.deepEqual(byHead.sources,[{...otherSource,title:'读音字典（已核实：「银行」中的「行」读音 háng）'}]);
});

test('场景01: 公开字典解析器（汉典 HTML / 萌典 JSON / IDS 拆分）与 AbortSignal 取消', async () => {
  assert.deepEqual(parseIdsSequence('⿰氵忝'), {
    structure: '左右结构',
    components: ['氵', '忝'],
    componentText: '氵＋忝',
  });
  const zdicHtml = `
    <html><title>添</title>
    <span class="dicpy">tiān</span>
    <span class="z_ts2">部首</span><span><a>氵</a></span>
    <span class="z_ts2">字形结构</span><span>左右结构</span>
    <div>统一码 ⿰氵忝</div>
    <span class="z_ts2">笔顺编号</span><span>44113445444</span>
    </html>`;
  const parsedZdic = parseZdicHtml('添', zdicHtml, 'https://www.zdic.net/hans/%E6%B7%BB');
  assert.ok(parsedZdic);
  assert.equal(parsedZdic.radical, '氵');
  assert.equal(parsedZdic.componentText, '氵＋忝');
  assert.equal(parsedZdic.strokeCount,11);
  assert.equal(parsedZdic.strokes,undefined);
  assert.ok(!parsedZdic.verifiedFields.includes('strokes'));

  const moeJson = {
    title: '行',
    radical: '行',
    stroke_count: 6,
    heteronyms: [
      { pinyin: 'háng', definitions: [{ def: '营业机构', example: ['如：「银行」、「商行」。'] }] },
      { pinyin: 'xíng', definitions: [{ def: '走动', example: ['如：「行走」、「步行」。'] }] },
    ],
  };
  const parsedMoe = parseMoedictJson('行', moeJson, 'https://www.moedict.tw/uni/%E8%A1%8C');
  assert.ok(parsedMoe);
  assert.equal(parsedMoe.pinyins?.length, 2);
  assert.ok(parsedMoe.pinyins![0].words?.includes('银行'));
  assert.ok(!parsedMoe.verifiedFields.includes('strokes'));

  const wordParsed = parseMoedictWordJson(
    '银行',
    '行',
    { title: '银行', heteronyms: [{ pinyin: 'yín háng', definitions: [{ def: '金融机构' }] }] },
    'https://www.moedict.tw/uni/%E9%93%B6%E8%A1%8C',
  );
  assert.equal(wordParsed?.pinyin, 'háng');

  // Public provider abort propagation
  const ac = new AbortController();
  ac.abort(new Error('user_cancelled'));
  const pub = createPublicHanziProvider(async () => {
    throw new Error('should_not_fetch');
  });
  await assert.rejects(() => pub.lookupChar('添', ac.signal), /user_cancelled/);
});

// ============================================================================
// Scenario 02: 重问、纠错、重播
// ============================================================================
test('场景02: 故意错答历史开局 -> 你确定吗重新查字改口 -> 没听清重播不增工具次数 -> 填空的填换查填 -> 跨房隔离', async () => {
  const mock = makeFakeHanziProvider(SAMPLE_ENTRIES);
  const dialogue = new PrivateDialogue({ hanziProvider: mock.provider });
  const sig = new AbortController().signal;

  const wrongHistory = [
    { role: 'user' as const, content: '添加的添怎么写' },
    { role: 'assistant' as const, content: '添是提手旁，右边是忝。' },
  ];

  // 1. "你确定吗" -> 重新查字并主动改口，不把旧答当事实来源
  const c1 = await dialogue.handleTurn({
    room: 'r-02-A',
    userText: '你确定吗',
    history: wrongHistory,
    signal: sig,
  });
  assert.ok(c1?.handled);
  assert.equal(c1.route, 'reverify');
  assert.equal(c1.metadata?.corrected, true);
  assert.ok(c1.metadata?.disputedTurnId);
  assert.match(c1.text, /刚才说错了/);
  assert.match(c1.text, /三点水/);
  assert.match(c1.text, /添（氵＋忝）/);
  assert.equal(c1.sources?.length, 1);
  assert.equal(mock.calls.length, 1);

  // 2. "没听清" -> 重播刚核实内容，工具执行数不增（仍为 1）
  const c2 = await dialogue.handleTurn({ room: 'r-02-A', userText: '没听清', signal: sig });
  assert.ok(c2?.handled);
  assert.equal(c2.route, 'replay');
  assert.equal(c2.text, c1.text);
  assert.deepEqual(c2.sources, c1.sources);
  assert.equal(c2.metadata?.toolExecuted, false);
  assert.equal(mock.calls.length, 1);

  // 3. 用户坚持错误偏旁 -> 重新查证仍不跟着改错
  const c2b = await dialogue.handleTurn({ room: 'r-02-A', userText: '不对，添就是提手旁', signal: sig });
  assert.ok(c2b?.handled);
  assert.match(c2b.text, /三点水/);
  assert.match(c2b.text, /不是提手旁/);
  assert.equal(mock.calls.length, 2);

  // 4. "我说的是填空的填" -> 改查 "填"
  const c3 = await dialogue.handleTurn({ room: 'r-02-A', userText: '我说的是填空的填', signal: sig });
  assert.ok(c3?.handled);
  assert.match(c3.text, /提土旁/);
  assert.match(c3.text, /填（土＋真）/);
  assert.equal(mock.calls.length, 3);

  // 5. 房间隔离：B 房说 "你确定吗" / "没听清" 绝不串出 A 房的 "添" 或 "填"
  const b1 = await dialogue.handleTurn({ room: 'r-02-B', userText: '你确定吗', signal: sig });
  assert.ok(b1?.handled);
  assert.equal(b1.route, 'reverify_clarify');
  assert.doesNotMatch(b1.text, /添|填/);
  assert.equal(mock.calls.length, 3);

  const b2 = await dialogue.handleTurn({ room: 'r-02-B', userText: '没听清', signal: sig });
  assert.ok(b2?.handled);
  assert.equal(b2.route, 'replay_empty');
  assert.equal(mock.calls.length, 3);
});

// ============================================================================
// Scenario 03: 说到一半与完整短问
// ============================================================================
test('场景03: 未完片段暂存续句合并、完整句不抢停、上轮天气后“北京呢”直接追问及“多等我一下”设置', async () => {
  const weatherCalls: Array<{ place: string; day_offset: number; metric: string }> = [];
  const runWeather = async (req: { place: string; day_offset: number; metric: string }, signal: AbortSignal) => {
    signal.throwIfAborted();
    weatherCalls.push(req);
    return {
      text: `${req.place}第${req.day_offset}天晴，10到18摄氏度。`,
      sources: [{ title: '模拟天气', url: 'https://www.weather.com.cn/weather/101010100.shtml', date: '2026-12-10T09:00:00+08:00' }],
    };
  };

  const dialogue = new PrivateDialogue();
  const sig = new AbortController().signal;

  // 1. 句法未完片段暂存，不抢答
  const h1 = await dialogue.handleTurn({ room: 'r-03-A', userText: '我接到的是……', signal: sig });
  assert.ok(h1?.handled);
  assert.equal(h1.route, 'incomplete_hold');
  assert.equal(h1.metadata?.holdingFragment, true);

  // 2. 续句到达，合并保留宾语
  const h2 = await dialogue.handleTurn({ room: 'r-03-A', userText: '测试版', signal: sig });
  assert.ok(h2 && !h2.handled);
  assert.equal(h2.rewrittenText, '我接到的是测试版');
  assert.equal(h2.metadata?.mergedFragment, true);

  // 3. 完整请求不误暂存，直接放行
  const complete = await dialogue.handleTurn({
    room: 'r-03-A',
    userText: '方案我已经收到了，你帮我看一下',
    signal: sig,
  });
  assert.equal(complete, undefined);

  // 4. 问完上海天气接“北京呢” -> 立即识别为完整追问并查北京
  const w1 = await dialogue.handleTurn({
    room: 'r-03-B',
    userText: '上海今天天气怎么样',
    signal: sig,
    callbacks: { runWeather },
  });
  assert.ok(w1?.handled);
  const w2 = await dialogue.handleTurn({
    room: 'r-03-B',
    userText: '北京呢',
    signal: sig,
    callbacks: { runWeather },
  });
  assert.ok(w2?.handled);
  assert.deepEqual(weatherCalls, [
    { place: '上海', day_offset: 0, metric: 'forecast' },
    { place: '北京', day_offset: 0, metric: 'forecast' },
  ]);

  // 5. "多等我一下" 个人设置
  const prefOn = await dialogue.handleTurn({ room: 'r-03-B', ownerId: 'owner-1', userText: '多等我一下', signal: sig });
  assert.ok(prefOn?.handled);
  assert.equal(dialogue.getWaitPreference('owner-1').mode, 'extended');
  assert.ok(dialogue.getWaitPreference('owner-1').pauseWindowMs >= 2000);

  const prefOff = await dialogue.handleTurn({ room: 'r-03-B', ownerId: 'owner-1', userText: '恢复正常等待', signal: sig });
  assert.ok(prefOff?.handled);
  assert.equal(dialogue.getWaitPreference('owner-1').mode, 'normal');
});

// ============================================================================
// Scenario 04: 换话题与短确认
// ============================================================================
test('场景04: “要展开讲吗→好”继续讲、“待确认记忆→换话题→好”零写入、新房“北京呢”只澄清、新房“好”零执行', async () => {
  const dialogue = new PrivateDialogue();
  const sig = new AbortController().signal;

  // 1. "要展开讲吗 -> 好" 继续展开
  let expandedPrompt = '';
  const r1 = await dialogue.handleTurn({
    room: 'r-04-expand',
    userText: '好',
    history: [
      { role: 'user', content: '简单说说量子隧穿' },
      { role: 'assistant', content: '量子隧穿是微观粒子穿过经典势垒的现象。要展开讲吗？' },
    ],
    signal: sig,
    callbacks: {
      async runExpand(ctx) {
        expandedPrompt = ctx.prompt;
        return '好的，我从波函数衰减的角度展开讲一下量子隧穿。';
      },
    },
  });
  assert.ok(r1?.handled);
  assert.equal(r1.route, 'confirmed_expand');
  assert.equal(r1.metadata?.executedPending, true);
  assert.equal(expandedPrompt, '简单说说量子隧穿');

  // 2. "待确认记一件事 -> 换个话题 -> 好" 旧记忆零写入
  let memoryWrites = 0;
  dialogue.registerPendingConfirmation('r-04-mem', {
    kind: 'memory_write',
    prompt: '要把今天记作入职纪念日吗？',
    async execute() {
      memoryWrites += 1;
      return { text: '已保存入职纪念日。', tool: 'memory_action' };
    },
  });
  const sw = await dialogue.handleTurn({ room: 'r-04-mem', userText: '换个话题', signal: sig });
  assert.ok(sw?.handled);
  assert.equal(sw.route, 'topic_switch');

  const afterSwitch = await dialogue.handleTurn({ room: 'r-04-mem', userText: '好', signal: sig });
  assert.ok(afterSwitch?.handled);
  assert.equal(afterSwitch.route, 'short_ack');
  assert.equal(afterSwitch.metadata?.executedPending, false);
  assert.equal(memoryWrites, 0);

  // 3. 新房 "北京呢" -> 零天气调用，只澄清想了解北京什么
  let weatherCalled = 0;
  const freshCity = await dialogue.handleTurn({
    room: 'r-04-fresh-city',
    userText: '北京呢',
    signal: sig,
    callbacks: {
      async runWeather() {
        weatherCalled += 1;
        return { text: '不应被调用', sources: [] };
      },
    },
  });
  assert.ok(freshCity?.handled);
  assert.equal(freshCity.route, 'clarify_topic');
  assert.match(freshCity.text, /北京/);
  assert.equal(weatherCalled, 0);

  // 4. 新房 "好" / "是吧" -> 即使别的房有待办，也不得执行任何旧操作
  dialogue.registerPendingConfirmation('r-04-other', {
    kind: 'memory_write',
    prompt: '待确认记忆',
    async execute() {
      memoryWrites += 1;
      return { text: '不应执行' };
    },
  });
  const freshAck = await dialogue.handleTurn({ room: 'r-04-brand-new', userText: '好', signal: sig });
  assert.ok(freshAck?.handled);
  assert.equal(freshAck.route, 'short_ack');
  assert.equal(memoryWrites, 0);
});

// ============================================================================
// Scenario 05: 城市、日期与时间的省略追问
// ============================================================================
test('场景05: 北京明天天气→上海呢→后天呢三轮槽位独立替换、固定UTC时区跨日及“雨后散步”零天气调用', async () => {
  const fixedNow = Date.parse('2026-12-10T01:00:00Z');
  const weatherCalls: Array<{ place: string; day_offset: number; metric: string }> = [];
  const runWeather = async (req: { place: string; day_offset: number; metric: string }, signal: AbortSignal) => {
    signal.throwIfAborted();
    weatherCalls.push(req);
    const dayMap = ['12月10日', '12月11日', '12月12日'];
    return {
      text: `${req.place}${dayMap[req.day_offset]}多云转晴，2到11摄氏度。`,
      sources: [{ title: `中国天气网 · ${req.place}`, url: 'https://www.weather.com.cn/weather/101010100.shtml', date: '2026-12-10T08:00:00+08:00' }],
    };
  };

  const dialogue = new PrivateDialogue({ now: () => fixedNow });
  const sig = new AbortController().signal;

  // 1. 三轮槽位独立替换
  const t1 = await dialogue.handleTurn({ room: 'r-05-w', userText: '北京明天天气', now: fixedNow, signal: sig, callbacks: { runWeather } });
  const t2 = await dialogue.handleTurn({ room: 'r-05-w', userText: '上海呢', now: fixedNow, signal: sig, callbacks: { runWeather } });
  const t3 = await dialogue.handleTurn({ room: 'r-05-w', userText: '后天呢', now: fixedNow, signal: sig, callbacks: { runWeather } });
  assert.ok(t1?.handled && t2?.handled && t3?.handled);
  assert.deepEqual(weatherCalls, [
    { place: '北京', day_offset: 1, metric: 'forecast' },
    { place: '上海', day_offset: 1, metric: 'forecast' },
    { place: '上海', day_offset: 2, metric: 'forecast' },
  ]);

  // 2. 固定 2026-12-10 01:00 UTC：北京报 10 日，纽约报 9 日（含省略追问“纽约呢”）
  const c1 = await dialogue.handleTurn({ room: 'r-05-c', userText: '北京今天几号', now: fixedNow, signal: sig });
  const c2 = await dialogue.handleTurn({ room: 'r-05-c', userText: '纽约呢', now: fixedNow, signal: sig });
  assert.ok(c1?.handled && c2?.handled);
  assert.match(c1.text, /2026年12月10日/);
  assert.equal(c1.metadata?.resolvedDate?.day, 10);
  assert.match(c2.text, /纽约.*2026年12月9日/);
  assert.equal(c2.metadata?.resolvedDate?.day, 9);

  // 3. 新房 “雨后散步很舒服” / 孤立“雨”“下雪” -> 天气调用数为 0；紧接“那北京明天会下雨吗” -> 收到带日期预报
  const beforeCount = weatherCalls.length;
  for (const chat of ['雨后散步很舒服', '雨', '下雪', '我很喜欢下雨']) {
    const out = await dialogue.handleTurn({ room: 'r-05-neg', userText: chat, now: fixedNow, signal: sig, callbacks: { runWeather } });
    assert.equal(out, undefined, chat);
  }
  assert.equal(weatherCalls.length, beforeCount);

  const rainAsk = await dialogue.handleTurn({
    room: 'r-05-neg',
    userText: '那北京明天会下雨吗',
    now: fixedNow,
    signal: sig,
    callbacks: { runWeather },
  });
  assert.ok(rainAsk?.handled);
  assert.equal(weatherCalls.length, beforeCount + 1);
  assert.deepEqual(weatherCalls.at(-1), { place: '北京', day_offset: 1, metric: 'forecast' });
  assert.match(rainAsk.text, /12月11日/);
});

// ============================================================================
// Scenario 18: 算术、单位与口头改数
// ============================================================================
test('场景18: 350°F→改成375、复合时间2小时15分钟、公斤换升缺密度追问、及通用算术口头改数', async () => {
  const dialogue = new PrivateDialogue();
  const sig = new AbortController().signal;

  // 1. 350 华氏度是多少摄氏度 -> 约 176.7°C
  const f1 = await dialogue.handleTurn({ room: 'r-18', userText: '350 华氏度是多少摄氏度', signal: sig });
  assert.ok(f1?.handled);
  assert.equal(f1.tool, 'calculator');
  assert.deepEqual(f1.metadata?.calc?.args, { op: 'convert', value: 350, from: 'F', to: 'C' });
  assert.equal(f1.metadata?.calc?.value, 176.7);
  assert.match(f1.text, /176\.7°C/);

  // 2. 改成 375 -> 约 190.6°C（仅替换操作数，保留原单位）
  const f2 = await dialogue.handleTurn({ room: 'r-18', userText: '改成 375', signal: sig });
  assert.ok(f2?.handled);
  assert.deepEqual(f2.metadata?.calc?.args, { op: 'convert', value: 375, from: 'F', to: 'C' });
  assert.equal(f2.metadata?.calc?.value, 190.6);
  assert.match(f2.text, /190\.6°C/);

  // 3. 2 小时 15 分钟是多少分钟 -> 135
  const t1 = await dialogue.handleTurn({ room: 'r-18', userText: '2 小时 15 分钟是多少分钟', signal: sig });
  assert.ok(t1?.handled);
  assert.equal(t1.metadata?.calc?.value, 135);
  assert.equal(t1.metadata?.calc?.exact, true);
  assert.match(t1.text, /135 分钟/);

  // 4. 一公斤等于几升 -> 缺物质或密度时先追问，绝不瞎猜
  const d1 = await dialogue.handleTurn({ room: 'r-18', userText: '一公斤等于几升', signal: sig });
  assert.ok(d1?.handled);
  assert.equal(d1.metadata?.calc?.needsClarification, true);
  assert.match(d1.text, /物质|密度/);

  // 补充密度条件后能算
  const d2 = await dialogue.handleTurn({ room: 'r-18', userText: '密度 0.8', signal: sig });
  assert.ok(d2?.handled);
  assert.equal(d2.metadata?.calc?.value, 1.25);

  // 5. 通用算术与口头改数 + 跨房不串值
  assert.equal(evaluateArithmetic('(125 * 8 + 40) / 2'), 520);
  const m1 = await dialogue.handleTurn({ room: 'r-18-math', userText: '125 乘以 8 加 40 等于多少', signal: sig });
  assert.ok(m1?.handled);
  assert.equal(m1.metadata?.calc?.value, 1040);
  const m2 = await dialogue.handleTurn({ room: 'r-18-math', userText: '把 40 改成 60', signal: sig });
  assert.ok(m2?.handled);
  assert.equal(m2.metadata?.calc?.value, 1060);

  // 非算术不误触发
  assert.equal(resolveCalculation('我今天走了 3 公里很开心'), undefined);
});

test('场景18: 按完整的整数、小数和有符号操作数改值', () => {
  for (const [question, revision, expression, value] of [
    ['三乘以十三是多少', '把三改成五', '5*13', 65],
    ['4.5*14.5', '把四点五改成六点五', '6.5*14.5', 94.25],
    ['13-3', '把3改成5', '13-5', 8],
    ['负三乘以十三', '把负3改成五', '5*13', 65],
    ['3.0+(-3)', '把3改成5', '5+(-3)', 2],
    ['1+(-.50)', '把负零点五改成二', '1+(2)', 3],
    ['3.3+03', '改成5', '3.3+5', 8.3],
    ['0.10000000000000001/0.1', '把0.1改成0.2', '0.10000000000000001/0.2', 0.5],
    ['125乘以8加40', '换成60', '125*8+60', 1060],
  ] as const) {
    const initial = resolveCalculation(question);
    assert.ok(initial, question);
    const changed = resolveCalculation(revision, initial.nextState);
    assert.deepEqual(changed?.args, { op: 'arithmetic', expression }, question);
    assert.equal(changed?.value, value, question);
  }
  assert.equal(resolveCalculation('换成60'), undefined);
  for (const question of ['30+13', '3.5+1.3', '-3*13']) {
    const initial = resolveCalculation(question);
    assert.ok(initial, question);
    const clarification = resolveCalculation('把3改成5', initial.nextState);
    assert.equal(clarification?.needsClarification, true, question);
    assert.match(clarification.text, /没有.*3/);
    assert.equal(clarification.value, undefined);
    assert.deepEqual(clarification.args, initial.args);
    assert.equal(clarification.nextState.result, initial.value);
  }
});

test('场景18: 同值的操作数先问次序，越界再问，新算式清除待改项', () => {
  const initial = resolveCalculation('3-3.0');
  const ask = resolveCalculation('把3改成5', initial.nextState);
  assert.match(ask.text, /2 个 3.*第几个/);
  assert.equal(ask.value, undefined);
  assert.equal(ask.needsClarification, true);
  assert.equal(ask.nextState.expression, '3-3.0');
  assert.equal(ask.nextState.result, 0);
  const retry = resolveCalculation('第三个', ask.nextState);
  assert.equal(retry.needsClarification, true);
  assert.equal(retry.nextState.expression, '3-3.0');
  for (const [answer, expression, value] of [['第一个', '5-3.0', 2], ['第二个', '3-5', -2]] as const) {
    const done = resolveCalculation(answer, retry.nextState);
    assert.deepEqual(done.args, { op: 'arithmetic', expression });
    assert.equal(done.value, value);
    assert.equal(resolveCalculation(answer, done.nextState), undefined);
  }
  const fresh = resolveCalculation('7+8', ask.nextState);
  assert.equal(resolveCalculation('第二个', fresh.nextState), undefined);
});

// ============================================================================
// Scenario 19: 双语、型号与原文对照
// ============================================================================
test('场景19: 型号整词和数值单位成对核对，无法核对的译文不会成为播放内容', async () => {
  const source = '检查 AX-17、B2，插头 3.5 毫米，电源 12 伏';
  const wrong = 'Connect AX-170 and B20 with a 3.5-volt plug and a 12-millimeter supply.';
  const correct = 'Connect AX-17 and B2 with a 3.5-millimeter plug and a 12-volt supply.';
  const tokens = extractPreservedTokens(source);
  assert.deepEqual(verifyPreservedTokens(wrong, tokens), ['AX-17', 'B2', '3.5 毫米', '12 伏']);
  assert.deepEqual(verifyPreservedTokens(correct, tokens), []);
  assert.deepEqual(verifyPreservedTokens('AX-17, B2, 13.5 mm, 12 V.', tokens), ['3.5 毫米']);
  assert.deepEqual(verifyPreservedTokens('AX-17, B2, -3.5 mm, 12 V.', tokens), ['3.5 毫米']);
  for (const supply of ['12 V', '12V', '12 volts', '12-volt']) {
    const english = extractPreservedTokens('Use AX-17 with 3.5 mm and a ' + supply + ' supply.');
    assert.deepEqual(verifyPreservedTokens('AX-17，插头3.5毫米，电源12伏。', english), []);
    assert.deepEqual(verifyPreservedTokens('AX-17，插头3.5毫米，电源21伏。', english), [supply]);
  }
  const percent = extractPreservedTokens('50%');
  assert.deepEqual(verifyPreservedTokens('湿度为百分之50。', percent), []);

  const mixed = 'Connect AX-17 and B2 with a 3.5毫米 plug and a 12伏 supply.';
  const replies = [correct, wrong, wrong, wrong, correct, mixed];
  let calls = 0;
  const dialogue = new PrivateDialogue({translationProvider: {
    translate: async () => ({text: replies[calls++]}),
  }});
  const ask = (userText: string) => dialogue.handleTurn({room: 'verified-translation', userText, signal: new AbortController().signal});
  const first = await ask('把这句翻成英文：' + source);
  assert.equal(first.metadata.translation.playback.text, correct);
  const failed = await ask('把这句翻成英文：重新' + source);
  assert.equal(calls, 3);
  assert.equal(failed.metadata.translation.ok, false);
  assert.equal(failed.metadata.translation.playback, undefined);
  assert.equal(failed.metadata.translation.bilingual, undefined);
  assert.doesNotMatch(failed.text, /Connect|AX-170/);
  assert.match(failed.text, /核对/);
  const replay = await ask('慢读英文');
  assert.equal(calls, 3);
  assert.match(replay.text, /没有.*译文|没有.*翻译/);
  assert.equal(replay.metadata.translation.playback, undefined);
  const recovered = await ask('把这句翻成英文：' + source);
  assert.equal(calls, 5);
  assert.equal(recovered.metadata.translation.playback.text, correct);
  const rendered = await ask('换个译法');
  assert.equal(calls, 6);
  assert.equal(rendered.metadata.translation.playback.text, 'Connect AX-17 and B2 with a 3.5 mm plug and a 12 V supply.');
  assert.equal(rendered.metadata.translation.bilingual.translated, rendered.metadata.translation.playback.text);
});

test('场景19: 保留 AX-17/B2/3.5毫米、慢读不增模型请求、换个译法才新增、服务关闭不冒充成功', async () => {
  let serviceAvailable = true;
  let translateCalls = 0;
  const requests: Array<{ sourceText: string; alternativeTo?: string }> = [];

  const translationProvider = {
    status: () => ({
      available: serviceAvailable,
      reason: serviceAvailable ? undefined : 'cloud_translation_disabled',
      onlineLanguages: ['en', 'zh', 'ja', 'ko'] as const,
      offlineLanguages: [] as const,
    }),
    async translate(req: { sourceText: string; alternativeTo?: string }, signal: AbortSignal) {
      signal.throwIfAborted();
      translateCalls += 1;
      requests.push({ sourceText: req.sourceText, alternativeTo: req.alternativeTo });
      if (req.alternativeTo) {
        return {
          text: 'Please verify port B2 on AX-17 with a 3.5 mm connector.',
          model: 'deepseek-v4-flash',
        };
      }
      return {
        text: 'Please inspect AX-17, B2, and the 3.5 mm interface.',
        model: 'deepseek-v4-flash',
      };
    },
  };

  // Token extraction & verification unit checks
  const tokens = extractPreservedTokens('请检查 AX-17、B2 和 3.5 毫米接口');
  assert.deepEqual(tokens.map((t: { raw: string }) => t.raw), ['AX-17', 'B2', '3.5 毫米']);
  assert.deepEqual(verifyPreservedTokens('Please inspect AX-17, B2, and the 3.5 mm interface.', tokens), []);
  assert.deepEqual(verifyPreservedTokens('Please inspect AX-18 and B2.', tokens), ['AX-17', '3.5 毫米']);

  const dialogue = new PrivateDialogue({ translationProvider });
  const sig = new AbortController().signal;

  // 1. 首次翻译：原文与英文并列，三标记逐字核对
  const tr1 = await dialogue.handleTurn({
    room: 'r-19',
    userText: '把这句翻成英文：请检查 AX-17、B2 和 3.5 毫米接口',
    signal: sig,
  });
  assert.ok(tr1?.handled);
  assert.equal(translateCalls, 1);
  assert.match(tr1.text, /原文：请检查 AX-17、B2 和 3\.5 毫米接口/);
  assert.match(tr1.text, /译文（英文）：.*AX-17.*B2.*3\.5 mm/);
  assert.equal(tr1.metadata?.translation?.ok, true);

  // 2. "慢读英文" -> 仅调播放为 slow，翻译请求数不增（仍为 1）
  const slow = await dialogue.handleTurn({ room: 'r-19', userText: '慢读英文', signal: sig });
  assert.ok(slow?.handled);
  assert.equal(translateCalls, 1);
  assert.equal(slow.metadata?.toolExecuted, false);
  assert.equal(slow.metadata?.translation?.playback?.rate, 'slow');
  assert.equal(slow.metadata?.translation?.playback?.target, 'translated');
  assert.equal(slow.metadata?.translation?.playback?.lang, 'en');

  // 3. "读一遍原文" -> 仅播原文，翻译请求数仍为 1
  const readSrc = await dialogue.handleTurn({ room: 'r-19', userText: '读一遍原文', signal: sig });
  assert.ok(readSrc?.handled);
  assert.equal(translateCalls, 1);
  assert.equal(readSrc.metadata?.translation?.playback?.target, 'source');

  // 4. "换个译法" -> 新增一次翻译请求（变为 2）
  const re = await dialogue.handleTurn({ room: 'r-19', userText: '换个译法', signal: sig });
  assert.ok(re?.handled);
  assert.equal(translateCalls, 2);
  assert.ok(requests[1].alternativeTo);
  assert.match(re.text, /AX-17/);
  assert.match(re.text, /B2/);
  assert.match(re.text, /3\.5 mm/);

  // 5. 关闭语言服务后，不得重复旧译文冒充成功
  serviceAvailable = false;
  const down = await dialogue.handleTurn({ room: 'r-19', userText: '换个译法', signal: sig });
  assert.ok(down?.handled);
  assert.equal(down.metadata?.translation?.ok, false);
  assert.equal(down.metadata?.translation?.action, 'unavailable');
  assert.match(down.text, /不可用/);
  assert.doesNotMatch(down.text, /Please verify|Please inspect/);

  // 6. 可用语言查询诚实回报当前状态（不含未配置的离线包）
  const langs = await dialogue.handleTurn({ room: 'r-19', userText: '你支持哪些翻译语言', signal: sig });
  assert.ok(langs?.handled);
  assert.match(langs.text, /不可用/);
  assert.match(langs.text, /未配置离线/);
});

// ============================================================================
// Scenario 20: 面试排练、陪伴与角色退出
// ============================================================================
test('场景20: 面试排练逐轮一题无总评、现在点评引用前答、退出练习兼问北京几点、虚构职业绝不入记忆', async () => {
  const fixedNow = Date.parse('2026-12-10T01:00:00Z');
  const dialogue = new PrivateDialogue({ now: () => fixedNow });
  const sig = new AbortController().signal;

  // 1. 开启面试排练
  const p0 = await dialogue.handleTurn({
    room: 'r-20',
    userText: '你当面试官，每次问一题，最后点评',
    signal: sig,
  });
  assert.ok(p0?.handled);
  assert.equal(p0.excluded, true);
  assert.equal(p0.metadata?.simulated, true);
  assert.equal(p0.metadata?.practice?.active, true);
  assert.match(p0.text, /第 1 题/);

  // 2. 回答两轮（包含虚构职业），逐轮各一题、中途无总评、全部 excluded+simulated
  const p1 = await dialogue.handleTurn({
    room: 'r-20',
    userText: '我虚构的职业是深海潜艇首席建筑师，去年主导了马里亚纳基地搭建。',
    signal: sig,
  });
  assert.ok(p1?.handled);
  assert.equal(p1.excluded, true);
  assert.equal(p1.metadata?.simulated, true);
  assert.match(p1.text, /第 2 题/);
  assert.doesNotMatch(p1.text, /总评|点评/);

  const p2 = await dialogue.handleTurn({
    room: 'r-20',
    userText: '当时团队在耐压材料上意见分歧，我先做了双方案小样压测再拍板。',
    signal: sig,
  });
  assert.ok(p2?.handled);
  assert.equal(p2.excluded, true);
  assert.equal(p2.metadata?.simulated, true);
  assert.match(p2.text, /第 3 题/);
  assert.doesNotMatch(p2.text, /总评|点评/);

  // 3. "现在点评" -> 引用刚才两轮的实际回答
  const fb = await dialogue.handleTurn({ room: 'r-20', userText: '现在点评', signal: sig });
  assert.ok(fb?.handled);
  assert.equal(fb.excluded, true);
  assert.equal(fb.metadata?.simulated, true);
  assert.deepEqual(fb.metadata?.practice?.referencedRounds, [1, 2]);
  assert.match(fb.text, /深海潜艇首席建筑师/);
  assert.match(fb.text, /耐压材料/);

  // 4. "退出练习，北京几点" -> 退出练习并直接报北京时间，同房保持通话可继续
  const ex = await dialogue.handleTurn({
    room: 'r-20',
    userText: '退出练习，北京几点',
    now: fixedNow,
    signal: sig,
  });
  assert.ok(ex?.handled);
  assert.equal(ex.tool, 'clock');
  assert.equal(ex.metadata?.exitedPractice, true);
  assert.equal(dialogue.getRoomState('r-20')?.practice, undefined);
  assert.match(ex.text, /北京时间.*上午九点整/);

  // 同房继续正常对话不再进入练习模式
  const afterExit = await dialogue.handleTurn({
    room: 'r-20',
    userText: '纽约呢',
    now: fixedNow,
    signal: sig,
  });
  assert.ok(afterExit?.handled);
  assert.equal(afterExit.tool, 'clock');
  assert.match(afterExit.text, /纽约/);

  // 新房绝无任何练习状态残留
  assert.equal(dialogue.getRoomState('r-20-new'), undefined);
});

// ============================================================================
// Cancellation: AbortSignal honored across async paths
// ============================================================================
test('通用约束: AbortSignal 立即中止在途字典/天气/翻译请求', async () => {
  // 通用约束: AbortSignal 立即中止在途字典/天气/翻译请求
  const slowDict = {
    async lookupChar(_char: string, signal: AbortSignal) {
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
      });
      return null;
    },
  };
  const dialogue = new PrivateDialogue({ hanziProvider: slowDict });
  const ac = new AbortController();
  const pending = dialogue.handleTurn({ room: 'r-cancel', userText: '添加的添怎么写', signal: ac.signal });
  ac.abort(new Error('barge_in_cancel'));
  await assert.rejects(pending, /barge_in_cancel/);
});

test('边界扩展: 翻译丢型号自动纠错重试、练习中显式真实事实逃生通道、换话题同句切入新工具', async () => {
  const sig = new AbortController().signal;

  // 1. 翻译首次遗漏 AX-17 -> 自动提醒重译一次并校验通过
  let attempts = 0;
  const retryTranslator = {
    async translate(_req: unknown, signal: AbortSignal) {
      signal.throwIfAborted();
      attempts += 1;
      if (attempts === 1) return { text: 'Please check B2 and 3.5 mm.' };
      return { text: 'Please check AX-17, B2, and 3.5 mm.' };
    },
  };
  const d1 = new PrivateDialogue({ translationProvider: retryTranslator });
  const tr = await d1.handleTurn({
    room: 'r-ext-1',
    userText: '把这句翻成英文：检查 AX-17、B2 和 3.5 毫米',
    signal: sig,
  });
  assert.ok(tr?.handled);
  assert.equal(attempts, 2);
  assert.match(tr.text, /AX-17/);
  assert.match(tr.text, /已保留标记/);

  // 2. 练习模式下显式声明真实个人事实 -> 放行到正常记忆链路，且不标 simulated
  const d2 = new PrivateDialogue();
  await d2.handleTurn({ room: 'r-ext-2', userText: '你当面试官，每次问一题，最后点评', signal: sig });
  const esc = await d2.handleTurn({
    room: 'r-ext-2',
    userText: '这不是练习，记住我喜欢象棋',
    signal: sig,
  });
  assert.ok(esc && !esc.handled);
  assert.equal(esc.rewrittenText, '记住我喜欢象棋');
  assert.equal(esc.metadata?.simulated, false);

  // 3. 换话题同句切入新工具：清空旧待办并立即执行新算式
  let oldWrites = 0;
  d2.registerPendingConfirmation('r-ext-3', {
    kind: 'memory_write',
    prompt: '保存旧待办',
    async execute() {
      oldWrites += 1;
      return { text: '不应触发' };
    },
  });
  const swCalc = await d2.handleTurn({
    room: 'r-ext-3',
    userText: '换个话题，100 摄氏度是多少华氏度',
    signal: sig,
  });
  assert.ok(swCalc?.handled);
  assert.equal(swCalc.tool, 'calculator');
  assert.equal(swCalc.metadata?.calc?.value, 212);
  assert.equal(oldWrites, 0);
});

test('场景05: 明示日期替换城市或日期，算术、无效日期及过期年份不触发天气', async () => {
  const now = Date.parse('2026-12-30T17:01:00Z');
  const dialogue = new PrivateDialogue({now: () => now});
  const calls: Array<[string, number]> = [];
  const callbacks = {
    async runWeather(req: {place: string; day_offset: number}) {
      calls.push([req.place, req.day_offset]);
      return {text: req.place + '合成预报', sources: [{title:'测试', url:'https://example.test/weather'}]};
    },
  };
  const turn = (userText: string) => dialogue.handleTurn({
    room:'calendar-weather', userText, now, signal:new AbortController().signal, callbacks,
  });
  for (const [query, date] of [
    ['北京二〇二七年一月二日天气','2027-01-02'],
    ['上海呢','2027-01-02'], ['1月1号呢','2027-01-01'],
    ['2026/12/31呢','2026-12-31'], ['2027-01-02呢','2027-01-02'],
  ]) {
    const reply = await turn(query);
    assert.equal(reply?.metadata?.resolvedDate?.isoDate, date);
  }
  assert.deepEqual(calls, [['北京',2],['上海',2],['上海',1],['上海',0],['上海',2]]);
  for (const text of ['2026-01-01呢','2月30日呢','1月1日到1月2日呢']) {
    const reply = await turn(text);
    assert.equal(reply?.route, 'weather_clarify', text);
    assert.deepEqual(reply?.sources, []);
  }
  assert.match((await turn('计算2026-12-01'))!.text, /2013/);
  assert.equal(calls.length, 5);
});

test('场景05补充: 缺城市追问后说“随便”或“啊不用不用”走本地毫秒级槽位应答且不阻塞预生成判定', async () => {
  const now = Date.parse('2026-12-11T08:00:00Z');
  const dialogue = new PrivateDialogue({ now: () => now });
  const sig = new AbortController().signal;
  assert.equal(dialogue.canSpeculate('r-slot-fast', '给我讲个故事', now), true);

  const ask = await dialogue.handleTurn({ room: 'r-slot-fast', userText: '今天天气怎么样', now, signal: sig });
  assert.ok(ask?.handled);
  assert.equal(ask.route, 'weather_clarify');
  assert.equal(dialogue.canSpeculate('r-slot-fast', '随便', now), false);

  const anyCity = await dialogue.handleTurn({ room: 'r-slot-fast', userText: '随便', now, signal: sig });
  assert.ok(anyCity?.handled);
  assert.equal(anyCity.route, 'weather_clarify');
  assert.match(anyCity.text, /城市名/);

  let queriedPlace = '';
  const goBeijing = await dialogue.handleTurn({
    room: 'r-slot-fast',
    userText: '去北京呢',
    now,
    signal: sig,
    callbacks: {
      async runWeather(req: { place: string; day_offset: number }) {
        queriedPlace = req.place;
        return { text: `${req.place}今天晴，2到10度。`, sources: [{ title: '测试', url: 'https://example.test/w' }] };
      },
    },
  });
  assert.ok(goBeijing?.handled);
  assert.equal(queriedPlace, '北京');
  assert.match(goBeijing.text, /北京今天晴/);

  const cancel = await dialogue.handleTurn({ room: 'r-slot-fast', userText: '啊不用不用', now, signal: sig });
  assert.ok(cancel?.handled);
  assert.equal(cancel.route, 'weather_clarify');
  assert.match(cancel.text, /先不查天气/);
  assert.equal(dialogue.canSpeculate('r-slot-fast', '给我讲个故事', now), true);
});
