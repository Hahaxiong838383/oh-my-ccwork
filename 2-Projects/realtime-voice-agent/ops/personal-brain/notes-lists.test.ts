import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {PersonalListsStore, PersonalNotesStore} from './notes-lists.ts';

test('scenario 21: dictated draft flags uncertain amount/person, edit+save readable across rooms without mutating preferences, cancel writes zero notes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notes-lists-21-'));
  const db = new DatabaseSync(join(dir, 'profile.sqlite'));
  db.exec(`CREATE TABLE personal_memory_fact(account_id TEXT,kind TEXT,topic TEXT,value TEXT,source_quote TEXT,source_msg_id TEXT,updated_at INT);
    CREATE TABLE memory_item(id TEXT PRIMARY KEY,account_id TEXT,type TEXT,content TEXT);`);
  const notes = new PersonalNotesStore(dir, 'owner');
  try {
    const dictated = '明天交房租大概三千块左右；周五联系姓张的那个经理；周末去买打印纸';
    const preview = notes.handleVoice('room-a', '把我刚才那段整理成三条备忘，只是备忘，别算成我的偏好', true, [{role: 'user', content: dictated}])!;
    assert.ok(preview.draftId);
    assert.match(preview.text, /3条备忘草稿/);
    assert.match(preview.text, /待确认.*大概三千块左右/);
    assert.match(preview.text, /待确认.*姓张的那个经理/);
    // Draft is NOT yet in saved notes!
    assert.equal(notes.listNotes().length, 0);
    assert.equal(notes.listDrafts('draft').length, 1);

    // Edit item 1 to confirm the amount, then save
    const edited = notes.handleVoice('room-a', '把第一条改成明天交房租3200元', true, [])!;
    assert.match(edited.text, /3200元/);
    const saved = notes.handleVoice('room-a', '保存笔记', true, [])!;
    assert.ok(saved.noteId);
    assert.match(saved.text, /不会计入你的长期偏好/);

    // Read back from a brand-new room (换通)
    const crossRoom = notes.handleVoice('room-b', '读一下我的备忘', true, [])!;
    assert.match(crossRoom.text, /3200元/);
    assert.match(crossRoom.text, /买打印纸/);
    // Original quote preserved & long-term memory tables untouched
    assert.equal(notes.listNotes()[0].sourceQuote, dictated);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM personal_memory_fact').get()!.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_item').get()!.n, 0);

    // Second draft -> cancel -> searching cancelled topic returns 0, previous note still exists
    const draft2 = notes.handleVoice('room-c', '整理成两条备忘：报销高铁票大概五百块左右；给李老师发邮件', true, [])!;
    assert.ok(draft2.draftId);
    const cancelled = notes.handleVoice('room-c', '取消保存', true, [])!;
    assert.match(cancelled.text, /已取消/);
    assert.equal(notes.listNotes('高铁票').length, 0);
    assert.equal(notes.listNotes().length, 1);
    assert.match(notes.listNotes()[0].items[0].text, /3200元/);
  } finally {
    notes.close();
    db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('scenario 22: duplicate-name list disambiguation with zero premature writes, add/replace/add/targeted-undo, and requestId idempotency', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notes-lists-22-'));
  const lists = new PersonalListsStore(dir, 'owner');
  try {
    // 1. Create two duplicate-named test lists
    const l1 = lists.createList('测试单').list;
    const l2 = lists.createList('测试单').list;
    assert.notEqual(l1.id, l2.id);
    assert.equal(lists.listAll().length, 2);

    // 2. Try writing before selecting -> clarifies, ZERO writes to either list!
    const ambig = lists.handleVoice('room-1', '测试单加牛奶和鸡蛋', true)!;
    assert.match(ambig.text, /2份同名清单/);
    assert.equal(lists.getList(l1.id)!.items.length, 0);
    assert.equal(lists.getList(l2.id)!.items.length, 0);

    // 3. Select first list -> deferred add executes on list 1 only
    const sel = lists.handleVoice('room-1', '选第一份', true)!;
    assert.match(sel.text, /牛奶、鸡蛋/);
    assert.deepEqual(lists.getList(l1.id)!.items.map(i => i.text), ['牛奶', '鸡蛋']);
    assert.deepEqual(lists.getList(l2.id)!.items.map(i => i.text), []);

    // 4. Replace 鸡蛋 with 豆腐, then add 苹果 (with requestId)
    const rep = lists.handleVoice('room-1', '把鸡蛋换成豆腐', true, 'req-rep-1')!;
    assert.match(rep.text, /鸡蛋换成豆腐/);
    assert.deepEqual(lists.getList(l1.id)!.items.map(i => i.text), ['牛奶', '豆腐']);

    const addApple1 = lists.handleVoice('room-1', '另加苹果', true, 'req-apple-1')!;
    assert.match(addApple1.text, /苹果/);
    // Simulate duplicate delivery of the exact same “加苹果” request -> still only ONE 苹果!
    const addApple2 = lists.handleVoice('room-1', '另加苹果', true, 'req-apple-1')!;
    assert.equal(addApple2.text, addApple1.text);
    assert.deepEqual(lists.getList(l1.id)!.items.map(i => i.text), ['牛奶', '豆腐', '苹果']);

    // 5. Targeted undo: “撤销鸡蛋改豆腐那一步” -> restores ONLY 鸡蛋, keeps 牛奶 & 苹果, list 2 untouched!
    const undo = lists.handleVoice('room-1', '撤销鸡蛋改豆腐那一步', true)!;
    assert.match(undo.text, /恢复为鸡蛋/);
    assert.deepEqual(lists.getList(l1.id)!.items.map(i => i.text), ['牛奶', '鸡蛋', '苹果']);
    assert.deepEqual(lists.getList(l2.id)!.items.map(i => i.text), []);
  } finally {
    lists.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
