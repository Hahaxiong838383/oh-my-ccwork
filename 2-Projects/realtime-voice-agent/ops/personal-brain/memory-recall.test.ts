import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const stage = mkdtempSync(join(tmpdir(), 'private-recall-test-'));
after(() => rmSync(stage, { recursive: true, force: true }));
writeFileSync(join(stage, 'package.json'), '{"type":"module"}');
copyFileSync(join(here, 'memory-recall.ts'), join(stage, 'memory-recall.ts'));
execFileSync('python3', [join(here, 'stage.py'), join(here, '../../../P003GameDemo20260513/apps/server/src'), join(stage, 'p003')]);
process.env.PROFILE_DB_PATH = join(stage, 'staged-profile.sqlite');
process.env.CONVERSATION_DB_PATH = join(stage, 'staged-conversations.sqlite');
const moduleUnderTest = import(pathToFileURL(join(stage, 'memory-recall.ts')).href);

test('common public information stays on the conversation or tool path', async () => {
  const { asksForMemory } = await moduleUnderTest;
  for (const question of ['你还记得巴黎在哪个国家吗？', '我想知道北京明天气温是多少？', '如何称呼一位不熟悉的老师？', '你知道我该怎么坐地铁去故宫吗？', '你知道我该怎么在家做红烧肉吗？']) {
    assert.equal(asksForMemory(question), false, question);
  }
});

test('recall checks the owner, role, quote and polarity of the original source for each part of a question', async () => {
  const { PersonalRecall } = await moduleUnderTest;
  const data = join(stage, 'fixture');
  mkdirSync(data);
  const db = new DatabaseSync(join(data, 'profile.sqlite'));
  const conv = new DatabaseSync(join(data, 'conversations.sqlite'));
  db.exec(`CREATE TABLE family_member(account_id TEXT, nickname TEXT, interests TEXT);
    CREATE TABLE personal_memory_fact(account_id TEXT,kind TEXT,topic TEXT,value TEXT,source_quote TEXT,source_msg_id TEXT,updated_at INT);
    CREATE TABLE memory_item(id TEXT,account_id TEXT,type TEXT,content TEXT,subject TEXT,source_quote TEXT,source_msg_id TEXT,status TEXT,created_at INT);
    INSERT INTO family_member VALUES('owner','','[]'),('other','','[]');
    INSERT INTO personal_memory_fact VALUES('owner','fact','暗号','星灯','我的暗号是星灯','code',3),
      ('owner','name','称呼','青梧','叫我青梧','name',2),('owner','fact','鞋码','四十','鞋码四十','wrong-quote',1);
    INSERT INTO memory_item VALUES
      ('1','owner','preference','不喜欢香菜','owner','','diet','active',1),
      ('2','owner','preference','喜欢草莓','owner','','other-owner','active',2),
      ('3','owner','preference','喜欢山楂','owner','','other-speaker','active',3),
      ('4','owner','preference','喜欢芒果','owner','','incorrect-polarity','active',4),
      ('5','owner','preference','喜欢西瓜','owner','','question','active',5),
      ('6','owner','preference','喜欢杏仁','owner','','absent','active',6);`);
  conv.exec(`CREATE TABLE conversation(id TEXT,account_id TEXT,role TEXT,text TEXT,memory_excluded INT,ts INT);
    INSERT INTO conversation VALUES
      ('code','owner','user','请记住，我的暗号是星灯。',1,1),('name','owner','user','以后叫我青梧。',1,2),
      ('wrong-quote','owner','user','我的鞋子是蓝色的。',0,3),('diet','owner','user','我不喜欢香菜。',0,4),
      ('other-owner','other','user','我喜欢草莓。',0,5),('other-speaker','owner','assistant','我喜欢山楂。',0,6),
      ('incorrect-polarity','owner','user','我不喜欢芒果。',0,7),('question','owner','user','我喜欢西瓜吗？',0,8);`);
  // An unverified interest or someone else's taste must not become an owner fact.
  db.prepare('UPDATE family_member SET interests=? WHERE account_id=?').run(JSON.stringify([
    {state:'unverified',value:'攀岩',source_msg_id:'weak',evidence:'我喜欢攀岩'},
    {state:'verified',value:'围棋',source_msg_id:'third',evidence:'喜欢围棋'}
  ]),'other');
  conv.exec("INSERT INTO conversation VALUES ('weak','other','user','我喜欢攀岩。',0,10),('third','other','user','我同事喜欢围棋。',0,11)");
  const recall = new PersonalRecall(data);
  try {
    const answer = (text: string) => recall.answer('owner', text, true);
    assert.match(answer('我的暗号是什么？'), /星灯/);
    const used = new Map();
    assert.match(recall.answer('owner','你还有小可的记忆吗',true,used)!, /星灯/);
    assert.equal([...used.values()][0].sourceMsgId,'code');
    assert.match(recall.answer('other','你还记得我吗',true)!, /没有可核实/);
    assert.match(recall.answer('owner','你还有小可的记忆吗',false)!, /临时/);
    assert.equal(recall.answer('owner','电脑还有多少记忆容量',true), undefined);
    const both = answer('我让你以后怎么称呼我？我明确说过不喜欢哪种食材？');
    assert.match(both, /青梧/);
    assert.match(both, /不喜欢香菜/);
    for (const topic of ['草莓', '山楂', '芒果', '西瓜', '杏仁']) {
      const missing = answer('你记得我喜欢' + topic + '吗？');
      assert.match(missing, /不记得/, topic);
      assert.doesNotMatch(missing, /香菜|星灯|青梧/);
    }
    assert.match(answer('我的鞋码是多少？'), /不记得/);
    assert.doesNotMatch(recall.answer('owner', '我的暗号是什么？', false), /星灯/);
    assert.match(recall.answer('other', '我的暗号是什么？', true), /不记得/);
    const partial = answer('我的暗号是什么？我的幸运颜色是什么？');
    assert.match(partial, /星灯/);
    assert.match(partial, /不记得/);
  } finally {
    recall.close?.();
    conv.close();
    db.close();
  }
});

