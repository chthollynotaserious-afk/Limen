import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome,silentWav} from './fixture.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const identity={provider:'sim',self:'d',owner:'me',peers:['friend','other'],groups:['club']};
const opts={enabled:true,targets:['private:friend','group:club','owner'],kinds:['text','burst','poke','reply','file','voice','forward'],
  scheduled:true,delivery:true};
const key='private:friend';
test('outbox claims each burst, rejects duplicate confirmation and does not reissue uncertain sends',async t=>{
  const calls=[];
  const start=()=>createDenia({pluginCommands:true,plugins:{outbox:opts}},(to,text)=>{
    calls.push([to,text]);
    if (text==='二') throw Error('UNCERTAIN');
    return {messageId:42};
  },()=>{},{identity});
  let app=await start();
  t.after(()=>app.close());
  const run=async s=>(await app.owner.command('/outbox '+s,{confirm:true})).reply;
  assert.match(await run('text private:other 试发'),/未完成/);
  assert.match(await run('burst private:friend 一 || 二 || 三'),/confirm/);
  const draft=await run('burst private:friend 一 || 二 || 三'),code=draft.split(' ').at(-1);
  assert.deepEqual(calls,[]);
  await assert.rejects(app.owner.command('/outbox confirm '+code),/CONFIRM_REQUIRED/);
  assert.match(await run('confirm '+code),/回执不明/);
  assert.match(await run('confirm '+code),/无效/);
  await app.close();app=await start();
  assert.match(await run('verify '+code),/42,unknown/);
  assert.match(await run('confirm '+code),/无效/);
  await app.host.tick('outbox');
  assert.deepEqual(calls,[[key,'一'],[key,'二']]);
  const code2=(await run('text owner 发给自己')).split(' ').at(-1);
  await app.receive('/outbox confirm '+code2,'a',key);
  assert.equal(calls.length,2);
  await run('cancel '+code2);
  assert.match(await run('confirm '+code2),/无效/);
});
test('approved attachment is immutable and scheduled commands revalidate authorization after restart',async t=>{
  const data=[],actions=[],sent=[];
  let at=Date.parse('2027-02-01T20:30:00Z');
  t.mock.method(Date,'now',()=>at);
  const channel=()=>({
    action:async(key,payload)=>{actions.push([key,payload]);return {messageId:123};},
    inspect:async()=>[{kind:'file',name:'forward.txt',buffer:Buffer.from('转发附件')}],
  });
  const start=(outbox=opts)=>createDenia({background:true,pluginCommands:true,plugins:{outbox,
    voice:{enabled:true},workspace:{enabled:true,create:true}}},(dest,msg)=>{sent.push([dest,msg]);},()=>{},
    {identity:{...identity,self:'scheduled'},channel,sendMedia:(dest,m)=>data.push([dest,m.kind,m.buffer.toString()]),
      adapters:{voice:{synthesize:async()=>silentWav()}}});
  let app=await start();
  t.after(()=>app.close());
  const run=async s=>(await app.owner.command('/outbox '+s,{confirm:true})).reply;
  const prepare=async s=>{
    const draft=await run(s);
    assert.match(draft,/confirm [a-f0-9]{12}$/,draft);
    return draft.split(' ').at(-1);
  };
  const deliver=async s=>run('confirm '+await prepare(s));
  const change=params=>app.owner.change('files',params);
  const path='outbox/brief.txt';
  const {sha}=await change({action:'create',path,content:'当时的文本'});
  const id=await prepare('file group:club '+path);
  await change({action:'remove',path,sha});
  await change({action:'create',path,content:'换过的文本'});
  await run('confirm '+id);
  assert.deepEqual(data,[['group:club','file','当时的文本']]);
  await deliver('voice private:friend 说早安');
  assert.equal(data.at(-1)[1],'record');
  await deliver('forward group:club private:friend 456 1');
  assert.equal(data.at(-1)[2],'转发附件');
  await deliver('reply group:club 123 回复内容');
  await deliver('poke private:friend');
  assert.equal(actions.length,2);
  const when='at 2027-02-01T20:31:00Z text ';
  await deliver(when+'private:friend 排期内容');
  await deliver(when+'group:club 取消授权');
  const cancelled=await prepare(when+'private:friend 已撤销');
  await run('confirm '+cancelled);
  await run('cancel '+cancelled);
  await app.close();
  app=await start({...opts,targets:[key]});
  at+=62000;
  await Promise.all([app.host.tick('outbox'),app.host.tick('outbox')]);
  await app.host.tick('outbox');
  await app.host.tick('outbox');
  assert.deepEqual(sent,[[key,'排期内容']]);
  assert.match(await run('list'),/权限已变更/);
  await app.close();app=await start();
  await app.host.tick('outbox');
  assert.equal(sent.length,1);
});

