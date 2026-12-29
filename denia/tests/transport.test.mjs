import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('a stopped proactive delivery keeps an unknown receipt across restart and does not retry',
    {timeout:4000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'denia-receipt-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  process.env.DENIA_HOME=root;
  fs.mkdirSync(path.join(root,'state'));
  const {openRoutines}=await import('../src/routines.mjs');
  const arrived=Promise.withResolvers();
  const pending=Promise.withResolvers();
  const at=Date.parse('2026-12-03T14:30Z');
  let sends=0;
  const open=()=>openRoutines({
    owner:'10001',flags:{social:true,ownerDelivery:true},now:()=>at,
    history:()=>[{conversationKey:'private:10001',peerId:'10001',kind:'private',isOwner:true,
      ts:at-4000000,messageId:'hello',text:'今天在家画了一朵小花'}],
    snapshot:()=>({activity:'rest'}),blocked:()=>false,vetoed:()=>false,generate:async()=>'你好呀',
    deliver:()=>{sends++;arrived.resolve();return pending.promise;},
  });
  let runtime=open();
  assert.equal(runtime.enable(true),true);
  const tick=runtime.tick();
  await arrived.promise;
  await runtime.close();
  await tick;
  pending.resolve();
  runtime=open();
  try {
    assert.equal(runtime.status()[0].state,'unknown');
    assert.equal(runtime.enable(true),true);
    await runtime.tick();
    assert.equal(sends,1);
  } finally {await runtime.close();}
});
