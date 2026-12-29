import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';
import {createQQPolicy} from '../src/channels/qq-events.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const identity={provider:'test',self:'bot',owner:'user',groups:['club','other','unlisted'],peers:['pal']};
const targets=['group:club','group:other','private:pal'];
const config={pluginCommands:true,plugins:{social:{enabled:true,targets}}};
const meta={userId:'7654321',sender:{nickname:'同名'},addressed:true};
const observe={...meta,addressed:false,observe:true};

test('observing an allowed group never bypasses mention, member, command, media or cooldown policy',()=>{
  let at=200;
  const policy=createQQPolicy({self:'22222',owner:'11111',groups:['33333'],groupPolicy:{33333:{
    observe:true,members:['44444'],cooldownMs:25}}},()=>at);
  const event={post_type:'message',message_id:99,self_id:22222,group_id:33333,user_id:44444,message_type:'group',
    message:[{type:'reply',data:{id:44}},{type:'text',data:{text:'路过'}},{type:'image',data:{file:'x'}}]};
  const accepted=policy.accept(event);
  assert.equal(accepted.metadata.observe,true);
  assert.equal(accepted.metadata.replyTo,'44');
  assert.deepEqual(accepted.media,[]);
  assert.equal(policy.accept({...event,user_id:55555}),undefined);
  assert.equal(policy.accept({...event,message:[{type:'text',data:{text:'/forget'}}]}),undefined);
  event.message.pop();
  event.message.push({type:'at',data:{qq:22222}});
  assert.equal(policy.accept(event).metadata.observe,false);
  assert.equal(policy.accept(event).metadata.observe,true);
  at+=25;
  assert.equal(policy.accept(event).metadata.observe,false);
});

test('room aliases, quotes, unread, policy, history, delivery and erasure survive restart without leaking private state',async t=>{
  const outgoing=[],prompts=[];
  const start=cfg=>createDenia(cfg,(key,text)=>outgoing.push({key,text}),()=>{},{identity,
    chat:async messages=>{prompts.push(JSON.stringify(messages));return '要不要我帮你查一下？';}});
  let app=await start(config);
  t.after(()=>app.close());
  const command=async action=>(await app.owner.command('/social '+action,{confirm:true})).reply;
  const send=(s,id,m=meta,key=targets[0])=>app.receive(s,id,key,[],m);
  await app.receive('/remember 主人私人内容');
  await send('散步去江边','a',observe);
  await send('散步去江边','a',observe);
  await send('/forget','bad');
  await send('无关的路人','u',observe,'group:unlisted');
  assert.equal(prompts.length,0);
  assert.match(await command('unread'),/未读 1/);
  await send('在哪集合？','b',{...meta,userId:'7654322',replyTo:'a'});
  const first=prompts.at(-1);
  assert.match(first,/散步去江边/);
  assert.match(first,/成员2/);
  assert.match(first,/成员1/);
  assert.doesNotMatch(first,/765432|同名|无关|主人私人内容/);
  assert.equal((await command('members group:club')).match(/同名/g)?.length,2);
  assert.match(await command('history group:club'),/Denia/);
  await send('只在第二群出现','c',meta,targets[1]);
  await send('朋友私聊','d',meta,targets[2]);
  for (const value of prompts.slice(-2)) assert.doesNotMatch(value,/集合|散步|主人私人/);
  await command('mode group:club mention');
  await send('不点名','e',{...meta,addressed:false});
  assert.equal(prompts.length,3);
  await command('mode group:club silent');
  await command('read group:club');
  await app.close();
  app=await start(config);
  await send('第二群重放','c',meta,targets[1]);
  await send('静音','f');
  assert.equal(prompts.length,3);
  assert.match(await command('state group:club'),/"unread":1/);
  assert.match(await command('forget group:club'),/已清除/);
  assert.match(await command('history group:club'),/暂无/);
  assert.match(await command('history group:other'),/只在第二/);
  assert.match(await command('state group:club'),/silent/);
  await command('mode group:club normal');
  await send('新内容','g');
  assert.doesNotMatch(prompts.at(-1),/散步|集合|静音|第二群|朋友私聊/);
  await app.close();
  app=await start({});
  await send('停用后旁听','h',observe);
  assert.equal(prompts.length,4);
  await send('不用插件','i');
  assert.doesNotMatch(prompts.at(-1),/散步|集合|停用后旁听/);
  assert.equal(outgoing.filter(o=>o.key===targets[0]).length,3);
});
test('owner and disallowed peers never qualify for the room recorder',async()=>{
  for (const key of ['private:user','private:stranger']) {
    await assert.rejects(createDenia({...config,plugins:{social:{enabled:true,targets:[key]}}},()=>{},()=>{},{identity}),/social/);
  }
});

