import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {temporaryHome,localServer} from './fixture.mjs';
import {usageLedger} from '../src/runtime/inference.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';
import {operationJournal} from '../src/runtime/audit.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');

test('usage details distinguish receipts, estimates and interrupted reservations; presentation reset never replenishes the cap',async t=>{
  const {base,calls}=await localServer(t,({data})=>({choices:[{message:{content:'只用于本机的回复'}}],
    ...data.messages.at(-1).content==='第一段敏感内容'&&{usage:{total_tokens:19,prompt_tokens:12,completion_tokens:7}}}));
  const config={model:{name:'sample',endpoint:base+'/test',dailyCalls:2,maxTokens:8}};
  const start=()=>createDenia(config,()=>{});
  let app=await start();t.after(()=>app.close());
  await app.receive('第一段敏感内容');
  await app.respond('第二段敏感内容',{surface:'web'});
  const get=kind=>app.reads['/api/tokens/'+kind]();
  const summary=get('summary'),recent=get('recent');
  assert.equal(summary.requests,2);
  assert.equal(summary.successes,2);
  assert.equal(summary.estimated,1);
  assert.equal(recent[0].purpose,'web');
  assert.equal(recent[0].estimated,1);
  assert.equal(recent[1].inputTokens,12);
  assert.equal(recent[1].outputTokens,7);
  assert.equal(recent[1].tokens,19);
  assert.equal(get('series')[0].tokens,summary.tokens);
  assert.equal(get('daily').length,2);
  assert.equal(get('turns').length,2);
  assert.doesNotMatch(JSON.stringify(recent),/敏感内容|本机的回复|127\.0\.0\.1/);
  assert.throws(()=>app.owner.view('usage',{kind:'summary',limit:-1}),/BAD_REQUEST/);
  await app.close();app=await start();
  assert.equal(get('summary').requests,2);
  assert.deepEqual(await app.owner.change('reset-usage',{}),{cleared:2,budgetPreserved:true});
  assert.equal(get('summary').requests,0);
  assert.equal(get('summary').budget.reduce((s,r)=>s+r.requests,0),2);
  await assert.rejects(app.receive('第三段'),/MODEL_BUDGET/);
  assert.equal(calls.length,2);

  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const ledger=usageLedger(db);
  ledger.begin('2026-03-04','local','web',20,100,100,3);
  assert.equal(ledger.reset(),0);
  const next=usageLedger(db);
  assert.equal(next.report('recent')[0].status,'interrupted');
  assert.equal(next.snapshot('2026-03-04')[0].reserved,20);
  assert.throws(()=>next.begin('2026-03-04','local','web',95,100,100,3),/BUDGET/);
});

test('bounded audit includes only operation metadata and is isolated by owner and cleared on forget',async t=>{
  const app=await createDenia({pluginCommands:true,plugins:{tasks:{enabled:true}}},()=>{},()=>{},
    {identity:{provider:'test-journal',self:'bot',owner:'user'}});
  const client=mcpServer(app,{scopes:['activity'],ownerData:true,proposals:true});
  t.after(async()=>{client.close();await app.close();});
  await app.receive('/task add 原始用户请求');
  await assert.rejects(app.owner.command('/task add 不可执行'),/CONFIRM_REQUIRED/);
  const response=await client.handle({method:'tools/call',id:1,jsonrpc:'2.0',
    params:{name:'denia_task_add',arguments:{title:'私有文件名.md'}}});
  const id=JSON.parse(response.result.content[0].text).id;
  const rows=app.owner.view('audit');
  assert.equal(rows[0].operation,'denia_task_add');
  assert.equal(rows[0].outcome,'proposal');
  assert.equal(rows[1].outcome,'denied');
  assert.equal(rows.at(-1).source,'text');
  assert.doesNotMatch(JSON.stringify(rows),new RegExp('私有文件名|原始用户|不可执行|'+id));
  assert.equal(app.reads['/api/socialV2/tool-log']().length,1);
  await app.owner.change('clear-tools',{});
  assert.equal(app.reads['/api/owner-audit']().length,2);
  await app.receive('/forget');
  assert.deepEqual(app.owner.view('audit'),[]);

  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const audit=operationJournal(db);
  for (let i=0;i<530;i++) audit.note('main','mcp','qq_status','returned',8);
  assert.equal(audit.list('main',{limit:500}).length,500);
  assert.equal(audit.list('main',{limit:500}).at(-1).seq,31);
  assert.deepEqual(audit.list('other'),[]);
});

test('model quotas cover all users, but receipts, per-purpose counters and resets are isolated',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const day='2026-12-05';
  const a=usageLedger(db,'room-a');
  a.begin(day,'fast','voice',100,200,200,2)(true,90,100);
  const b=usageLedger(db,'room-b');
  for (const name of ['daily','series','recent','turns']) assert.deepEqual(b.report(name,{day}),[]);
  assert.equal(b.report('summary',{day}).requests,0);
  assert.deepEqual(b.snapshot(day),[]);
  assert.equal(b.reset(),0);
  assert.throws(()=>b.begin(day,'fast','web',120,200,200,2),/BUDGET/);
  b.begin(day,'fast','web',100,200,200,2)(true,88,80);
  assert.equal(b.snapshot(day)[0].tokens,88);
  assert.equal(a.snapshot(day)[0].tokens,90);
  assert.equal(a.reset(),1);
  assert.equal(b.report('recent').length,1);
  assert.equal(b.report('recent')[0].scope,undefined);
  assert.throws(()=>a.begin(day,'fast','tools',1,200,200,2),/BUDGET/);
});

test('migration of unattributed historical receipts keeps charges without assuming an owner',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE inference_usage(day,provider,purpose,requests,successes,failures,reserved,tokens,elapsed);
    INSERT INTO inference_usage VALUES('2026-12-05','old','agent',1,1,0,0,71,11);
    CREATE TABLE inference_requests(seq INTEGER PRIMARY KEY,at,day,provider,purpose,status,tokens,elapsed,
      estimated,inputTokens,outputTokens);
    INSERT INTO inference_requests VALUES (1,1,'2026-12-05','old','agent','success',71,11,0,21,50);`);
  const after=usageLedger(db,'fresh');
  assert.deepEqual(after.report('recent'),[]);
  assert.throws(()=>after.begin('2026-12-05','old','web',30,100,100,2),/BUDGET/);
  const reopened=usageLedger(db,'fresh');
  reopened.begin('2026-12-05','old','web',20,100,100,2)(true,18,100);
  assert.equal(reopened.report('recent').length,1);
});
