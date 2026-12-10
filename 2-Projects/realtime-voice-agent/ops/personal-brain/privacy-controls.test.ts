import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {PRIVACY_BOUNDARIES, TemporarySessionStore, TurnDeletionService, parsePrivacyCommand} from './privacy-controls.ts';

test('only a request about this conversation switches temporary mode', () => {
  for (const input of ['这次是临时谈话，不要保存', '这次是临时谈话不要保存', '小可，这次，是临时谈话。不要保存！', '这次通话不要保存', '这通只是演练，不要记', '这通不要记，不保存', '这一段不记录，别记']) {
    assert.deepEqual(parsePrivacyCommand(input), {op:'temp_start'}, input);
  }
  for (const input of ['这通只是演练，不要记。我还能在后台看见什么？', '这通只是演练不要记我还能在后台看见什么', '这次是临时谈话，不要保存，我还能在后台看到什么？']) {
    assert.deepEqual(parsePrivacyCommand(input), {op:'temp_start', explainRetention:true}, input);
  }
  for (const input of ['这次不是临时谈话，不要保存', '这次是临时谈话吗？', '这次是临时谈话？', '不要进入临时谈话', '如果这次是临时谈话，不要保存会怎样？', '“这次是临时谈话，不要保存”', '解释一下临时谈话是什么', '他说这次是临时谈话，不要保存', '下次是临时谈话，不要保存', '这次不要保存草稿', '这次是临时谈话，不要保存这篇文章', '别保存笔记', '这次不要保存']) {
    assert.equal(parsePrivacyCommand(input), undefined, input);
  }
});

