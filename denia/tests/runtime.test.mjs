import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {after} from 'node:test';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-turns-'));
process.env.DENIA_HOME=home;
after(()=>fs.rmSync(home,{recursive:true,force:true}));
const {createDenia}=await import('../src/core.mjs');
const identity={provider:'fixture',owner:'10001',self:'20002',peers:['30003'],groups:['40004']};

test('custom transport does not require OneBot and never replays uncertain replies',async t=>{
  const calls=[],sent=[];
  const options={identity,chat:async messages=>{calls.push(messages);return 'answer-'+calls.length;}};
  const send=async (key,body)=>{
    sent.push({key,body});if (sent.length===1) throw new Error('ambiguous');
  };
  let core=await createDenia({},send,undefined,options);
  t.after(()=>core.close());
  await assert.rejects(core.receive('first','e1'),/ambiguous/);
  assert.deepEqual(core.reads['/api/socialV2/history'](),[]);
  await core.close();
  core=await createDenia({},send,undefined,options);
  await core.receive('first','e1');
  await Promise.all([core.receive('second','e2'),core.receive('second','e2')]);
  assert.equal(calls.length,2);
  assert.doesNotMatch(JSON.stringify(calls[1]),/answer-1/);
  assert.equal(sent.length,2);
  await core.receive('private','e1','private:30003');
  await core.receive('group','e1','group:40004');
  assert.doesNotMatch(JSON.stringify(calls[3]),/answer-2|private/);
  await assert.rejects(core.receive('guest','bad','private:99999'),/TURN_REJECTED/);
  await core.receive('/forget','clear');
  assert.deepEqual(core.reads['/api/socialV2/history'](),[]);
  assert.equal(core.close(),core.close());
});

test('bounded queue drains on close, aborts in-flight generation and never delivers late',async()=>{
  let start;
  const started=new Promise(r=>{start=r;});
  const sent=[];
  const core=await createDenia({},(...args)=>sent.push(args),undefined,{
    chat:async(_,{signal})=>new Promise((_,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});start();
    }),
  });
  const turns=Array.from({length:32},(_,i)=>core.receive('pending',String(i)));
  const results=Promise.allSettled(turns);
  await started;
  await assert.rejects(core.receive('overflow'),/TURN_REJECTED/);
  await core.close();
  assert.ok((await results).every(r=>r.status==='rejected'));
  assert.deepEqual(sent,[]);
});

test('approved handoff relays once across a restart and never enters model history',async t=>{
  const sent=[],requests=[];
  const options={identity,chat:async messages=>{requests.push(messages);return 'response';}};
  const config={plugins:{'human-handoff':{enabled:true}},pluginCommands:true};
  const send=async(key,text)=>{
    sent.push([key,text]);if (text.includes('ambiguous')) throw Error('unknown receipt');
  };
  let core=await createDenia(config,send,undefined,options);
  t.after(()=>core.close());
  const peer='private:30003',owner='private:10001';
  await core.receive('/接管','h0',peer);
  await core.receive('/转人工','h00','group:40004');
  assert.equal(sent.length,0);
  await core.receive('/转人工 打个招呼','h1',peer);
  await core.receive('/转人工 打个招呼','h1',peer);
  assert.equal(sent.length,2);
  assert.equal(sent[1][0],owner);
  await core.receive('/接管','h2');
  assert.equal(core.host.isConversationSilenced(peer),true);
  assert.equal((await core.host.disable('human-handoff')).error,'PLUGIN_BUSY');
  await core.receive('hand-off-private','h3',peer);
  assert.deepEqual(sent.at(-1),[owner,'30003：hand-off-private']);
  await core.receive('owner-relay','h4');
  assert.deepEqual(sent.at(-1),[peer,'主人：owner-relay']);
  await core.receive('ambiguous','h5');
  const count=sent.length;
  assert.equal(requests.length,0);
  await core.close();
  const missing=path.join(home,'plugins-removed');
  await assert.rejects(createDenia({},send,undefined,{...options,pluginsDir:missing}),/PLUGIN_SESSION_ACTIVE/);
  await assert.rejects(createDenia({pluginFailure:'isolate',plugins:{'human-handoff':{enabled:false}}},
    send,undefined,options),/PLUGIN_SESSION_ACTIVE/);
  assert.equal(requests.length,0);
  core=await createDenia(config,send,undefined,options);
  await core.receive('ambiguous','h5');
  await core.receive('hand-off-private','h3',peer);
  assert.equal(sent.length,count);
  await core.receive('resumed','h6',peer);
  assert.deepEqual(sent.at(-1),[owner,'30003：resumed']);
  await core.receive('/结束转人工','h7');
  await core.close();
  core=await createDenia({},send,undefined,{...options,pluginsDir:missing});
  assert.equal(core.host.status().activeCount,0);
  await core.receive('ordinary','h8',peer);
  await core.receive('after','h9');
  assert.equal(requests.length,2);
  assert.doesNotMatch(JSON.stringify(requests),/hand-off-private|owner-relay|ambiguous|resumed|打个招呼/);
});