test('a nickname is not a QQ mention, and explicit group size metadata follows authorised contacts',()=>{
  const rules=createQQPolicy({self:22222,owner:11111,groups:['33333'],groupPolicy:{33333:{aliases:['测试员']}}});
  const event={post_type:'message',message_id:100,self_id:22222,group_id:33333,user_id:44444,message_type:'group',
    message:[{type:'text',data:{text:'测试员 大家晚上好'}}]};
  rules.groupSize('33333',202);
  const alias=rules.accept(event);
  assert.ok(alias.metadata.addressed);
  assert.equal(alias.metadata.mentioned,false);
  assert.equal(alias.metadata.memberCount,202);
  event.message.push({type:'at',data:{qq:22222}});
  assert.equal(rules.accept(event).metadata.mentioned,true);
});

test('group tiers, real mentions, scoped guides, limits and outreach checks persist across restarts',async t=>{
  const outgoing=[],prompts=[];
  const cfg={pluginCommands:true,plugins:{social:{enabled:true,targets,mode:'normal',dailyLimit:1},
    'room-outreach':{enabled:true,targets:[targets[0]]}}};
  const open=()=>createDenia(cfg,(key,text)=>outgoing.push({key,text}),undefined,{identity:{...identity,owner:'new-owner',provider:'limits'},
    chat:async messages=>{prompts.push(JSON.stringify(messages));return '回应消息';}});
  let app=await open();
  t.after(()=>app.close());
  const cmd=async text=>{await app.receive(text);return outgoing.at(-1).text;};
  const receive=(event,key=targets[0],mentioned=false,extra={})=>app.receive('聊聊吧',event,key,[],{...meta,mentioned,...extra});
  const state=()=>app.owner.view('rooms').find(r=>r.key===targets[0]).limits;
  await cmd('/social guide group:club 轻声回答 只说一段');
  await receive('1');
  assert.match(prompts.at(-1),/轻声回答 只说一段/);
  assert.equal(state().used,1);
  assert.ok(state().exceeded);
  await cmd('/room draft group:club');
  assert.equal(prompts.length,1);
  await receive('2');
  assert.equal(prompts.length,1);
  await receive('other',targets[1]);
  assert.doesNotMatch(prompts.at(-1),/轻声回答/);
  await app.close();
  app=await open();
  await receive('3');
  assert.equal(prompts.length,2);
  await receive('4',targets[0],true);
  assert.equal(state().used,2);
  assert.equal(prompts.length,3);
  await cmd('/social quota group:club reset');
  await receive('5',targets[0],false,{memberCount:200});
  assert.equal(state().reason,'members');
  assert.equal(prompts.length,3);
  await cmd('/social tier group:club small');
  await receive('6');
  assert.equal(prompts.length,4);
  await cmd('/social quota group:club 0');
  await cmd('/social rate group:club 0');
  await receive('7');
  assert.equal(prompts.length,4);
  await receive('8',targets[0],true);
  assert.equal(prompts.length,5);
  await cmd('/social forget group:club');
  assert.equal(state().used,2);
  assert.equal(state().guide,'');
  assert.equal(state().probability,0);
  await cmd('/social mode group:club silent');
  await receive('9',targets[0],true);
  assert.equal(prompts.length,5);
});

test('activity windows expire and grants reset on London calendar days',async()=>{
  const {roomLimits}=await import('../src/addons/social/policy.mjs');
  const limits=roomLimits({activeWindowMs:600000,activeMessageThreshold:5,largeThreshold:200,dailyLimit:1});
  const data={people:{}};
  const midnight=Date.parse('2025-07-20T23:00:00.000Z');
  const now=midnight-1;
  for (let i=4;i>=0;i--) limits.note(data,now-i,10);
  assert.equal(limits.view(data,now).reason,'activity');
  assert.equal(limits.permits(data,now,'normal',false),false);
  assert.equal(limits.permits(data,now,'normal',true),true);
  limits.reserve(data,now);
  assert.equal(limits.view(data,now).remaining,0);
  assert.equal(limits.view(data,midnight).remaining,1);
  assert.equal(limits.view(data,now+600000).large,false);
  const fold=Date.parse('2025-10-26T00:30:00Z');
  limits.reserve(data,fold);
  assert.equal(limits.view(data,fold+3600000).remaining,0);
});
