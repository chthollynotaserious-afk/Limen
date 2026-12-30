import test from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';

test('owner role edits are private, versioned, reversible and scoped to the selected generation and account',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const seen=[],sent=[];
  const open=()=>createDenia({publicPersona:'PUBLIC_ONLY'},(_,s)=>sent.push(s),undefined,{
    identity:{provider:'sample',self:'bot',owner:'owner',peers:['other']},
    chat:async m=>{seen.push(m);return m.at(-1).content==='quiet'?'[SILENT]':'ok';},
  });
  let app=await open();t.after(()=>app.close());
  const ask=async text=>{await app.receive(text);return sent.at(-1);};
  const first='/role save 夏天 栀子花\n## 风格 〔一代〕\nV1_ONLY\n## 节奏 [v2]\nV2_ONLY';
  assert.match(await ask(first),/已更新/);
  await ask('/role use 夏天');
  await ask('测试');
  assert.match(seen.at(-1)[0].content,/V2_ONLY/);
  assert.doesNotMatch(seen.at(-1)[0].content,/V1_ONLY/);
  await app.receive('路人','guest1','private:other');
  assert.equal(seen.at(-1)[0].content,'PUBLIC_ONLY');
  assert.doesNotMatch(JSON.stringify(seen.at(-1)),/栀子花/);
  await ask('/role save 夏天 修改版');
  await ask('/role rollback 夏天');
  await ask('/mode reserved');
  await app.close();app=await open();
  await ask('继续');
  assert.match(seen.at(-1)[0].content,/V1_ONLY/);
  assert.doesNotMatch(seen.at(-1)[0].content,/V2_ONLY|修改版/);
  const old=sent.length;
  await ask('quiet');
  assert.equal(sent.length,old);
  await ask('/forget');
  assert.equal(await ask('/role list'),'* default');
  assert.equal(await ask('/mode'),'reserved2');
  assert.match(await ask('/role save test secret=do-not-copy'),/用法/);
});
