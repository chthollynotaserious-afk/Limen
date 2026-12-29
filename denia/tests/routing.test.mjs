import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {modelRouter,usageLedger} from '../src/runtime/inference.mjs';

const home=temporaryHome({after});

test('routes guests separately and honors deadline, persistent reservations, provider cooling and cancellation',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let clock=1700000000000;
  const {base,calls}=await localServer(t,(item,res)=>{
    if (item.url==='/bad') {res.writeHead(503);res.end();return;}
    return {choices:[{message:{content:item.url}}],usage:{total_tokens:13}};
  });
  const settings={providers:['bad','local','guest'].map(id=>({id,name:id,endpoint:base+'/'+id,dailyCalls:2})),
    routes:{owner:['bad','local'],guest:['guest']},failuresBeforeCooldown:1,cooldownMs:5000,dailyTokens:9000};
  const ledger=usageLedger(db);
  const router=modelRouter(settings,ledger,{now:()=>clock});
  assert.equal(await router.chat([]),'/local');
  assert.equal(await router.chat([]),'/local');
  assert.equal(calls.filter(c=>c.url==='/bad').length,1);
  assert.equal(await router.chat([],{purpose:'guest'}),'/guest');
  assert.equal(router.status().usage.find(r=>r.provider==='local').tokens,26);
  const controller=new AbortController();
  controller.abort(Error('cancelled'));
  await assert.rejects(router.chat([],{signal:controller.signal}),/cancelled/);
  assert.equal(calls.length,4);
  clock+=6000;
  await assert.rejects(router.chat([]),/BUDGET/);
  assert.equal(calls.length,5);
  const fresh=modelRouter(settings,ledger,{now:()=>clock});
  await assert.rejects(fresh.chat([]),/BUDGET/);
  clock+=86400000;
  assert.equal(await fresh.chat([]),'/local');
  const day=fresh.status().day;
  ledger.begin(day,'reserved','owner',10000,20000,20000,3);
  await assert.rejects(fresh.chat([],{purpose:'guest'}),/BUDGET/);
  assert.throws(()=>modelRouter({...settings,routes:{owner:['missing']}},ledger),/MODEL_ROUTE/);
});

test('training records only explicitly authorized confirmed owner turns and submits a local job once',async t=>{
  const {createDenia}=await import('../src/core.mjs');
  const {base,calls}=await localServer(t,({data})=>({ok:true,id:data.id}));
  const sent=[];
  const app=await createDenia({pluginCommands:true,plugins:{'train-pipeline':{enabled:true,collectOwner:true,trainer:{endpoint:base+'/train'}}}},
    (_,s)=>sent.push(s),undefined,{identity:{provider:'demo',owner:'user',self:'bot',peers:['other']},chat:async()=> '今天要记得散步。'});
  t.after(()=>app.close());
  await app.receive('未授权的历史');
  await app.receive('/train collect on');
  await app.receive('其他人说话','remote','private:other');
  await app.receive('我的手机号 123456789');
  await app.respond('跨端不采集',{surface:'voice'});
  await app.receive('出去走走吧');
  assert.equal(app.host.getStatusHook('training').samples,1);
  await app.receive('/train export');
  assert.match(sent.at(-1),/训练 1 条/);
  await app.receive('/train run job-1 owner');
  assert.match(sent.at(-1),/已接收/);
  await app.receive('/train run job-1 owner');
  assert.equal(calls.length,1);
  const file=path.join(calls[0].data.queueDir,'train.jsonl');
  const text=fs.readFileSync(file,'utf8');
  assert.match(text,/出去走走/);
  assert.doesNotMatch(text,/未授权|其他人|手机号|跨端/);
  await app.receive('/forget');
  assert.equal(fs.existsSync(file),false);
  assert.equal(app.host.getStatusHook('training').collecting,false);
});

