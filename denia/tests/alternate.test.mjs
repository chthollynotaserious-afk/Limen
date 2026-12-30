import test from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';

test('a secondary account is recognized only in an approved private chat with its own public history and no owner rights',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const main='private:10001',peer='private:20002',room='group:20002';
  const identity={owner:'10001',self:'30003',provider:'fixture',peers:['20002','40004'],groups:['20002']};
  const prompts=[],sends=[];
  const start=()=>createDenia({pluginCommands:true,persona:'不公开的基准角色',publicPersona:'公开资料',
    plugins:{social:{enabled:true,targets:[peer,room],mode:'normal'}}},(key,text)=>sends.push([key,text]),undefined,
    {identity,chat:async messages=>{prompts.push(JSON.stringify(messages));return '你好';}});
  let app=await start();
  t.after(()=>app.close());
  const run=async(text,confirm=true)=>(await app.owner.command(text,{confirm})).reply;
  await run('/remember 内部记录');
  await assert.rejects(run('/授权小号 20002',false),/CONFIRM_REQUIRED/);
  for (const id of ['10001','30003','40004','50005','20002 30003']) assert.match(await run('/授权小号 '+id),/仅可标记/);
  assert.match(await run('/alt add 40004'),/\/alt list .*私聊账号/);
  await app.receive('/授权小号 20002','grant',main);
  assert.match(sends.at(-1)[1],/已标记主人其他账号/);
  assert.match(await run('/小号',false),/20002/);
  await app.close();app=await start();
  const n=sends.length;
  await app.receive('/memory','private-cmd',peer);
  await app.receive('/alt add 40004','peer-grant',peer);
  assert.equal(sends.length,n);
  await app.receive('你好','hello1',peer);
  assert.match(prompts.at(-1),/另一账号/);
  assert.doesNotMatch(prompts.at(-1),/内部记录|不公开的基准角色|20002/);
  await app.receive('你好','hello2',room,[],{userId:'20002',mentioned:true,addressed:true});
  assert.equal(sends.at(-1)[0],room);
  assert.doesNotMatch(prompts.at(-1),/另一账号|内部记录|不公开的基准角色/);
  assert.match(await run('/取消小号 20002'),/已取消标记/);
  await app.receive('晚安','hello3',peer);
  assert.equal(sends.at(-1)[0],peer);
  assert.doesNotMatch(prompts.at(-1),/另一账号/);
  await run('/alt add 20002');
  await run('/social forget '+peer);
  assert.match(await run('/alt list',false),/未标记/);
});
