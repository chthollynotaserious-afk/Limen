import test from 'node:test';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';

test('wake calls prepare local audio, serve only active keys, authorize and deduplicate acknowledgements',async t=>{
  temporaryHome(t);
  process.env.DENIA_WAKE_TOKEN=randomUUID();
  const {createDenia}=await import('../src/core.mjs');
  const audio=Buffer.concat([Buffer.from('ID3'),Buffer.alloc(100)]);
  const {base,calls}=await localServer(t,()=>audio);
  const sent=[],voices=[];
  const app=await createDenia({pluginCommands:true,plugins:{'wake-call':{enabled:true,wakePort:0,
    generation:{endpoint:base+'/speech'}}}},(_,s)=>sent.push(s),undefined,{sendMedia:(k,item)=>voices.push(item)});
  t.after(async()=>{await app.close();delete process.env.DENIA_WAKE_TOKEN;});
  await app.receive('/wake 07:10');
  assert.equal(calls.length,1);
  assert.match(calls[0].data.input,/07:10/);
  const origin='http://127.0.0.1:'+app.host.listeners()['wake-call'];
  const request=(url,body)=>fetch(origin+'/wake/'+url,{headers:{authorization:'Bearer '+process.env.DENIA_WAKE_TOKEN,
    'content-type':'application/json'},method:body?'POST':'GET',body:body && JSON.stringify(body)});
  assert.equal((await fetch(origin+'/wake/schedule')).status,403);
  const schedule=await (await request('schedule')).json();
  assert.equal(schedule.alarms.length,1);
  const {key,ready}=schedule.alarms[0];
  assert.equal(ready,true);
  assert.deepEqual(Buffer.from(await (await request('clips/'+key)).arrayBuffer()),audio);
  assert.equal((await request('ack',{key,event:'bad'})).status,400);
  for (let i=0;i<2;i++) assert.equal((await request('ack',{key,event:'answered'})).status,200);
  assert.equal(app.host.getPluginInstance('wake-call').status().text.match(/answered/g)?.length,1);
  await app.receive('/wake 试听');
  assert.equal(voices.length,1);
  await app.receive('/wake 取消');
  assert.equal((await request('clips/'+key)).status,404);
  await app.host.disable('wake-call');
  await assert.rejects(request('schedule'));
});

test('daily recording is prepared again, answered calls stay silent and unconfirmed fallback is never retried',async t=>{
  const {createWakeService}=await import('../src/plugins/wake-call/wake-service.mjs');
  const {localWake}=await import('../src/plugins/wake-call/local.mjs');
  const {createOwnStatePort}=await import('../src/ports/state.mjs');
  const stateDir=temporaryHome(t);
  const state=createOwnStatePort({stateDir,pluginId:'wake-call',stateSubdir:'wake-call'});
  let at=Date.parse('2026-07-01T05:00Z'),voices=0;
  const now=()=>at;
  const {base,calls}=await localServer(t,()=>Buffer.concat([Buffer.from('ID3'),Buffer.alloc(75)]));
  const signal=new AbortController().signal;
  const local=localWake({signal,now,state,config:{generation:{endpoint:base+'/tts',text:'早上好，现在已经是{time}了。'}}},{});
  const svc=createWakeService({stateDir,now,startGeneration:local.generate,
    sendOwnerVoice:()=>{voices++;throw Error('unknown');}});
  await svc.handle(['tz','UTC']);
  await svc.handle(['06:00','每天']);
  assert.equal(calls.length,1);
  state.appendJsonl('ack.jsonl',{key:'20260701-0600',event:'answered'});
  at=Date.parse('2026-07-01T06:04Z');
  await svc.tick();
  assert.equal(voices,0);
  at=Date.parse('2026-07-01T07:00Z');
  await local.tick(signal);
  await local.tick(signal);
  assert.equal(calls.length,2);
  at=Date.parse('2026-07-02T06:04Z');
  await svc.tick();
  await svc.tick();
  assert.equal(voices,1);
});
