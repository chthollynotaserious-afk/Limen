import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

test('only a reviewed owner dream fact becomes context, impressions and other rooms stay out',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-review-'));
  process.env.DENIA_HOME=home;
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const {createDenia}=await import('../src/core.mjs');
  const prompts=[],replies=[];
  const open=()=>createDenia({evolution:true,life:false,pluginCommands:true,
    plugins:{'diary-dream':{enabled:true}}},(_,s)=>replies.push(s),undefined,{
      identity:{provider:'fixture',owner:'10001',self:'20002',peers:['30003']},
      chat:async x=>{prompts.push(JSON.stringify(x));return '嗯嗯。';}});
  let app=await open();t.after(()=>app.close());
  const dir=path.join(home,'state/dream');
  fs.mkdirSync(dir,{recursive:true});
  const cycleDate='2026-12-04';
  const candidates=[
    {id:'first',kind:'fact',summary:'主人每周末给窗边的仙人掌浇水'},
    {id:'other',kind:'fact',summary:'群内的私密讨论',conversationKey:'group:22'},
    {id:'second',kind:'impression',summary:'我梦见月亮变成紫色'},
    {id:'no',kind:'fact',summary:'主人喜欢银色鞋带'},
  ].map(x=>({status:'pending',sourceDate:cycleDate,ownerExplicit:true,...x}));
  fs.writeFileSync(path.join(dir,'candidates-'+cycleDate+'.json'),JSON.stringify({cycleDate,candidates}));
  await app.receive('下午好');
  assert.doesNotMatch(prompts.at(-1),/仙人掌/);
  await app.receive('/dream');
  assert.match(replies.at(-1),/仙人掌/);
  assert.doesNotMatch(replies.at(-1),/群内/);
  await app.receive('/dream approve first');
  assert.equal(replies.at(-1),'已确认。');
  await app.receive('/dream approve second');
  assert.equal(replies.at(-1),'已确认。');
  await app.receive('/dream reject no');
  assert.equal(replies.at(-1),'已拒绝。');
  await app.close();app=await open();
  await app.receive('今天如何');
  assert.match(prompts.at(-1),/仙人掌/);
  assert.doesNotMatch(prompts.at(-1),/月亮|群内|银色鞋带/);
  await app.receive('下午好','peer','private:30003');
  assert.doesNotMatch(prompts.at(-1),/仙人掌/);
  await app.receive('/forget');
  await app.receive('下午好');
  assert.doesNotMatch(prompts.at(-1),/仙人掌/);
});