test('owned model subprocess starts on a private socket, verifies staged artifacts, survives a rejected switch and rolls back',
  {skip:process.platform==='win32',timeout:30000},async t=>{
    const {createDenia}=await import('../src/core.mjs');
    const executable=path.join(home,'fixture-server');
    fs.writeFileSync(executable,`#!/usr/bin/env node
const http=require('node:http'),fs=require('node:fs');
const arg=key=>process.argv[process.argv.indexOf(key)+1];
const model=fs.readFileSync(arg('-m')).at(-1);
if (model===3 || process.env.DENIA_SERVICE_TEST || !arg('--host').endsWith('.sock')) process.exit(2);
const server=http.createServer((req,res)=>{
  req.resume();
  if(req.url==='/health') return res.end('{}');
  res.end(JSON.stringify({usage:{total_tokens:15},choices:[{message:{content:'version-'+model}}]}));
});
server.listen(arg('--host'));
`,{mode:0o700});
    process.env.DENIA_SERVICE_TEST='test-should-not-be-inherited';
    const models=path.join(home,'models');
    fs.mkdirSync(models,{recursive:true});
    const bytes=Buffer.alloc(48);
    bytes.write('GGUF');bytes.writeUInt32LE(3,4);bytes.writeBigUInt64LE(1n,8);
    bytes[47]=1;
    fs.writeFileSync(path.join(models,'base.gguf'),bytes);
    const sent=[];
    const open=()=>createDenia({pluginCommands:true,managedModel:{executable,modelFile:'base.gguf',startTimeoutMs:4000},
      plugins:{'train-pipeline':{enabled:true,localSwitch:true}}},(_,s)=>sent.push(s));
    let app=await open();
    t.after(async()=>{delete process.env.DENIA_SERVICE_TEST;await app.close();});
    const ask=async msg=>{await app.receive(msg);return sent.at(-1);};
    assert.equal(await ask('加载'), 'version-1');
    assert.equal(await app.respond('你好',{surface:'web'}),'version-1');
    const usage=app.reads['/api/providers/status']().routing.usage;
    assert.ok(usage.some(row=>row.purpose==='web' && row.tokens===15));
    for (const version of [2,3]) {
      const id='candidate-'+version;
      const dir=path.join(models,'staging',id);
      fs.mkdirSync(dir,{recursive:true});
      const sample=Buffer.from(bytes);
      sample[47]=version;
      fs.writeFileSync(path.join(dir,'trial.gguf'),sample);
      const sha256=createHash('sha256').update(sample).digest('hex');
      fs.writeFileSync(path.join(dir,'artifact-manifest.json'),JSON.stringify({file:'trial.gguf',version:1,
        genId:id,bytes:sample.length,sha256,inference:{visible:true}}));
      assert.match(await ask('/train register '+id),/等待你审批/);
      const result=await ask('/train approve '+id);
      assert.match(result,version===2?/确认切换/:/当前版本保留/);
      assert.equal(await ask('当前模型'),'version-2');
    }
    await app.close();app=await open();
    assert.equal(await ask('重启'),'version-2');
    assert.match(await ask('/train rollback'),/上一版本/);
    assert.equal(await ask('回退'),'version-1');
    assert.deepEqual(fs.readFileSync(path.join(models,'base.gguf')),bytes);
  });

test('owner model pins persist on the same route, obey supported efforts and disappear on a changed route or follow default',async t=>{
  const {createDenia}=await import('../src/core.mjs');
  let fail=false;
  const {base,calls}=await localServer(t,(item,res)=>{
    if (item.url==='/smart'&&fail) {res.writeHead(503);res.end();return;}
    return {choices:[{message:{content:'ok'}}]};
  });
  const routing={providers:[{id:'plain',name:'a',endpoint:base+'/plain'},
    {id:'smart',name:'b',endpoint:base+'/smart',reasoningEfforts:['low','high'],reasoningEffort:'low'}],
    routes:{owner:['plain','smart'],guest:['plain']}};
  const start=()=>createDenia({routing},()=>{},()=>{},{identity:{provider:'preferences',self:'ai',owner:'person'}});
  let app=await start();
  t.after(()=>app.close());
  const cmd=async line=>(await app.owner.command('/model '+line,{confirm:true})).reply;
  const state=()=>app.reads['/api/providers/status']().routing;
  assert.match(await cmd('pin guest smart high'),/无法固定/);
  assert.match(await cmd('pin owner smart medium'),/无法固定/);
  assert.match(await cmd('pin owner smart high'),/已固定/);
  await app.close();app=await start();
  assert.equal(state().pins.owner.effort,'high');
  await app.respond('测试');
  assert.equal(calls.at(-1).url,'/smart');
  assert.equal(calls.at(-1).data.reasoning_effort,'high');
  fail=true;
  await app.respond('请再试一次');
  assert.equal(calls.at(-1).url,'/plain');
  assert.ok(!Object.hasOwn(calls.at(-1).data,'reasoning_effort'));
  fail=false;
  await cmd('default owner');
  await app.close();app=await start();
  assert.deepEqual(state().pins,{});
  assert.deepEqual(state().routes.owner,['plain','smart']);
  await cmd('pin owner smart');
  await app.respond('默认强度');
  assert.equal(calls.at(-1).data.reasoning_effort,'low');
  await app.close();
  routing.providers[1].name='different';
  app=await start();
  assert.deepEqual(state().pins,{});
  assert.equal(state().routes.owner[0],'plain');
});
