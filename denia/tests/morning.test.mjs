import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {temporaryHome} from './fixture.mjs';
import {morningGreeting} from '../src/addons/room-outreach/morning.mjs';

const pin=reply=>reply.match(/approve ([0-9a-f]{16})$/)?.[1];

test('scheduled greeting retries only before reserving delivery, survives restart and checks consent again',async()=>{
  let tick,forget,at=Date.parse('2026-10-24T07:00:00Z'),online=true,calls=0,scope='scope',job,cancel=false,answer='早上好';
  const state={days:{}};
  const ctx={config:{timeZone:'Europe/London',delivery:true,morning:{time:'08:00',target:'private:peer',name:'阿青'}},
    service:{memoryScope:()=>scope,automation:true,morning:{
      check:()=>online,compose:async s=>{assert.doesNotMatch(s,/peer|阿青/);return answer;},
      deliver:async(text,reserve)=>{
        assert.equal(text,'阿青，早上好');
        if (cancel) await job.manage('off');
        if (!reserve()) throw Error();
        assert.equal(state.morning.last.outcome,'reserved');
        calls++;
        if (calls===1) throw Error('missing receipt');
      }}},now:()=>at,signal:new AbortController().signal,setInterval:fn=>{tick=fn;},onDispose:()=>{},
    isBusy:()=>false,registerSessionHook:(_,fn)=>{forget=fn;}};
  const start=()=>job=morningGreeting(ctx,{state,save:()=>{}});
  const arm=async()=>assert.match(await job.manage('approve',pin(await job.manage('on'))),/已允许/);
  start();await tick();
  assert.equal(calls,0);
  await arm();online=false;await tick();
  assert.equal(calls,0);
  online=true;
  await tick();
  assert.equal(calls,0);
  at+=300000;
  answer='密码 abc';await tick();
  assert.equal(calls,0);
  at+=300000;answer='早上好';await tick();
  assert.equal(calls,1);
  assert.equal(job.status().last.outcome,'unknown');
  start();await tick();
  assert.equal(calls,1);
  at=Date.parse('2026-10-25T07:30:00Z');
  await tick();
  assert.equal(calls,1);
  at+=3600000;
  await tick();await tick();
  assert.equal(calls,2);
  assert.equal(job.status().last.outcome,'confirmed');
  at=Date.parse('2026-10-26T11:00:00Z');
  await tick();assert.equal(calls,2);
  at=Date.parse('2026-10-27T08:00:00Z');
  cancel=true;
  await tick();assert.equal(calls,2);
  assert.equal(job.status().scheduled,false);
  cancel=false;
  await arm();scope='new';
  assert.equal(job.status().scheduled,false);
  await arm();forget();await tick();
  assert.equal(calls,2);
});

test('owner can preview and approve one manual greeting to a verified friend, without sharing their name with model',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {openEndpoints}=await import('../src/channels/endpoints.mjs');
  const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  const config={adminPort:0,pluginCommands:true,plugins:{'room-outreach':{enabled:true,delivery:true,
    targets:['private:peer'],morning:{target:'private:peer',time:'08:00',name:'青禾'}}}};
  let friend=true;
  const channel={contacts:async kind=>friend&&kind==='private'?[{id:'peer'}]:[]};
  const sent=[],prompts=[];
  const options={identity:{provider:'morning',self:'bot',owner:'alice',peers:['peer']},channel:()=>channel,
    chat:async messages=>{prompts.push(messages);return '新的一天顺顺利利！';}};
  const app=await createDenia(config,(key,text)=>sent.push({key,text}),undefined,options);
  const api=await openEndpoints(app,config);
  t.after(async()=>{await api.close();await app.close();delete process.env.DENIA_ADMIN_TOKEN;});
  const call=async(params,confirm=true)=>{
    const res=await fetch('http://127.0.0.1:'+api.ports.admin+'/api/greeting/test',{method:'POST',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({params,confirm})});
    return {...await res.json(),status:res.status};
  };
  assert.equal((await call({},false)).status,428);
  assert.equal((await call({uin:'10003'})).status,400);
  const a=await call({});
  assert.match(a.data.reply,/青禾，新的一天/);
  const code=pin(a.data.reply);
  assert.ok(code);
  friend=false;
  assert.equal((await call({code})).data.accepted,false);
  friend=true;
  assert.equal((await call({code})).data.accepted,false);
  assert.equal(sent.length,0);
  const b=await call({});
  assert.equal((await call({code:pin(b.data.reply)})).data.accepted,true);
  assert.match((await call({})).data.reply,/已经试发/);
  assert.deepEqual(sent,[{key:'private:peer',text:'青禾，新的一天顺顺利利！'}]);
  assert.doesNotMatch(JSON.stringify(prompts),/青禾|peer|alice/);
  assert.equal(app.owner.view('autonomous').morning.permitted,false);
  assert.match((await app.owner.command('/room morning on',{confirm:true})).reply,/后台/);
});
