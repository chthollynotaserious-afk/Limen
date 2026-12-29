import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {once,EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-calls-'));
process.env.DENIA_HOME=home;
const token=process.env.DENIA_CALL_TOKEN=randomUUID();
after(()=>{delete process.env.DENIA_CALL_TOKEN;fs.rmSync(home,{recursive:true,force:true});});
const {createDenia}=await import('../src/core.mjs');
const config={plugins:{voice:{enabled:true,callPort:0,callTimeoutMs:3000}},pluginCommands:true};
const where=core=>'http://127.0.0.1:'+core.host.getStatusHook('voice').calls.port;
const message=(text,requestId,callId)=>({via:'voice',text,requestId,callId});
async function request(base,body,{route='/internal/chat',method='POST',headers,signal}={}) {
  const r=await fetch(base+route,{method,headers:{authorization:'Bearer '+token,
    'content-type':'application/json',...headers},body:method==='GET'?undefined:JSON.stringify(body),signal});
  return {status:r.status,...await r.json()};
}

test('calls require an independent secret, explicit port and configured model',async t=>{
  const options={chat:async()=>''};
  await assert.rejects(createDenia(config,()=>{}),/Plugin startup failed/);
  process.env.DENIA_CONSOLE_TOKEN=token;
  try {await assert.rejects(createDenia(config,()=>{},undefined,options),/Plugin startup failed/);}
  finally {delete process.env.DENIA_CONSOLE_TOKEN;}
  const core=await createDenia({plugins:{voice:{enabled:true}}},()=>{},undefined,options);
  t.after(()=>core.close());
  assert.equal(core.host.getStatusHook('voice').calls,null);
});

test('local voice is authenticated, inline only, bounded and idempotent across restarts',{timeout:12000},async t=>{
  const sent=[],texts=[];
  const open=()=>createDenia(config,(...args)=>sent.push(args),undefined,{chat:async msgs=>{
    texts.push(msgs.at(-1).content);return '听到了 '+token;
  }});
  let core=await open();
  t.after(()=>core.close());
  const base=where(core);
  const body=message('测试语音','owner-1');
  for (const headers of [{authorization:'Bearer wrong'},{origin:'http://example.invalid'},{'x-agent-call':'true'}]) {
    assert.equal((await request(base,body,{headers})).status,403);
  }
  assert.equal((await request(base,body,{method:'GET'})).status,405);
  assert.equal((await request(base,body,{headers:{'content-type':'text/plain'}})).status,415);
  assert.equal((await request(base,body,{route:'/api/status'})).status,404);
  assert.equal((await request(base,{...body,text:'X'.repeat(33000)})).status,413);
  for (const bad of [{text:'  /remember x'},{text:' '},{via:'remote'},{requestId:3},{owner:true},{sendToQQ:true}]) {
    assert.equal((await request(base,{...body,...bad})).status,400);
  }
  assert.deepEqual(texts,[]);
  assert.deepEqual(await request(base,body),{status:200,ok:true,reply:'听到了 ***',requestId:'owner-1'});
  assert.equal((await request(base,body)).code,'DUPLICATE');
  await core.close();
  core=await open();
  assert.equal((await request(where(core),body)).code,'DUPLICATE');
  assert.deepEqual(texts,['测试语音']);
  assert.deepEqual(sent,[]);
  assert.deepEqual(core.reads['/api/socialV2/history']().map(m=>m.content),['测试语音','听到了 ***']);
});

test('interrupt, timeout, disconnect, supersession and unload cancel late or hung model calls',{timeout:12000},async t=>{
  const events=new EventEmitter(),sent=[],delayed=new Map(),signals=new Map();
  const core=await createDenia(config,(...args)=>sent.push(args),undefined,{chat:async(msgs,{signal})=>{
    const text=msgs.at(-1).content;
    if (text==='new') return 'replacement';
    signals.set(text,signal);
    return new Promise(resolve=>{delayed.set(text,resolve);events.emit('model',text);});
  }});
  t.after(()=>core.close());
  const base=where(core);
  async function start(text,callId,signal) {
    const started=once(events,'model');
    const done=request(where(core),message(text,text,callId),{signal}).catch(()=>({code:'CLOSED'}));
    assert.equal((await started)[0],text);
    return {done};
  }
  const cancel=await start('cancel');
  assert.equal((await request(base,message('duplicate','cancel'))).code,'DUPLICATE');
  assert.equal((await request(base,{requestId:'cancel'},{route:'/internal/cancel'})).ok,true);
  assert.equal((await cancel.done).code,'CANCELLED');
  assert.equal(signals.get('cancel').aborted,true);
  const old=await start('old','call1');
  const current=await request(base,message('new','new','call1'));
  assert.equal(current.reply,'replacement');
  assert.equal((await old.done).code,'CANCELLED');
  const socket=new AbortController();
  const disconnect=await start('disconnect',undefined,socket.signal);
  const aborted=new Promise(resolve=>signals.get('disconnect').addEventListener('abort',resolve,{once:true}));
  socket.abort();
  await aborted;
  assert.equal((await disconnect.done).code,'CLOSED');
  const disable=await start('unload');
  assert.equal((await core.host.disable('voice')).ok,true);
  assert.ok(['CLOSED','CANCELLED'].includes((await disable.done).code));
  assert.equal(signals.get('unload').aborted,true);
  await assert.rejects(request(base,message('gone','gone')));
  assert.equal((await core.host.enable('voice',{callPort:0,callTimeoutMs:120})).ok,true);
  assert.equal((await (await start('timeout')).done).code,'TIMEOUT');
  for (const [text,settle] of delayed) {
    assert.equal(signals.get(text).aborted,true,text);
    settle('late:'+text);
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(core.host.getStatusHook('voice').calls.inFlight,0);
  assert.deepEqual(sent,[]);
  assert.doesNotMatch(JSON.stringify(core.reads['/api/socialV2/history']()),/late:|cancel|disconnect|old|timeout|unload/);
});

test('the optional legacy call header accepts the gateway payload but never ambiguous authentication',async t=>{
  const sent=[];
  const app=await createDenia(config,(...a)=>sent.push(a),undefined,{chat:async m=>'heard '+m.at(-1).content});
  t.after(()=>app.close());
  const call=async(headers,text='[语气:开心] 你好')=>{
    const r=await fetch(where(app)+'/internal/chat',{method:'POST',
      headers:{'content-type':'application/json',...headers},body:JSON.stringify({text,via:'voice'})});
    return {status:r.status,...await r.json()};
  };
  const legacy={'x-denia-internal':token},bearer={authorization:'Bearer '+token};
  assert.equal((await call(legacy)).status,403);
  assert.equal((await call({...bearer,...legacy})).status,403);
  assert.equal((await app.host.restart('voice',{callAuth:'internal'})).ok,true);
  const reply=await call(legacy);
  assert.equal(reply.status,200);assert.equal(reply.ok,true);
  assert.equal(reply.reply,'heard [语气:开心] 你好');
  assert.equal((await call(legacy,'/plugin stop voice')).status,400);
  assert.equal((await call(bearer)).status,403);
  assert.equal((await call({...bearer,...legacy})).status,403);
  assert.equal((await call({'x-denia-internal':'bad'})).status,403);
  assert.equal((await call({...legacy,origin:'null'})).status,403);
  assert.equal((await app.host.restart('voice',{callAuth:'invalid'})).ok,false);
  assert.equal((await call(legacy)).status,200);
  assert.deepEqual(sent,[]);
});