test('scenario 07 & 08: third-party rejection, provenance query ("你怎么知道"), and scoped expiry before/after deadline', async () => {
  const { PersonalRecall } = await moduleUnderTest;
  const data = join(stage, 'fixture-07-08');
  mkdirSync(data);
  const db = new DatabaseSync(join(data, 'profile.sqlite'));
  const conv = new DatabaseSync(join(data, 'conversations.sqlite'));
  const now = Date.parse('2026-12-10T01:00:00Z');
  const expireAt = now + 3_600_000;
  db.exec(`CREATE TABLE family_member(account_id TEXT, nickname TEXT, interests TEXT);
    CREATE TABLE personal_memory_fact(account_id TEXT,kind TEXT,topic TEXT,value TEXT,source_quote TEXT,source_msg_id TEXT,updated_at INT);
    CREATE TABLE personal_memory_fact_meta(account_id TEXT,kind TEXT,topic TEXT,fact_id TEXT,speaker TEXT,subject TEXT,scope_label TEXT,valid_from INT,valid_until INT,end_condition TEXT,scope_status TEXT);
    CREATE TABLE memory_item(id TEXT,account_id TEXT,type TEXT,content TEXT,subject TEXT,source_quote TEXT,source_msg_id TEXT,status TEXT,created_at INT);
    INSERT INTO family_member VALUES('owner','','[]');
    INSERT INTO personal_memory_fact VALUES
      ('owner','preference','象棋','喜欢','我自己喜欢象棋','m-chess',20),
      ('owner','preference','围棋','喜欢','我朋友喜欢围棋','m-friend',10),
      ('owner','preference','喝美式','喜欢','仅出差期间我喜欢喝美式','m-trip',30),
      ('owner','preference','喝绿茶','喜欢','我喜欢喝绿茶','m-long',40);
    INSERT INTO personal_memory_fact_meta VALUES
      ('owner','preference','象棋','f-chess','user','owner','',20,NULL,'','active'),
      ('owner','preference','围棋','f-go','user','friend','',10,NULL,'','active'),
      ('owner','preference','喝美式','f-trip','user','owner','仅出差期间',30,${expireAt},'出差结束','active'),
      ('owner','preference','喝绿茶','f-long','user','owner','',40,NULL,'','active');`);
  conv.exec(`CREATE TABLE conversation(id TEXT,account_id TEXT,role TEXT,text TEXT,memory_excluded INT,ts INT);
    INSERT INTO conversation VALUES
      ('m-friend','owner','user','我朋友喜欢围棋。',0,10),
      ('m-chess','owner','user','我自己喜欢象棋。',1,20),
      ('m-trip','owner','user','仅出差期间我喜欢喝美式。',1,30),
      ('m-long','owner','user','我喜欢喝绿茶。',1,40);`);
  const recall = new PersonalRecall(data);
  try {
    // Scenario 07: friend's Go is excluded; owner's Chess is recalled; provenance returns exact quote; unknown returns 0 citations.
    const usedLikes = new Map();
    const likes = recall.answer('owner', '我喜欢什么？', true, usedLikes, {room:'room-2', now});
    assert.match(likes!, /象棋/);
    assert.doesNotMatch(likes!, /围棋/);
    assert.ok([...usedLikes.values()].some(e => e.sourceMsgId === 'm-chess'));

    const usedWhy = new Map();
    const why = recall.answer('owner', '你怎么知道我喜欢象棋？', true, usedWhy, {room:'room-2', now});
    assert.match(why!, /我自己喜欢象棋/);
    assert.equal([...usedWhy.values()][0].sourceMsgId, 'm-chess');

    const usedFollow = new Map();
    const bareWhy = recall.answer('owner', '你怎么知道？', true, usedFollow, {room:'room-2', now});
    assert.match(bareWhy!, /我自己喜欢象棋/);
    assert.equal(usedFollow.size, 1);

    const usedUnknown = new Map();
    const unmentioned = recall.answer('owner', '你记得我喜欢冲浪吗？', true, usedUnknown, {room:'room-2', now});
    assert.match(unmentioned!, /不记得/);
    assert.equal(usedUnknown.size, 0);

    // Scenario 08: scoped preference active before expiry, absent after expiry; long-term preference stays active at both times.
    assert.match(recall.answer('owner', '我喜欢喝美式吗？', true, undefined, {room:'room-3', now: expireAt - 1000})!, /喝美式.*仅出差期间/);
    assert.match(recall.answer('owner', '我喜欢喝绿茶吗？', true, undefined, {room:'room-3', now: expireAt - 1000})!, /喝绿茶/);
    assert.match(recall.answer('owner', '我喜欢喝美式吗？', true, undefined, {room:'room-4', now: expireAt + 1000})!, /不记得/);
    assert.match(recall.answer('owner', '我喜欢喝绿茶吗？', true, undefined, {room:'room-4', now: expireAt + 1000})!, /喝绿茶/);
  } finally {
    recall.close();
    conv.close();
    db.close();
  }
});
