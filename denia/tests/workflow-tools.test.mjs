import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const identity={provider:'work',owner:'user',self:'assistant',groups:['club'],peers:['peer']};
const scopes=['messages','delivery','memory','workspace','desktop','media','activity','accounts','mail','research'];
const config={pluginCommands:true,pluginControl:true,plugins:{
  outbox:{enabled:true,targets:['group:club'],delivery:true,kinds:['text','burst']},
  social:{enabled:true,targets:['group:club']},tasks:{enabled:true},desktop:{enabled:true,features:['read','write']},
  workspace:{enabled:true,create:true},'memory-book':{enabled:true},personality:{enabled:true,style:false},
  stickers:{enabled:true},affect:{enabled:true},
}};
function client(app,cfg={ownerData:true,proposals:true,scopes}) {
  let serial=0;
  const server=mcpServer(app,cfg);
  const req=(method,params,signal)=>server.handle({id:++serial,jsonrpc:'2.0',method,params},signal);
  const tools=async()=> (await req('tools/list')).result.tools.map(t=>t.name);
  const call=(name,args={},signal)=>req('tools/call',{name,arguments:args},signal);
  const read=async(...args)=>{
    const value=await call(...args);
    assert.equal(value.result?.isError,false,JSON.stringify(value));
    return value.result.content[0].text;
  };
  return {tools,read,call,server};
}
test('workflow tools have independent scopes and reject unknown arguments, stale approvals and duplicate effects',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const delivered=[];
  const app=await createDenia(config,(key,text)=>delivered.push([key,text]),()=>{},{identity,chat:async()=>'群回复'});
  t.after(()=>app.close());
  assert.throws(()=>client(app,{scopes:['all']}),/INVALID_TOOL/);
  const denied=await client(app,{ownerData:false,scopes,proposals:true}).tools();
  assert.deepEqual(denied,['denia_status','denia_usage']);
  const readOnly=await client(app,{ownerData:true,scopes:['messages']}).tools();
  assert.ok(!readOnly.includes('qq_send_message') && readOnly.includes('qq_get_recent_messages') && !readOnly.includes('pc_read_text'));
  const {tools,call,read}=client(app);
  const index=await tools();
  assert.ok(index.length>70);
  assert.ok(!index.some(x=>/approve|grant|confirm/.test(x)));
  for (const args of [{key:'group:club',message:'/review approve x',confirm:true},{key:'group:club x',message:'bad'},
    {key:'group:club',message:'第一行\n/forget'},{key:'group:club',message:'password=visible'},
    {key:'group:club',message:42}])
    assert.equal((await call('qq_send_message',args)).error.code,-32602);
  assert.equal((await call('qq_send_burst',{key:'group:club',messages:['仅一条']})).error.code,-32602);
  const send=async()=>JSON.parse(await read('qq_send_message',{key:'group:club',message:'合成消息'}));
  const req=await send();
  assert.equal(req.executed,false);
  assert.equal(req.id,(await send()).id);
  assert.equal(delivered.length,0);
  const approve=id=>app.owner.command('/review approve '+id,{confirm:true});
  await assert.rejects(app.owner.command('/review approve '+req.id),/CONFIRM_REQUIRED/);
  await assert.rejects(app.owner.command('/review approve '+req.id,{source:'tools',confirm:true}),/OUTBOUND_DENIED/);
  await app.receive('/review approve '+req.id,'guest','private:peer');
  assert.equal(delivered.length,0);
  assert.match((await app.owner.command('/review show '+req.id)).reply,/合成消息/);
  const draft=(await approve(req.id)).reply;
  assert.match(draft,/outbox confirm/);
  assert.equal(delivered.length,0);
  assert.match((await approve(req.id)).reply,/失效|不存在/);
  await app.owner.command('/outbox confirm '+draft.split(' ').at(-1),{confirm:true});
  assert.deepEqual(delivered,[['group:club','合成消息']]);
  const again=await send();
  await app.host.restart('outbox');
  assert.match((await approve(again.id)).reply,/不存在/);
  const expired=await send();
  now+=300001;
  assert.match((await approve(expired.id)).reply,/过期/);
  await app.host.disable('outbox');
  assert.equal((await call('qq_send_message',{key:'group:club',message:'再试'})).error.code,-32602);
  assert.ok(!(await tools()).includes('qq_send_burst'));
});
test('isolated history, wait cancellation, typed file, memory, task and desktop proposals work through owner approval',async t=>{
  const sent=[];
  const app=await createDenia(config,(_,text)=>sent.push(text),()=>{},{identity,chat:async()=>'独立回复'});
  t.after(()=>app.close());
  const {call,read}=client(app);
  const propose=async(name,args)=>JSON.parse(await read(name,args));
  const approve=async({id})=>(await app.owner.command('/review approve '+id,{confirm:true})).reply;
  await app.receive('主人测试内容','owner-A');
  const key='group:club';
  const pending=read('qq_wait_for_messages',{key,timeoutMs:1200});
  await app.receive('看见小鸟','bird',key,[],{userId:'11111'});
  assert.match(await pending,/小鸟/);
  assert.doesNotMatch(await read('qq_get_context_snapshot',{key}),/主人测试/);
  assert.match(await read('qq_get_unread_messages',{key}),/小鸟/);
  await approve(await propose('qq_mark_read',{key}));
  assert.deepEqual(JSON.parse(await read('qq_get_unread_messages',{key})),[]);
  const ac=new AbortController();
  const waiting=call('qq_wait_for_messages',{key,timeoutMs:5000},ac.signal);
  ac.abort();
  assert.equal((await waiting).error.code,-32800);
  const proposal=await propose('denia_create_note',{path:'notes/report.md',content:'任务记录'});
  assert.deepEqual(JSON.parse(await read('qq_read_file')),[]);
  await app.receive('/review approve '+proposal.id);
  assert.match(await read('qq_read_file',{fileId:'notes/report.md'}),/任务记录/);
  await approve(await propose('qq_memory_append',{category:'tech',content:'离线组件'}));
  assert.doesNotMatch(await read('qq_tech_memory_recall',{query:'组件'}),/离线组件/);
  const entry=app.owner.view('book').pending.at(-1);
  await app.owner.command('/book approve '+entry.id,{confirm:true});
  assert.match(await read('qq_tech_memory_recall',{query:'组件'}),/离线组件/);
  const task=await propose('pc_task_begin',{title:'桌面记录',features:['read','write']});
  const response=await approve(task);
  assert.match(response,/grant/);
  const write=()=>propose('pc_write_text',{path:'note.txt',text:'本地笔记'});
  assert.match(await approve(await write()),/未获/);
  await app.owner.command('/pc grant '+response.split(' ').at(-1),{confirm:true});
  assert.match(await approve(await write()),/已完成/);
  assert.equal(await read('pc_read_text',{path:'note.txt'}),'本地笔记');
  await approve(await propose('denia_task_add',{title:'后续事项'}));
  assert.match(await read('qq_owner_task_status'),/后续事项/);
  const stale=await write();
  await app.receive('/forget');
  assert.match(await approve(stale),/不存在/);
  assert.equal(app.owner.view('reviews').length,0);
});

