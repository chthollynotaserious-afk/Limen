import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {temporaryHome} from './fixture.mjs';
import {noticeCode,noticeInbox} from '../src/runtime/notices.mjs';
import {safeText} from '../src/sensitive.js';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const {openEndpoints}=await import('../src/channels/endpoints.mjs');

test('bounded alerts coalesce, mute and acknowledge per identity without disclosing fault details',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const a=noticeInbox(db,'a'),b=noticeInbox(db,'b');
  assert.equal(noticeCode('[plugin:local-work][tick] timeout'),'LOCAL_WORK_TICK_TIMEOUT');
  assert.equal(noticeCode('model failed with user input'),null);
  const code='MODEL_TIMEOUT';
  const report=ms=>a.raise(code,undefined,1000000+ms);
  assert.equal(report(0).suppressed,false);
  assert.equal(report(500).suppressed,true);
  a.change({action:'ack',code});
  assert.equal(report(599999).suppressed,true);
  assert.equal(a.list()[0].seen,1);
  assert.equal(report(600000).suppressed,false);
  assert.equal(a.list()[0].seen,0);
  assert.equal(a.list()[0].total,4);
  a.change({action:'mute',code});
  assert.equal(report(1200000).muted,true);
  assert.deepEqual(b.list(),[]);
  a.change({action:'unmute',code});
  assert.equal(report(1200001).suppressed,false);
  for(let i=0;i<130;i++) a.raise('FAULT_'+i);
  assert.equal(a.list().length,100);
  a.clear('a');
  assert.deepEqual(a.list(),[]);
});

test('only a confirmed admin may post local notices, secrets are refused, and forget clears the private inbox',async t=>{
  const cfg={adminPort:0,pluginCommands:true};
  const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  const visual=process.env.DENIA_VISUAL_TOKEN=randomUUID();
  t.after(()=>{delete process.env.DENIA_ADMIN_TOKEN;delete process.env.DENIA_VISUAL_TOKEN;});
  assert.doesNotMatch(safeText('visual '+visual),new RegExp(visual));
  const sent=[];
  const core=await createDenia(cfg,(_,v)=>sent.push(v));
  t.after(()=>core.close());
  const api=await openEndpoints(core,cfg);
  t.after(()=>api.close());
  const origin='http://127.0.0.1:'+api.ports.admin;
  const post=async(path,body,auth=token)=>{
    const res=await fetch(origin+path,{method:'POST',headers:{authorization:'Bearer '+auth,origin,'content-type':'application/json'},body:JSON.stringify(body)});
    return {status:res.status,...await res.json()};
  };
  const message={title:'日记',message:'已完成隔离测试',confirm:true};
  const owner='/api/notify/owner';
  assert.notEqual((await post(owner,message,visual)).status,200);
  assert.equal((await post(owner,{...message,confirm:false})).status,428);
  for (const text of [visual,'secret=do-not-retain','[CQ:at,qq=all]','first\nsecond'])
    assert.equal((await post(owner,{...message,message:text})).status,400);
  assert.equal((await post(owner,message)).data.local,true);
  assert.equal((await post(owner,message)).data.suppressed,true);
  const timeout={code:'image.read',confirm:true};
  const {data:{code}}=await post('/api/notice/timeout',timeout);
  assert.equal(code,'TIMEOUT_IMAGE_READ');
  assert.equal((await post('/api/socialV2/limit-mute',{code,confirm:true})).data.muted,true);
  assert.equal((await post('/api/notice/timeout',timeout)).data.muted,true);
  assert.equal((await post('/api/memory-card/notify',{percent:95,confirm:true})).data.code,'MEMORY_CARDS_95');
  assert.equal(core.owner.view('notices').length,3);
  assert.deepEqual(sent,[]);
  await core.receive('/forget');
  assert.deepEqual(core.owner.view('notices'),[]);
});

test('a full memory-card shelf blocks further entries instead of dropping an older confirmed entry',async t=>{
  const app=await createDenia({pluginCommands:true,plugins:{personality:{enabled:true}}},()=>{});
  t.after(()=>app.close());
  const add=async i=>(await app.owner.command('/card add 测试卡'+i,{confirm:true})).reply;
  const first=(await add(1)).split(' ').at(-1);
  for(let n=2;n<=256;n++) assert.match(await add(n),/已记录/);
  assert.match(await add(257),/已满/);
  const codes=app.owner.view('notices').map(r=>r.code).sort();
  assert.deepEqual(codes,['MEMORY_CARDS_80','MEMORY_CARDS_95','MEMORY_CARDS_FULL']);
  assert.equal(app.host.getStatusHook('personality').cards,256);
  await app.owner.command('/card remove '+first,{confirm:true});
  assert.equal(app.host.getStatusHook('personality').cards,255);
  assert.match(await add(258),/已记录/);
});