test('management view exposes only pending previews and expires codes before sending',async t=>{
  let at=Date.now();
  t.mock.method(Date,'now',()=>at);
  const sent=[];
  const app=await createDenia({pluginCommands:true,plugins:{outbox:opts}},(_,value)=>{sent.push(value);},()=>{},
    {identity:{...identity,self:'ui'}});
  t.after(()=>app.close());
  const run=async command=>(await app.owner.command('/outbox '+command,{confirm:true})).reply;
  const panel=()=>app.owner.view('dispatch');
  await run('text owner 春天到了');
  const [first]=panel().pending;
  assert.match(first.preview,/春天到了/);
  assert.equal(first.parts,undefined);
  assert.equal(panel().records.length,0);
  at+=300000;
  assert.match(await run('confirm '+first.id),/失效|过期/);
  assert.equal(panel().pending.length,0);
  await run('text owner 撤销');
  const [{id}]=panel().pending;
  await run('cancel '+id);
  assert.equal(panel().pending.length,0);
  assert.deepEqual(sent,[]);
  await run('text owner 最后一次');
  await run('confirm '+panel().pending[0].id);
  assert.deepEqual(sent,['最后一次']);
  assert.equal(panel().records[0].state,'accepted');
  assert.doesNotMatch(JSON.stringify(panel()),/最后一次/);
  await app.host.disable('outbox');
  assert.equal(panel(),null);
});

test('weekly and daily approvals use civil time, retain receipts and stop a series on an uncertain send',async t=>{
  let now=Date.parse('2025-10-25T23:00:00Z');
  t.mock.method(Date,'now',()=>now);
  const calls=[];
  let fail=false;
  const start=()=>createDenia({pluginCommands:true,background:true,
    plugins:{outbox:{...opts,timeZone:'Europe/London'}}},(target,text)=>{
      calls.push({target,text});
      if (fail) throw Error('UNCERTAIN');
      return {messageId:calls.length};
    },undefined,{identity:{...identity,self:'cycles'}});
  let app=await start();
  t.after(()=>app.close());
  const run=async command=>(await app.owner.command('/outbox '+command,{confirm:true})).reply;
  const approve=async command=>{
    const preview=await run(command);
    const id=preview.match(/confirm (\w+)$/)?.[1];
    assert.ok(id,preview);
    await run('confirm '+id);
    return id;
  };
  const record=id=>app.owner.view('outbox').find(x=>x.id===id);
  const tick=async stamp=>{now=Date.parse(stamp);await app.host.tick('outbox');};
  assert.match(await run('at 2026-02-30T10:00Z text owner impossible'),/未完成/);
  assert.match(await run('daily 01:30 burst owner 一 || 二'),/未完成/);
  assert.match(await run('weekly 0 10:10 text owner invalid'),/未完成/);
  const id=await approve('daily 01:30 text '+key+' 跑步');
  assert.equal(record(id).due,Date.parse('2025-10-26T00:30:00Z'));
  await tick('2025-10-26T00:30:00Z');
  assert.equal(record(id).last.state,'accepted');
  assert.equal(record(id).due,Date.parse('2025-10-27T01:30:00Z'));
  await app.close();app=await start();
  await tick('2025-10-26T01:30:00Z');
  assert.deepEqual(calls,[{target:key,text:'跑步'}]);
  const old=(await run('edit '+id+' in 100 旧草稿')).split(' ').at(-1);
  assert.equal(record(id).state,'scheduled');
  const fresh=await approve('edit '+id+' weekly 1 08:15 新的安排');
  assert.equal(record(id).state,'replaced');
  assert.match(await run('confirm '+old),/原排期已变化/);
  assert.equal(record(fresh).due,Date.parse('2025-10-27T08:15:00Z'));
  await tick('2025-10-27T11:00:00Z');
  assert.equal(calls.length,1);
  assert.equal(record(fresh).last.state,'expired');
  assert.equal(record(fresh).due,Date.parse('2025-11-03T08:15:00Z'));
  fail=true;
  await tick('2025-11-03T08:15:00Z');
  assert.equal(record(fresh).state,'unknown');
  assert.deepEqual(calls.at(-1),{target:key,text:'新的安排'});
  await tick('2025-11-10T08:15:00Z');
  assert.equal(calls.length,2);
});

