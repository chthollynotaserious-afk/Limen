import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

test('scoped owner threads span authenticated transports but keep guest and uncertain replies out',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-threads-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  process.env.DENIA_HOME=home;
  const {createDenia}=await import('../src/core.mjs');
  const responses=[],logs=[];
  const open=()=>createDenia({},(_,s)=>{if(s.includes('not-delivered')) throw Error('uncertain');responses.push(s);},undefined,{
    identity:{provider:'foo',owner:'a',self:'b',peers:['c']},
    chat:async messages=>{logs.push(messages);return 'answer '+messages.at(-1).content;}});
  let app=await open();
  t.after(()=>app.close());
  const history=()=>app.reads['/api/standalone/timeline']();
  await app.receive('蓝色帆船是我画的','1');
  await assert.rejects(app.receive('蓝色帆船 not-delivered','2'),/uncertain/);
  await app.receive('蓝色帆船 guest-only','3','private:c');
  await app.receive('/session new 随笔');
  assert.deepEqual(history(),[]);
  await app.respond('蓝色帆船',{surface:'web',requestId:'1'});
  assert.match(JSON.stringify(logs.at(-1)),/我画的/);
  assert.doesNotMatch(JSON.stringify(logs.at(-1)),/not-delivered|guest-only/);
  await app.respond('继续',{surface:'voice',requestId:'1'});
  assert.deepEqual(history().map(x=>x.surface),['web','voice']);
  await assert.rejects(app.respond('继续',{surface:'web',requestId:'1'}),/DUPLICATE_EVENT/);
  await assert.rejects(app.respond('xxx',{surface:'qq'}),/INLINE_DENIED/);
  await app.close();app=await open();
  assert.equal(history()[0].thread,'随笔');
  await app.receive('/session switch main');
  await app.receive('/session archive 随笔');
  assert.equal(history().length,1);
  await app.receive('/forget');
  assert.deepEqual(history(),[]);
  assert.equal(app.reads['/api/standalone/sessions']().items.length,1);
});
