import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';
temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');

test('rename follows the active role, protects revisions and preserves mode-filtered Unicode budgets',async t=>{
  const app=await createDenia({},()=>{});
  t.after(()=>app.close());
  const {view,change,command}=app.owner;
  const body='## [v2] 正文\n'+'🌻'.repeat(1100)+'\n## [v1] 限定\n仅一代';
  const update=(action,name,body,revision)=>change('role',{action,name,body,revision});
  const first=await update('save','小夏',body,0);
  await update('save','春天','别的卡',0);
  await update('use','小夏');
  for (const [name,revision] of [['春天',1],['default',1],['无效',0]]) {
    await assert.rejects(update('rename','小夏',name,revision),/UPDATE_REJECTED/);
    assert.equal(view('role').active,'小夏');
  }
  const current=await update('rename','小夏','夏天',first.revision);
  assert.equal(current.active,'夏天');
  assert.equal(current.revision,first.revision+1);
  assert.equal(current.body,body);
  assert.ok(!current.items.includes('小夏'));
  await assert.rejects(update('limit',10),/UPDATE_REJECTED/);
  const clipped=await update('limit',1000,null,6000);
  assert.equal(clipped.truncated,true);
  assert.equal(Array.from(clipped.prompt).length,1000);
  assert.ok(clipped.prompt.endsWith('🌻'));
  await assert.rejects(update('limit',1500,null,6000),/UPDATE_REJECTED/);
  await command('/mode chat',{confirm:true});
  assert.match(view('role').prompt,/仅一代/);
  assert.doesNotMatch(view('role').prompt,/🌻/);
  await command('/forget',{confirm:true});
  assert.equal(view('role').maxInjectChars,6000);
});

test('prompt backups are versioned separately per mode and apply to the next owner turn only',async t=>{
  const messages=[];
  const open=()=>createDenia({publicPersona:'公开'},()=>{},()=>{},{
    identity:{provider:'fixture',self:'bot',owner:'preset',peers:['peer']},
    chat:async input=>{messages.push(input[0].content);return '好。';},
  });
  let app=await open();t.after(()=>app.close());
  const update=(action,revision,body,restore)=>app.owner.change('preset',{mode:'reserved2',action,revision,body,restore});
  assert.equal((await update('save',0,'轻声说话')).revision,1);
  assert.equal((await update('save',1,'轻声说话\n')).revision,1);
  await assert.rejects(update('save',1,'password=hunter2'),/UPDATE_REJECTED/);
  await assert.rejects(update('save',0,'过期'),/UPDATE_REJECTED/);
  for (let n=1;n<13;n++) await update('save',n,'第'+n+'版');
  await assert.rejects(update('restore',13,'',1),/UPDATE_REJECTED/);
  const before=app.owner.view('preset');
  assert.equal(before.backups.length,10);
  assert.equal((await update('restore',13,'',6)).body,'第5版');
  await app.close();app=await open();
  await app.receive('主人');
  assert.match(messages.at(-1),/第5版/);
  await app.receive('路人','other','private:peer');
  assert.equal(messages.at(-1),'公开');
  assert.equal((await update('restore',14,'',0)).body,'');
  await app.receive('/preset save chat 新风格');
  await app.receive('/mode chat');
  await app.receive('你好');
  assert.match(messages.at(-1),/新风格/);
  await app.receive('/forget');
  assert.equal(app.owner.view('preset',{mode:'chat'}).revision,0);
  assert.deepEqual(app.owner.view('preset').backups,[]);
});