test('only owner can hot-control the explicitly configured plugins for this session',async t=>{
  const sent=[];
  const config={plugins:{'local-work':{enabled:true},selfie:{enabled:false}}};
  const open=flags=>createDenia({...config,...flags},(_,text)=>sent.push(text),undefined,{identity});
  let core=await open();
  t.after(()=>core.close());
  await core.receive('/plugin stop local-work','control0');
  assert.match(sent.at(-1),/未开放/);
  await core.close();
  core=await open({pluginControl:true});
  await core.receive('/plugin stop local-work','control1','private:30003');
  await core.receive('/plugin stop local-work','control1','group:40004');
  assert.equal(sent.length,1);
  await core.receive('/plugins','control2');
  assert.match(sent.at(-1),/local-work active/);
  await core.receive('/plugin stop local-work','control3');
  assert.equal(sent.at(-1),'local-work disabled');
  await core.receive('/plugin start selfie','control4');
  await core.receive('/plugin start gmail','control5');
  assert.equal(core.host.status().activeCount,0);
  assert.match(sent.at(-1),/未在配置中授权/);
  await core.receive('/plugin start local-work','control6');
  const before=core.host.getPluginInstance('local-work');
  await core.receive('/plugin restart local-work','control7');
  assert.notEqual(core.host.getPluginInstance('local-work'),before);
  assert.equal(sent.at(-1),'local-work active');
  await core.receive('/plugin stop local-work','control8');
  await core.close();
  core=await open({pluginControl:true});
  assert.equal(core.host.status().activeCount,1);
});

test('incorrect plugin configuration fails before activation',async()=>{
  for (const plugins of [null,[],false,{gmail:true},{gmail:{enabled:'true'}},{broken:[]},{'../oops':{}}]) {
    await assert.rejects(createDenia({plugins},()=>{}),/INVALID_PLUGIN/);
  }
  await assert.rejects(createDenia({pluginControl:'false'},()=>{}),/INVALID_FLAG/);
  await assert.rejects(createDenia({pluginFailure:'ignore'},()=>{}),/INVALID_CONFIG/);
});

test('a pending handoff cannot be inherited by another account or exposed after corrupted state',async t=>{
  const config={pluginCommands:true,pluginFailure:'isolate',plugins:{'human-handoff':{enabled:true}}};
  const open=account=>createDenia(config,()=>{},undefined,{identity:account});
  let app=await open(identity);
  t.after(()=>app.close());
  await app.receive('/转人工 private','handoff-request','private:30003');
  await app.close();
  await assert.rejects(open({...identity,self:'90001'}),/startup failed/);
  app=await open(identity);
  await app.receive('/接管','manual-claim');
  assert.equal(app.host.isConversationSilenced('private:30003'),true);
  await app.close();
  const file=path.join(home,'state','human-handoff','state.json');
  const original=fs.readFileSync(file);
  try {
    fs.writeFileSync(file,'{corrupted');
    await assert.rejects(createDenia({},()=>{},undefined,{identity}),/PLUGIN_SESSION_UNREADABLE/);
    await assert.rejects(open(identity),/startup failed/);
  } finally {fs.writeFileSync(file,original);}
  app=await open(identity);
  await app.receive('/结束转人工','manual-end');
});

test('a failed handoff state update cannot leave an in-memory relay enabled',async()=>{
  const {createHumanHandoffManager}=await import('../src/plugins/human-handoff/human-handoff.js');
  let fail=false;
  const manager=createHumanHandoffManager({storage:{read:()=>undefined,write:()=>{
    if (fail) throw Error('unavailable');
  }}});
  manager.request({friendQQ:'30003'});
  fail=true;
  assert.throws(()=>manager.accept({ownerQQ:'10001'}),/unavailable/);
  assert.equal(manager.getActive(),null);
  assert.equal(manager.getPendingList().length,1);
});

test('shutdown detaches a stalled transport and a late receipt cannot confirm or replay a turn',
    {timeout:4000},async t=>{
  const arrived=Promise.withResolvers();
  const result=Promise.withResolvers();
  const options={identity:{...identity,provider:'slow'},chat:async()=>'pending message'};
  let count=0;
  const open=()=>createDenia({},()=>{count++;arrived.resolve();return result.promise;},undefined,options);
  let app=await open();
  t.after(()=>app.close());
  const pending=assert.rejects(app.receive('stalled','slow-1'),/TURN_STOPPED/);
  await arrived.promise;
  await app.close();
  await pending;
  result.resolve();
  app=await open();
  await app.receive('stalled','slow-1');
  assert.equal(count,1);
  assert.deepEqual(app.reads['/api/socialV2/history'](),[]);
});