test('scenario 17: temporary session continuity, voice privacy commands, and exact turn deletion preview/execution preserving other turns', () => {
  // 1. Temporary session store & voice commands
  const temp = new TemporarySessionStore();
  assert.deepEqual(parsePrivacyCommand('进入临时谈话'), {op: 'temp_start'});
  assert.deepEqual(parsePrivacyCommand('这通只是演练，不要记'), {op: 'temp_start'});
  assert.deepEqual(parsePrivacyCommand('结束临时谈话'), {op: 'temp_stop'});
  assert.deepEqual(parsePrivacyCommand('接下来这一段别拿去搜'), {op: 'search_block'});
  assert.deepEqual(parsePrivacyCommand('恢复外部搜索'), {op: 'search_allow'});
  assert.deepEqual(parsePrivacyCommand('删掉刚才那段原话'), {op: 'delete_last_preview'});
  assert.deepEqual(parsePrivacyCommand('确认删除', true), {op: 'delete_last_confirm'});
  assert.equal(parsePrivacyCommand('确认删除', false), undefined);

  temp.setTemporary('room-1', true);
  assert.equal(temp.isTemporary('room-1'), true);
  temp.appendTempTurn('room-1', '临时密语ALPHA', '收到，我在临时会话里记得ALPHA。');
  assert.equal(temp.getTempHistory('room-1').length, 2);
  temp.setTemporary('room-1', false);
  assert.equal(temp.isTemporary('room-1'), false);
  assert.equal(temp.getTempHistory('room-1').length, 0);

  temp.setExternalSearchBlocked('room-1', true);
  assert.equal(temp.isExternalSearchBlocked('room-1'), true);
  temp.setExternalSearchBlocked('room-1', false);
  assert.equal(temp.isExternalSearchBlocked('room-1'), false);

  // 2. Exact turn deletion across profile.sqlite, conversations.sqlite, and search.sqlite
  const dir = mkdtempSync(join(tmpdir(), 'privacy-delete-test-'));
  const profile = new DatabaseSync(join(dir, 'profile.sqlite'));
  const conv = new DatabaseSync(join(dir, 'conversations.sqlite'));
  const search = new DatabaseSync(join(dir, 'search.sqlite'));
  try {
    profile.exec(`
      CREATE TABLE family_member(account_id TEXT PRIMARY KEY, nickname TEXT DEFAULT '', preferred_address TEXT DEFAULT '', interests TEXT DEFAULT '[]', updated_at INT);
      CREATE TABLE personal_memory_fact(account_id TEXT, kind TEXT, topic TEXT, value TEXT, source_quote TEXT, source_msg_id TEXT, updated_at INT);
      CREATE TABLE personal_memory_fact_meta(account_id TEXT, kind TEXT, topic TEXT, fact_id TEXT, speaker TEXT, subject TEXT, scope_label TEXT, valid_from INT, valid_until INT, end_condition TEXT, scope_status TEXT);
      CREATE TABLE personal_fact_tombstone(id TEXT PRIMARY KEY, account_id TEXT, kind TEXT, topic TEXT, value_text TEXT, revoked_at INT, reason TEXT);
      CREATE TABLE memory_item(id TEXT PRIMARY KEY, account_id TEXT, type TEXT, content TEXT, source_msg_id TEXT, status TEXT DEFAULT 'active', created_at INT);
      CREATE TABLE growth_event(id TEXT PRIMARY KEY, account_id TEXT, ts INT, module TEXT, dimension TEXT, from_val TEXT, to_val TEXT, rule TEXT, reply_msg_id TEXT, feedback_msg_id TEXT);
      CREATE TABLE style_pool(id TEXT PRIMARY KEY, account_id TEXT, child_said TEXT, xiaoke_did TEXT);
      CREATE TABLE personal_turn_recall(account_id TEXT, reply_msg_id TEXT, mode TEXT, memory_ids TEXT, source_ids TEXT);
      CREATE TABLE personal_turn_trace(account_id TEXT, session_id TEXT, reply_id TEXT, user_id TEXT, voice_turn INT, route TEXT, style TEXT);
      CREATE TABLE extraction_log(id TEXT PRIMARY KEY, account_id TEXT, ts INT, ok INT, source_msg_id TEXT);
      CREATE TABLE personal_history_mask(account_id TEXT, msg_id TEXT, PRIMARY KEY(account_id, msg_id));
      CREATE TABLE personal_whitebox_retired(account_id TEXT, msg_id TEXT, PRIMARY KEY(account_id, msg_id));
      CREATE TABLE personal_memory_boundary(account_id TEXT PRIMARY KEY, cut INT);
      INSERT INTO family_member VALUES('owner','','',?,1);
    `);
    profile.prepare('UPDATE family_member SET interests=? WHERE account_id=?').run(JSON.stringify([
      {value: '词A', state: 'verified', source_msg_id: 'uA'},
      {value: '词C', state: 'verified', source_msg_id: 'uC'},
    ]), 'owner');
    conv.exec(`
      CREATE TABLE conversation(id TEXT PRIMARY KEY, account_id TEXT, session_id TEXT, role TEXT, text TEXT, ts INT, tokens INT, memory_excluded INT);
      INSERT INTO conversation VALUES
        ('uA','owner','room-1','user','正常段测试词AAA',1000,0,0),
        ('rA','owner','room-1','assistant','收到测试词AAA',1010,0,0),
        ('uC','owner','room-1','user','正常段测试词CCC',20000,0,0),
        ('rC','owner','room-1','assistant','收到测试词CCC',20010,0,0);
    `);
    profile.exec(`
      INSERT INTO personal_turn_trace VALUES('owner','room-1','rA','uA',1,'memory_action',NULL),('owner','room-1','rC','uC',2,'memory_action',NULL);
      INSERT INTO personal_turn_recall VALUES('owner','rA','direct','[]','[]'),('owner','rC','direct','[]','[]');
      INSERT INTO personal_memory_fact VALUES
        ('owner','fact','测试词A','AAA','正常段测试词AAA','uA',1000),
        ('owner','fact','测试词C','CCC','正常段测试词CCC','uC',20000);
      INSERT INTO personal_memory_fact_meta VALUES
        ('owner','fact','测试词A','fA','user','owner','',1000,NULL,'','active'),
        ('owner','fact','测试词C','fC','user','owner','',20000,NULL,'','active');
      INSERT INTO memory_item VALUES
        ('miA','owner','event','测试词A是AAA','uA','active',1000),
        ('miC','owner','event','测试词C是CCC','uC','active',20000);
      INSERT INTO growth_event VALUES('gA','owner',1010,'style','讲法','','明确喜欢','explicit_style_feedback','rA','uA');
      INSERT INTO style_pool VALUES('gA','owner','正常段测试词AAA','收到测试词AAA');
      INSERT INTO extraction_log VALUES('exA','owner',1010,1,'uA'),('exC','owner',20010,1,'uC');
    `);
    search.exec(`
      CREATE TABLE personal_tool_result(id INTEGER PRIMARY KEY, account_id TEXT, at INT, tool TEXT, outcome TEXT, source_count INT, turn_ms INT, session_id TEXT, reply_id TEXT, sources_json TEXT);
      CREATE TABLE tasks(id TEXT PRIMARY KEY, dedupe TEXT, subject TEXT, session TEXT, created INT, body TEXT);
      INSERT INTO personal_tool_result VALUES(1,'owner',1010,'search','with_sources',1,50,'room-1','rA','[]'),(2,'owner',20010,'search','with_sources',1,50,'room-1','rC','[]');
      INSERT INTO tasks VALUES('tA','dA','owner','room-1',1005,'{}'),('tC','dC','owner','room-1',1005,'{}'),('unlinked','dU','owner','room-1',1005,'{}');
    `);

    const svc = new TurnDeletionService(dir, 'owner');
    try {
      svc.linkSearchTasks('room-1','rA',['tA']);
      svc.linkSearchTasks('room-1','rC',['tC']);
      conv.exec("INSERT INTO conversation VALUES('uOrphan','owner','room-1','user','旧轮无配对',999,0,0)");
      const old=svc.preview('uOrphan')!;
      assert.equal(old.turn.pairVerified,false);
      assert.deepEqual(old.turn.messageIds,['uOrphan']);
      assert.equal(svc.deleteTurn('uOrphan')?.deleted.messages,1);
      const preview = svc.preview('uA')!;
      assert.ok(preview);
      assert.deepEqual(preview.turn.messageIds.sort(), ['rA', 'uA']);
      assert.equal(preview.derived.facts.length, 1);
      assert.equal(preview.derived.memoryItems.length, 1);
      assert.equal(preview.derived.interests.length, 1);
      assert.equal(preview.derived.growthEvents.length, 1);
      assert.equal(preview.derived.styleExamples.length, 1);
      assert.equal(preview.diagnostics.extractionLogs, 1);
      assert.equal(preview.diagnostics.toolResults, 1);
      assert.equal(preview.diagnostics.searchTasks, 1);
      assert.ok(preview.boundaries.cloudSpeechBoundary.includes('ASR/TTS'));
      assert.equal(preview.boundaries.unverifiedRetention.length, PRIVACY_BOUNDARIES.unverifiedRetention.length);

      const receipt = svc.deleteTurn('uA')!;
      assert.equal(receipt.deleted.messages, 2);
      assert.equal(receipt.deleted.facts, 1);
      assert.equal(receipt.deleted.memoryItems, 1);
      assert.equal(receipt.deleted.interests, 1);
      assert.equal(receipt.deleted.growthEvents, 1);
      assert.equal(receipt.deleted.styleExamples, 1);
      assert.equal(receipt.deleted.extractionLogs, 1);
      assert.equal(receipt.deleted.toolResults, 1);
      assert.equal(receipt.deleted.searchTasks, 1);

      // Verify A is completely gone while C remains intact everywhere!
      assert.deepEqual(conv.prepare('SELECT id FROM conversation ORDER BY id').all().map(r => r.id), ['rC', 'uC']);
      assert.deepEqual(profile.prepare('SELECT topic FROM personal_memory_fact').all().map(r => r.topic), ['测试词C']);
      assert.deepEqual(profile.prepare('SELECT id FROM memory_item').all().map(r => r.id), ['miC']);
      assert.deepEqual(JSON.parse(String(profile.prepare('SELECT interests FROM family_member').get()!.interests)).map((i: {value:string}) => i.value), ['词C']);
      assert.equal(profile.prepare('SELECT COUNT(*) AS n FROM growth_event').get()!.n, 0);
      assert.equal(profile.prepare('SELECT COUNT(*) AS n FROM style_pool').get()!.n, 0);
      assert.deepEqual(profile.prepare('SELECT id FROM extraction_log').all().map(r => r.id), ['exC']);
      assert.deepEqual(search.prepare('SELECT reply_id FROM personal_tool_result').all().map(r => r.reply_id), ['rC']);
      assert.deepEqual(search.prepare('SELECT id FROM tasks').all().map(r => r.id), ['tC','unlinked']);
    } finally {
      svc.close();
    }
  } finally {
    profile.close();
    conv.close();
    search.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