test('spring gaps skip the missing day or week and tool arguments select exactly one schedule',async()=>{
  const {schedule}=await import('../src/addons/outbox/schedule.mjs');
  const {scheduleCommand}=await import('../src/channels/tools/schedules.mjs');
  const now=Date.parse('2025-03-29T23:00:00Z');
  const due=a=>schedule(scheduleCommand(a).split(' '),now,'Europe/London').due;
  assert.equal(due({repeat:'weekly',weekday:7,repeatTime:'01:15'}),Date.parse('2025-04-06T00:15:00Z'));
  assert.equal(due({repeat:'daily',repeatTime:'01:15'}),Date.parse('2025-03-31T00:15:00Z'));
  assert.equal(due({dueAt:String(now+60000)}),now+60000);
  assert.equal(due({delaySec:400}),now+400000);
  assert.throws(()=>due({delaySec:20,afterMinutes:5}),/INVALID_TIMING/);
  assert.throws(()=>due({repeat:'weekly',repeatTime:'09:20'}),/INVALID_TIMING/);
});

test('disabled transport capabilities and a reduced media limit are rejected before work or receipt reservation',async t=>{
  let now=Date.now(),rendered=0;
  t.mock.method(Date,'now',()=>now);
  const key='private:31004';
  const onebot={self:'21004',owner:'11004',peers:['31004']};
  const outbox={enabled:true,targets:[key],kinds:['voice','reply','forward','record'],delivery:true,scheduled:true};
  const sent=[];
  const start=media=>createDenia({onebot:{...onebot,media},background:true,pluginCommands:true,
    plugins:{voice:{enabled:true},outbox}},()=>assert.fail(),undefined,{
    sendMedia:(_,data)=>sent.push(data),adapters:{voice:{synthesize:async()=>{rendered++;return silentWav();}}},
    channel:()=>({action:()=>assert.fail(),inspect:async()=>[{kind:'record',buffer:silentWav()}]})});
  let app=await start({});
  t.after(()=>app.close());
  const cmd=async text=>(await app.owner.command('/outbox '+text,{confirm:true})).reply;
  assert.match(await cmd('reply '+key+' 44 回复'),/未生成/);
  assert.match(await cmd('voice '+key+' 晚安'),/未生成/);
  assert.match(await cmd('forward '+key+' '+key+' 73 1'),/未生成/);
  assert.equal(rendered,0);
  await app.close();app=await start({record:true});
  const id=(await cmd('in 30 voice '+key+' 早安')).split(' ').at(-1);
  assert.match(await cmd('confirm '+id),/排期/);
  assert.equal(rendered,1);
  await app.close();app=await start({record:true,maxBytes:100});
  assert.match(await cmd('voice '+key+' 晚安'),/大小超出/);
  now+=31000;
  await app.host.tick('outbox');
  assert.match(await cmd('verify '+id),/权限已变更/);
  assert.deepEqual(app.owner.view('outbox').find(r=>r.id===id).entries,[]);
  assert.deepEqual(sent,[]);
});
