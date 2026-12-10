import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test, {after} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const stage = mkdtempSync(join(tmpdir(), 'story-feedback-test-'));
after(() => rmSync(stage, {recursive: true, force: true}));
writeFileSync(join(stage, 'package.json'), '{"type":"module"}\n');
copyFileSync(join(here, 'story-feedback.ts'), join(stage, 'story-feedback.ts'));
execFileSync('python3', [join(here, 'stage.py'), join(here, '../../../P003GameDemo20260513/apps/server/src'), join(stage, 'p003')]);
const dataDir = mkdtempSync(join(stage, 'db-'));
process.env.PROFILE_DB_PATH = join(dataDir, 'profile.sqlite');
process.env.CONVERSATION_DB_PATH = join(dataDir, 'conversations.sqlite');

test('scenario 10: multi-dimension feedback separates style approval from content disagreement and keeps cross-room isolation', async () => {
  const {parseReplyFeedback, replyFeedbackAcknowledgement, isReplyFeedback, PersonalStoryFeedback} =
    await import(pathToFileURL(join(stage, 'story-feedback.ts')).href);
  const {conversationStore} = await import(pathToFileURL(join(stage, 'p003/conversation-store.ts')).href);
  await import(pathToFileURL(join(stage, 'p003/style-pool-store.ts')).href);

  // Parser checks
  assert.deepEqual(parseReplyFeedback('这种讲法我喜欢，内容我不同意'), {deliveryApproval: 'style', contentStance: 'disagree'});
  assert.deepEqual(parseReplyFeedback('这种讲法我喜欢，但观点我不认同。'), {deliveryApproval: 'style', contentStance: 'disagree'});
  assert.deepEqual(parseReplyFeedback('内容本身我不同意'), {contentStance: 'disagree'});
  assert.equal(isReplyFeedback('这种讲法我喜欢，内容我不同意'), true);
  assert.match(replyFeedbackAcknowledgement('这种讲法我喜欢，内容我不同意')!, /喜欢这种讲法.*不同意/);
  assert.equal(parseReplyFeedback('今天真开心，我中奖啦！'), undefined);
  assert.equal(parseReplyFeedback('我朋友喜欢这个故事'), undefined);

  const fb = new PersonalStoryFeedback(dataDir);
  const db = new DatabaseSync(join(dataDir, 'profile.sqlite'));
  try {
    // Room A tells a story; Room B celebrates -> 0 growth events.
    const [qA, rA] = conversationStore.addTurn({account_id: 'owner', session_id: 'room-a', memory_excluded: false}, '请给我讲个故事', '从前有一只小狐狸在月光下种花。', true);
    const [qB] = conversationStore.addTurn({account_id: 'owner', session_id: 'room-b', memory_excluded: false}, '哈哈太开心了，今天升职啦', '恭喜你！', true);
    fb.record('owner', qA, rA, qB);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM growth_event WHERE account_id=?').get('owner')?.n, 0);

    // Room A immediately receives “这种讲法我喜欢，内容我不同意”
    const [fbTurn] = conversationStore.addTurn({account_id: 'owner', session_id: 'room-a', memory_excluded: true}, '这种讲法我喜欢，内容我不同意', '明白了。', false);
    fb.record('owner', qA, rA, fbTurn);
    // Re-delivery of same feedback does not duplicate
    fb.record('owner', qA, rA, fbTurn);

    const events = db.prepare('SELECT rule,module,dimension,to_val,reply_msg_id,feedback_msg_id FROM growth_event WHERE account_id=? ORDER BY rowid').all('owner');
    assert.equal(events.length, 2);
    assert.deepEqual(events.map(e => [e.rule, e.dimension, e.to_val, e.reply_msg_id, e.feedback_msg_id]), [
      ['explicit_style_feedback', '讲法', '明确喜欢', rA.id, fbTurn.id],
      ['explicit_content_disagreement', '内容观点', '不同意内容', rA.id, fbTurn.id],
    ]);
    // Exactly 1 style_pool preference linked to that story; storytelling trait was NOT bumped; content was NOT saved as agreement.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM style_pool WHERE account_id=?').get('owner')?.n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM growth_event WHERE account_id=? AND rule='explicit_story_feedback'").get('owner')?.n, 0);
  } finally {
    db.close();
  }
});