test('MCP group and delivery settings are proposals, recurring changes need a separate final approval',async t=>{
  const sent=[];
  const target='group:club';
  const app=await createDenia({...config,background:true,plugins:{...config.plugins,outbox:{
    ...config.plugins.outbox,scheduled:true}}},(_,s)=>sent.push(s),undefined,{identity:{...identity,self:'scheduling'}});
  t.after(()=>app.close());
  const {read}=client(app);
  const propose=async(name,params)=>JSON.parse(await read(name,params)).id;
  const cmd=async input=>(await app.owner.command(input,{confirm:true})).reply;
  const approve=async(name,params)=>cmd('/review approve '+await propose(name,params));
  const group='qq_owner_set_group_speech_policy';
  await approve(group,{target,mode:'guided',instruction:'聊到天气时和大家说晚安'});
  await approve(group,{target,mode:'quota',dailyLimit:8});
  const limits=app.owner.view('rooms')[0].limits;
  assert.equal(limits.limit,8);
  assert.match(limits.guide,/天气/);
  const preview=await approve('qq_owner_schedule_message',{target,message:'周三讨论',repeat:'weekly',weekday:3,repeatTime:'15:15'});
  assert.match(preview,/每周三 15:15 Europe\/London/);
  assert.equal(app.owner.view('outbox').length,0);
  const id=preview.split(' ').at(-1);
  await cmd('/outbox confirm '+id);
  assert.match(await read('qq_owner_task_status'),/weekly/);
  const change=await approve('qq_owner_task_update',{id,afterMinutes:25,message:'临时调整'});
  assert.match(change,/替换排期/);
  assert.equal(app.owner.view('outbox')[0].id,id);
  const next=change.split(' ').at(-1);
  await cmd('/outbox confirm '+next);
  assert.equal(app.owner.view('outbox')[0].id,next);
  const hidden=client(app,{ownerData:true,scopes:['activity'],proposals:true});
  assert.doesNotMatch(await hidden.read('qq_owner_task_status'),new RegExp(next));
  await approve('qq_owner_task_cancel',{id:next});
  assert.equal(app.owner.view('outbox')[0].state,'cancelled');
  assert.deepEqual(sent,[]);
});
test('nested wake settings stay proposals, independent of alarm and messaging authority',async t=>{
  const app=await createDenia(config,()=>{},()=>{},{identity:{...identity,provider:'wakes'}});
  t.after(()=>app.close());
  const {call,read,tools}=client(app,{ownerData:true,proposals:true,scopes:['messages']});
  const name='qq_set_wake_config',key='group:club';
  assert.ok((await tools()).includes(name));
  assert.ok(!(await tools()).includes('denia_wake_alarm'));
  for (const args of [{key},{key,config:{execute:true}},{key,config:{triggers:{question:1}}},
    {key,config:{triggers:{speakerIds:['a b']}}},{key,config:{triggers:{keywords:['bad\nword']}}}])
    assert.equal((await call(name,args)).error.code,-32602);
  const req=JSON.parse(await read(name,{key,config:{mode:'diving',triggers:{question:true}},throughSeq:0}));
  const state=()=>app.owner.view('rooms')[0].wake;
  assert.equal(state().mode,'active');
  assert.match((await app.owner.command('/review approve '+req.id,{confirm:true})).reply,/潜水/);
  assert.equal(state().mode,'diving');
  assert.equal(state().triggers.question,true);
});
test('the owner can review a subset of authorized automatic targets and all consent ends at restart',async t=>{
  const room='group:33333',name='qq_owner_autonomous';
  const app=await createDenia({pluginCommands:true,background:true,plugins:{
    'room-outreach':{enabled:true,targets:[room],automatic:true,delivery:true},
  }},()=>{},()=>{},{identity:{...identity,provider:'outreach',groups:['33333']},chat:async()=>'早上好'});
  t.after(()=>app.close());
  const {read,call}=client(app);
  const current=async()=>JSON.parse(await read(name,{action:'status'}));
  const approve=async args=>{
    const draft=JSON.parse(await read(name,args));
    assert.equal(draft.executed,false);
    return app.owner.command('/review approve '+draft.id,{confirm:true});
  };
  assert.equal((await call(name,{action:'setTargets',privateIds:['55555']})).result.isError,true);
  assert.equal((await client(app,{ownerData:true,scopes:['activity'],proposals:true}).call(name,{action:'resume'})).error.code,-32602);
  assert.deepEqual((await current()).targets,[]);
  await approve({action:'setTargets',groups:['33333']});
  assert.deepEqual((await current()).targets,[room]);
  assert.deepEqual((await current()).effectiveTargets,[]);
  await app.receive('来了','m',room);
  assert.deepEqual((await current()).effectiveTargets,[room]);
  await approve({action:'pause'});
  assert.equal((await current()).paused,true);
  assert.deepEqual((await current()).effectiveTargets,[]);
  await approve({action:'resume'});
  await app.host.restart('room-outreach');
  assert.deepEqual((await current()).targets,[]);
});
