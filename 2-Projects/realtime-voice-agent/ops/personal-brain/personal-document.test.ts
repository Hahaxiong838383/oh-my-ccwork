import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readSelectedPdf,PersonalDocuments} from './personal-document.ts';

test('同名说明书按版本和页定位，清除、换房和无文字不会回放旧证据',()=>{
  let now=100_000;
  const docs=new PersonalDocuments(()=>now);
  const sample=(v:string,n:number,s:string)=>readSelectedPdf({name:'说明书.pdf',version:v.repeat(64),pages:[...Array(n-1).fill('封面'),s]})!;
  const a=sample('a',2,'请长按复位键 3 秒。');
  const b=sample('b',5,'请长按复位键 8 秒。');
  assert.ok(docs.set('r',b));
  assert.deepEqual(docs.answer('r','这份说明书要长按多久？')?.citation,{version:b.version,page:5,quote:b.pages[4]});
  assert.match(docs.answer('r','那电压是多少？')!.text,/没有查到/);
  assert.equal(docs.answer('r','北京天气怎么样？'),undefined);
  assert.match(docs.answer('different','说明书上写的复位时间？')!.text,/没有选中/);
  docs.set('r',a);
  assert.equal(docs.answer('r','复位键按几秒？')?.citation?.page,2);
  assert.match(docs.answer('r','说明书怎么复位？')!.text,/3 秒/);
  assert.equal(docs.answer('r','取消选择文档')?.cleared,true);
  assert.match(docs.answer('r','说明书怎么复位？')!.text,/没有选中/);
  docs.set('r',sample('a',1,''));
  assert.match(docs.answer('r','根据说明书，怎么用？')!.text,/扫描件/);
  now+=31*60_000;
  assert.match(docs.answer('r','说明书怎么用？')!.text,/没有选中/);
});
test('多个时长不混答，指定操作才引用，超大输入被拒',()=>{
  const docs=new PersonalDocuments();
  docs.set('r',{version:'c'.repeat(64),name:'a.pdf',pages:['消毒需要 60 秒。','启动需要 12 秒。']});
  assert.match(docs.answer('r','说明书里要多久？')!.text,/几段/);
  assert.match(docs.answer('r','启动需要几秒？')!.text,/12 秒/);
  assert.equal(readSelectedPdf({version:'c'.repeat(64),name:'a.pdf',pages:['一'.repeat(90000)]}),undefined);
});
