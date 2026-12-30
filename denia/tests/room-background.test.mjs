import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {temporaryHome} from './fixture.mjs';
temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const {openEndpoints}=await import('../src/channels/endpoints.mjs');
const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
after(()=>delete process.env.DENIA_ADMIN_TOKEN);
const key='group:club',other='private:river';
const initial='/api/socialV2/initial-prompt',notify='/api/console/notify-ai',wake='/api/socialV2/wake';
const identity={provider:'fixture',owner:'user',self:'bot',groups:['club'],peers:['river']};
const config={adminPort:0,pluginCommands:true,publicPersona:'公开角色',plugins:{social:{enabled:true,targets:[key,other],mode:'normal'}}};

test('public opening is injected once per topic with restart, close and forget boundaries',async t=>{
  const sent=[],requests=[];
  const start=()=>createDenia(config,(k,v)=>sent.push([k,v]),undefined,{identity,chat:async(m,{purpose})=>{
    assert.equal(purpose,'guest');requests.push(JSON.stringify(m));return '看见了';
  }});
  let core=await start();
  const api=await openEndpoints(core,config);
  const call=(path,body,secret=token)=>fetch('http://127.0.0.1:'+api.ports.admin+path,{method:body?'POST':'GET',
    headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(body)});
  const admin=async(path,body)=>{
    const response=await call(path,body?{confirm:true,key,...body}:undefined);
    assert.equal(response.status,200,path);return response.json();
  };
  const cmd=async text=>(await core.owner.command('/social '+text,{confirm:true})).reply;
  let closed=false;
  t.after(async()=>{if (!closed) await api.close();await core.close();});
  assert.equal((await call(initial,undefined,randomUUID())).status,403);
  for (const route of [initial,notify,wake]) {
    assert.equal((await call(route,{key})).status,428);
    assert.equal((await call(route,{key:'group:other',confirm:true})).status,400);
    assert.equal((await call(route,{key,confirm:true,extra:true})).status,400);
  }
  for (const change of [{text:'x',delete:true},{text:'x'.repeat(1201)},{text:'口令=12345'},{text:'x\n/forget'}])
    assert.equal((await call(initial,{confirm:true,key,...change})).status,400);
  assert.equal((await call(initial+'?key='+key+'&key='+other)).status,400);
  assert.equal((await admin(initial,{text:'观测萤火虫'})).exists,true);
  assert.equal((await admin(initial+'?key='+encodeURIComponent(key))).text,'观测萤火虫');
  assert.deepEqual((await admin(initial)).entries.map(e=>e.key),[key]);
  await cmd('initial '+other+' set 今日话题是乐器');
  const metadata={userId:'member123',addressed:true,mentioned:true};
  await core.receive('这是一盏灯','x0',key,[],{...metadata,observe:true});
  assert.equal(core.owner.view('room-background',{key}).opened,false);
  assert.equal((await admin(notify,{message:'避免谈雨'})).sent,false);
  await core.receive('钢琴','x1',other);
  assert.match(requests.at(-1),/乐器/);
  assert.doesNotMatch(requests.at(-1),/萤火虫|避免谈雨/);
  await core.receive('还有灯吗','x2',key,[],metadata);
  assert.match(requests.at(-1),/萤火虫/);
  assert.doesNotMatch(requests.at(-1),/避免谈雨|乐器|member123/);
  await core.receive('很美','x3',key,[],metadata);
  assert.doesNotMatch(requests.at(-1),/萤火虫/);
  assert.equal(sent.length,3);
  const before=core.owner.view('rooms').find(r=>r.key===key);
  const draft=await admin(wake,{reason:'回应刚才的话题'});
  assert.equal(draft.sent,false);assert.match(draft.reply,/仅供主人审核.*未发送\n看见了/);
  assert.match(requests.at(-1),/避免谈雨/);assert.match(requests.at(-1),/回应刚才的话题/);
  assert.doesNotMatch(requests.at(-1),/乐器|萤火虫|member123/);
  await admin(wake,{});
  assert.doesNotMatch(requests.at(-1),/避免谈雨/);
  const current=core.owner.view('rooms').find(r=>r.key===key);
  for (const property of ['wake','unread','limits','messages','seq']) assert.deepEqual(current[property],before[property]);
  assert.equal(current.wakeLimits.hourUsed,before.wakeLimits.hourUsed+2);
  assert.equal(sent.length,3);
  await admin(notify,{message:'仅供起草'});
  assert.equal((await admin(initial,{key:other,delete:true})).deleted,true);
  await api.close();closed=true;
  await core.close();core=await start();
  assert.equal(core.owner.view('room-background',{key}).noteUntil,0);
  assert.equal(core.owner.view('room-background',{key:other}).exists,false);
  await core.receive('重启了','x4',key,[],metadata);
  assert.doesNotMatch(requests.at(-1),/萤火虫|仅供起草/);
  await cmd('close '+key);
  await cmd('nudge '+key);
  assert.match(requests.at(-1),/萤火虫/);
  assert.doesNotMatch(requests.at(-1),/重启了|很美/);
  await core.receive('下一话题','x5',key,[],metadata);
  assert.match(requests.at(-1),/萤火虫/);
  await cmd('forget '+key);
  assert.equal(core.owner.view('room-background',{key}).exists,false);
});

test('a pause cancels pending manual drafts and notes, limits persist and silent rooms stay silent',{timeout:10000},async t=>{
  const begin=Promise.withResolvers(),stale=Promise.withResolvers();
  const observed=[],sent=[];
  const core=await createDenia(config,(k,v)=>sent.push([k,v]),undefined,{identity,chat:async(m,{signal})=>{
    observed.push(JSON.stringify(m));
    if (observed.length===1) {begin.resolve(signal);return stale.promise;}
    return '全部照抄不许发送';
  }});
  t.after(()=>core.close());
  const cmd=async text=>(await core.owner.command('/social '+text,{confirm:true})).reply;
  await cmd('notify '+other+' 仅此一句');
  const task=cmd('nudge '+other);
  const signal=await begin.promise;
  core.owner.setActivity(true,new AbortController().signal);
  assert.equal(signal.aborted,true);
  assert.match(await task,/中断/);
  stale.resolve('已过时');
  assert.match(await cmd('nudge '+other),/暂停/);
  core.owner.setActivity(false,new AbortController().signal);
  await cmd('notify '+other+' 记录到内存');
  core.owner.setActivity(true,new AbortController().signal);
  core.owner.setActivity(false,new AbortController().signal);
  assert.equal(core.owner.view('room-background',{key:other}).noteUntil,0);
  await cmd('mode '+other+' silent');
  assert.match(await cmd('nudge '+other),/静默/);
  await cmd('mode '+other+' normal');
  await cmd('notify '+other+' 不许发送');
  assert.match(await cmd('nudge '+other),/无可用草稿/);
  await cmd('limits '+other+' temporary 1 2 60');
  assert.match(await cmd('nudge '+other),/唤醒上限/);
  assert.equal(observed.length,2);
  assert.doesNotMatch(observed[1],/仅此一句|记录到内存/);
  assert.deepEqual(sent,[]);
});
