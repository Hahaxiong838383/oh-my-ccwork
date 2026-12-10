// Exercises the real private HTTP entry and SQLite stores with disposable rooms.
// PRACTICE_LIVE=1 uses only the mounted, explicitly selected private model profile.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const live = process.env.PRACTICE_LIVE === '1';
if (live && !process.env.PERSONAL_PROVIDERS_FILE) throw new Error('private model profile required');
const dir = mkdtempSync(join(tmpdir(), 'xiaoke-practice-'));
const key = randomBytes(32).toString('hex');
const model = 'deepseek-v4-flash';
const nextRoom = () => 'pv-' + randomBytes(16).toString('hex');
const originalFetch = globalThis.fetch, originalListen = Server.prototype.listen;
let server, failNext = false;
const requests = [], receipts = [], prompts=[], originals=[];
const logistics=process.env.PRACTICE_CASE==='logistics';
const job=logistics?'无人机物流调度员':'深海潜艇建筑师',detail=logistics?'绕飞路线':'耐压材料';
const firstAnswer='我是'+job+(logistics?'，负责山区无人机投递。':'，带队建造潜艇。');
const secondAnswer=logistics?'我对比两条绕飞路线，先用空载试飞核对电量。':'我对比两种耐压材料，用小样压测后再选择。';
const failedAnswer = '我把演习命名为蓝穹试验。';
const chatHistory = [{role:'user', content:firstAnswer}, {role:'assistant', content:'你选择哪种结构？'}];

