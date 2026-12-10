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
test('数字必须属于问到的部件、方向和操作，引用保留原页原文',()=>{
  const docs=new PersonalDocuments();
  const version='d'.repeat(64);
  const pages=[
    '请长按复位键 3 秒。',
    '输入参数\r\n  电压：5 V。\r\n输出参数\r\n  电压：12 V。',
    '输出电压未给出，而外接传感器的输入电压为 8 V。',
    '双击配网键需 2 秒。',
    '风扇输入电流为 2 A，风扇输出电压为 24 V。',
    '读卡器输入和输出电压均为 9 V。',
    '输入参数\n电压未标注。\n输出参数\n电压为 99 V。',
  ];
  docs.set('r',{name:'说明书.pdf',version,pages});
  const ask=(q:string)=>docs.answer('r','这份说明书里'+q+'？')!;
  function cites(q:string,page:number,quote:string){
    assert.deepEqual(ask(q).citation,{version,page,quote},q);
    assert.ok(pages[page-1].includes(quote));
  }
  function absent(q:string){
    const answer=ask(q);
    assert.equal(answer.citation,undefined,q);
    assert.match(answer.text,/没有查到/,q);
  }
  absent('配网键要长按几秒');
  absent('主机输入电压是多少');
  absent('外接传感器输出电压是多少');
  absent('风扇输入电压是多少');
  absent('风扇输出电流是多少');
  cites('复位键要按几秒',1,pages[0]);
  cites('配网键双击几秒',4,pages[3]);
  cites('外接传感器的输入电压是多少',3,'外接传感器的输入电压为 8 V。');
  cites('风扇输入电流是多少',5,'风扇输入电流为 2 A');
  cites('风扇输出电压是多少',5,'风扇输出电压为 24 V。');
  for(const direction of ['输入','输出'])cites('读卡器'+direction+'电压是多少',6,pages[5]);

  docs.set('r',{name:'说明书.pdf',version,pages:[pages[1]]});
  for(const [direction,value] of [['输入','5'],['输出','12']]){
    const quote=direction+'参数\r\n  电压：'+value+' V。';
    assert.deepEqual(ask(direction+'电压是多少').citation,{version,page:1,quote});
  }
  docs.set('r',{name:'说明书.pdf',version,pages:[pages[6]]});
  absent('输入电压是多少');
});

test('同一数值范围、指定页与前置操作可引用，括号内的其他对象不能提供数值',()=>{
  const docs=new PersonalDocuments();
  const version='e'.repeat(64);
  const pages=[
    '输入电压为 5 V 至 12 V。\n按住复位键，持续 8 秒。',
    '输入电压为 24 V。\n输出电压：48 V。',
    '风扇输入电压未标注（输出电压为 12 V）。',
    '复位键只支持短按（配网键长按 3 秒即可）。'
  ];
  docs.set('r',{version,pages,name:'说明书.pdf'});
  function cite(q:string,page:number,quote:string){
    assert.deepEqual(docs.answer('r',q)?.citation,{version,page,quote},q);
    assert.ok(pages[page-1].includes(quote));
  }
  cite('说明书第 1 页的输入电压是多少？',1,'输入电压为 5 V 至 12 V。');
  cite('说明书第二页的输出电压是多少？',2,'输出电压：48 V。');
  cite('说明书第1页，复位键要按几秒？',1,'按住复位键，持续 8 秒。');
  cite('说明书第4页，配网键长按几秒？',4,'配网键长按 3 秒即可');
  for(const q of ['说明书第1页的输出电压是多少？','说明书第3页的风扇输入电压是多少？','说明书第4页，复位键长按几秒？']){
    const result=docs.answer('r',q)!;
    assert.equal(result.citation,undefined,q);
    assert.match(result.text,/没有查到/,q);
  }
});