try {
  Object.assign(process.env, {BRAIN_DATA_DIR:dir, BRAIN_OWNER_ID:'practice-test', BRAIN_WORKER_KEY:key,
    BRAIN_STRICT_LLM_MODEL:model, BRAIN_UPSTREAM_BASE_URL:'https://fallback.invalid/v1',
    BRAIN_UPSTREAM_MODEL:'never-use', BRAIN_UPSTREAM_API_KEY:'fixture'});
  if (!live) {
    process.env.PERSONAL_PROVIDERS_FILE = join(dir, 'providers.json');
    const profile = {id:'private-flash', name:'fixture', kind:'llm', driver:'deepseek',
      config:{DEEPSEEK_MODEL:model}, secrets:{DEEPSEEK_API_KEY:randomBytes(32).toString('hex')}};
    writeFileSync(process.env.PERSONAL_PROVIDERS_FILE, JSON.stringify({version:1, revision:1,
      active:{llm:profile.id, asr:null, tts:null}, profiles:[profile]}), {mode:0o600});
  }
  Server.prototype.listen = function (_port, ...rest) {
    server = this;
    return originalListen.call(this, 0, '127.0.0.1', ...rest.slice(1));
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).href, 'https://api.deepseek.com/v1/chat/completions');
    const req = JSON.parse(init.body);
    assert.equal(req.model, model);
    requests.push(req);
    if (req.messages[0].content.includes('给出点评')) {
      assert.ok(!req.messages[0].content.includes(job));
      const answers = JSON.parse(req.messages.at(-1).content).map(row => row.answer);
      assert.deepEqual(answers, [firstAnswer, secondAnswer]);
    }
    if (failNext) {failNext = false; return new Response(null, {status:503});}
    if (live) {
      const response=await originalFetch(url,init);
      if(!req.stream && req.messages[0].content.includes('每次严格只问') && response.ok) {
        originals.push((await response.clone().json()).choices[0].message.content);
      }
      return response;
    }
    if (req.stream) {
      const reply = {model:'fixture-flash', choices:[{delta:{content:'慢慢来。'}, finish_reason:'stop'}]};
      return new Response('data: '+JSON.stringify(reply)+'\n\ndata: [DONE]\n\n');
    }
    const prompt = req.messages[0].content;
    const text = prompt.includes('给出点评') ? '你谈到'+job+'的经历，也给了'+detail+'的例子。'
       : JSON.stringify(req.messages).includes(detail)
        ? '请分享一次选材料的经历，再说明第二件事。'
        : JSON.stringify(req.messages).includes(job) ? '请先简单介绍一下你自己。请列出三个新问题。'
        : '总评：你的回答很出色。\n你会怎么检验结果？下一步又会怎样做？';
    return Response.json({model:'fixture-flash', choices:[{message:{content:text}}]});
  };
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while (!server?.listening) await delay(5);
  async function say(room, text, history = []) {
    const res = await originalFetch('http://127.0.0.1:'+server.address().port+'/v1/chat/completions?room='+room, {
      method:'POST', headers:{authorization:'Bearer '+key, 'content-type':'application/json'},
      body:JSON.stringify({messages:[...history,{role:'user',content:text}], store:true})});
    assert.equal(res.status, 200, text);
    const result = await res.json();
    return {...result, text:result.choices[0].message.content};
  }
  const room = nextRoom();
  const start = logistics?'请你扮演面试官，一次问一个问题，最后再点评':'你当面试官，每次问一题，最后点评';
  for (const [index, text] of [start, firstAnswer, secondAnswer].entries()) {
    const reply = await say(room, text);
    assert.equal(reply.tool, 'practice');
    assert.equal(reply.dialogue.practice.questionIndex, index+1);
    assert.equal(reply.dialogue.simulated, true);
    assert.equal(reply.model_receipt.requested, model);
    assert.ok(reply.model_receipt.reported);
    const questions=reply.text.match(/[?？]+/gu)?.length??0;
    assert.ok(questions<=1,reply.text);
    if(!questions)assert.match(reply.text,/请|能否|说|讲|谈|介绍|描述|分享|举.{0,4}例|说明|回顾|简述/u);
    assert.doesNotMatch(reply.text,/列出三个新问题|说明第二件事/u);
    prompts.push(reply.text);
    assert.doesNotMatch(reply.text, /总评[：:]|得分[：:]/u);
    receipts.push(reply.model_receipt.reported);
  }
  const feedback = await say(room, '现在点评');
  assert.deepEqual(feedback.dialogue.practice.referencedRounds, [1,2]);
  assert.match(feedback.text,logistics?/无人机|山区投递/u:/潜艇/u);
  assert.match(feedback.text,logistics?/绕飞|空载试飞/u:/耐压|压测/u);
  failNext = true;
  const failed = await say(room, failedAnswer);
  assert.match(failed.text, /暂时不可用/u);
  assert.equal(failed.model_receipt.reported, null);
  const exit = await say(room, '退出练习，北京几点');
  assert.equal(exit.tool, 'clock');
  assert.match(exit.text, /北京/u);
  const resumed = await say(room, '纽约呢');
  assert.equal(resumed.tool, 'clock');
  assert.match(resumed.text, /纽约/u);
  const before = requests.length;
  const encouragement = await say(room, '请说一句鼓励的话', chatHistory);
  assert.ok(encouragement.text);
  const afterExit = requests.slice(before);
  assert.ok(afterExit.length > 0);
  assert.ok(afterExit.every(req => !JSON.stringify(req.messages).includes(job)), '练习从 Worker 旧历史回到普通模型');
  const other = nextRoom();
  const count = requests.length;
  for (const query of ['我的职业是什么？','我是做什么工作的？']) {
    const check = await say(other, query);
    assert.equal(check.tool, 'memory', query);
    assert.match(check.text, /不记得|没有能核实/u);
    assert.ok(!check.text.includes(job));
  }
  assert.equal(requests.length, count);
  const db = new DatabaseSync(join(dir, 'conversations.sqlite'), {readOnly:true});
  try {
    assert.ok(db.prepare("SELECT count(*) AS n FROM conversation WHERE role='user' AND text LIKE '%北京几点%'").get().n > 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM conversation WHERE text LIKE ? OR text LIKE ? OR text LIKE ?')
      .get('%'+job+'%', '%'+detail+'%', '%蓝穹试验%').n, 0, '排练素材或模型失败轮写入对话库');
  } finally { db.close(); }
  const saved = await say(other, '请记住，我的职业是制图师');
  assert.equal(saved.tool, 'memory_action');
  const verified = await say(nextRoom(), '我是做什么工作的？');
  assert.equal(verified.tool, 'memory');
  assert.match(verified.text, /制图师/u);
  console.log(JSON.stringify({passed:true, provider:live?'private cloud':'fixture', requested:model,
    reported:receipts, prompts, providerPrompts:originals, critique:feedback.text, twoAnswersGrounded:true, oneQuestionPerTurn:true, exitTools:[exit.tool,resumed.tool],
    simulatedRows:0, failureRows:0, freshRoomRecall:'unknown', explicitRealProfession:'制图师'}));
} finally {
  globalThis.fetch = originalFetch;
  Server.prototype.listen = originalListen;
  if (server?.listening) {server.closeAllConnections(); await new Promise(done => server.close(done));}
  rmSync(dir, {recursive:true, force:true});
}
