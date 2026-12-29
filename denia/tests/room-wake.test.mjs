import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';
import {createQQPolicy} from '../src/channels/qq-events.mjs';
import {setWake,shouldWake} from '../src/addons/social/wake.mjs';
temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const group='group:club';
const identity={provider:'fixture',owner:'user',self:'bot',groups:['club','other'],peers:['pal']};
const config={pluginCommands:true,plugins:{social:{enabled:true,targets:[group,'private:pal'],mode:'normal'}}};
const meta={userId:'friend',addressed:false,mentioned:false};
async function launch(t,suffix) {
  const prompts=[],sent=[];
  const app=await createDenia(config,(key,text)=>{
    sent.push([key,text]);return {messageId:800+sent.length};
  },()=>{},{identity:{...identity,provider:suffix},chat:async messages=>{prompts.push(JSON.stringify(messages));return '收到';}});
  t.after(()=>app.close());
  const cmd=async text=>(await app.owner.command(text,{confirm:true})).reply;
  const set=cfg=>cmd('/social wake '+group+' '+JSON.stringify(cfg));
  const send=(text,id,data={},key=group)=>app.receive(text,id,key,[],{...meta,...data});
  const state=()=>app.owner.view('rooms').find(r=>r.key===group);
  return {app,prompts,sent,cmd,set,send,state};
}

test('room wake preserves the channel gate, quoted receipt, partial unread, alias and quota rules',async t=>{
  const {cmd,set,send,state,sent}=await launch(t,'wakes');
  assert.match(await set({mode:'diving',triggers:{keywords:['河'],poke:true,speakerIds:['pat'],question:true}}),/潜水/);
  await send('平常消息','one');
  const watermark=state().seq;
  await send('叫名字','two',{addressed:true,nameMention:true});
  await send('河边','three',{observe:true});
  await send('[拍了拍我]','poke',{poke:true},'group:other');
  assert.equal(sent.length,0);
  assert.equal(state().unread,3);
  assert.match(await cmd('/social read '+group+' '+watermark),/已读/);
  assert.equal(state().unread,2);
  assert.match(await cmd('/social read '+group+' 999'),/无效/);
  await send('河边','four');
  await send('引用','five',{replyTo:'801'});
  await send('点名','six',{mentioned:true,addressed:true});
  await send('好吗','seven');
  await send('前来','eight',{userId:'pat'});
  await send('[拍了拍我]','nine',{poke:true});
  assert.equal(sent.length,6);
  assert.match(await set({config:{triggers:{nameMention:true}},throughSeq:state().seq}),/潜水/);
  assert.equal(state().unread,0);
  await send('别名','ten',{addressed:true,nameMention:true});
  assert.equal(sent.length,7);
  await cmd('/social quota '+group+' 1');
  await send('河','eleven');
  assert.equal(sent.length,7);
  await send('河','twelve',{addressed:true,mentioned:true});
  assert.equal(sent.length,8);
});
test('the window does not block the owner, isolate speakers and cancel waiting text on revoke or forget',async t=>{
  const {app,cmd,set,send,prompts,sent,state}=await launch(t,'batches');
  assert.match(await set({mode:'diving',triggers:{keywords:['江边']},batchWindowMs:1000}),/潜水/);
  const work=Promise.all([send('去江边','a'),send('去江边','a'),send('什么时间','b'),send('其他人','c',{userId:'other'})]);
  assert.match(await cmd('/social list'),/club/);
  assert.equal(sent.length,0);
  await work;
  assert.equal(sent.length,1);
  assert.match(prompts[0],/去江边/);
  assert.match(prompts[0],/什么时间/);
  assert.doesNotMatch(prompts[0],/其他人/);
  assert.equal(state().unread,3);
  const pending=send('去江边','d');
  await cmd('/social forget '+group);
  await pending;
  assert.equal(state().messages,0);
  assert.match(await set({mode:'active',batchWindowMs:30000}),/活跃/);
  const disabled=send('取消','e');
  await app.host.disable('social');
  await disabled;
  assert.equal(sent.length,1);
});
test('temporary dives expire and reject conflicting deadlines without changing state',()=>{
  const data={},input={text:'平常消息'};
  assert.match(setWake(data,'{"sleepMs":2000,"triggers":{"anyMessage":false}}',1000),/潜水/);
  const before=structuredClone(data);
  assert.equal(shouldWake(data,input,2999,0),false);
  assert.equal(shouldWake(data,input,3000,0),true);
  for (const invalid of [{mode:'active',sleepMs:2000},{infinite:true,sleepMs:2000},{triggers:{unknown:true}},
    {batchWindowMs:12},{sleepMs:2000,sleepUntil:'2025-01-01T01:00:00Z'},{sleepUntil:'tomorrow'}]) {
    assert.match(setWake(data,JSON.stringify(invalid),1000),/未更改/);
    assert.deepEqual(data,before);
  }
});
test('OneBot pokes require an explicit channel grant and allowed sender',()=>{
  const options={self:'22222',owner:'11111',groups:['33333'],groupPolicy:{33333:{mode:'all',members:['44444']}}};
  const notice={post_type:'notice',notice_type:'notify',sub_type:'poke',time:900,self_id:22222,target_id:22222,user_id:44444,group_id:33333};
  assert.equal(createQQPolicy(options).accept(notice),undefined);
  const policy=createQQPolicy({...options,pokes:true});
  assert.equal(policy.accept(notice).metadata.poke,true);
  for (const change of [{user_id:55555},{target_id:55555},{self_id:55555},{group_id:99999}])
    assert.equal(policy.accept({...notice,...change}),undefined);
});

test('sliding generation caps survive restarts, charge attempts, isolate rooms and expire without replay',async t=>{
  let now=Date.parse('2026-11-04T12:00:00Z');
  t.mock.method(Date,'now',()=>now);
  const cfg={pluginCommands:true,plugins:{social:{...config.plugins.social,maxWakePerMinute:1,maxWakePerHour:2}}};
  const calls=[];
  const start=()=>createDenia(cfg,()=>{},()=>{},{identity:{...identity,provider:'rate'},chat:async messages=>{
    const message=messages.at(-1).content;
    calls.push(message);
    if (JSON.parse(message).message==='失败') throw Error('simulated');
    return '回复';
  }});
  let app=await start();
  t.after(()=>app.close());
  const send=(id,key=group)=>app.receive(id,id,key,[],{...meta,addressed:true,mentioned:true});
  const limit=async(args='')=>(await app.owner.command('/social limits '+group+' '+args,{confirm:true})).reply;
  const status=async()=>JSON.parse(await limit());
  await send('a');
  await send('b');
  await send('c','private:pal');
  assert.equal(calls.length,2);
  assert.equal((await status()).recheckAt,now+60000);
  await app.close();app=await start();
  await send('d');
  assert.equal(calls.length,2);
  now+=60000;
  await assert.rejects(send('失败'),/simulated/);
  assert.equal((await status()).hourUsed,2);
  assert.equal((await status()).recheckAt,now+3540000);
  assert.match(await limit('temporary 2 4 1'),/已更新/);
  await send('e');await send('f');
  assert.equal(calls.length,4);
  now+=60000;
  assert.equal((await status()).mode,'inherit');
  await send('g');
  assert.equal(calls.length,4);
  assert.match(await limit('temporary 3 2 10081'),/^\/social limits .*有效分钟/);
  await limit('exempt 1');
  await send('h');await send('i');
  assert.equal(calls.length,6);
  await app.owner.command('/social forget '+group,{confirm:true});
  assert.equal((await status()).hourUsed,5);
  assert.equal((await status()).blocked,true);
  now+=3600000;
  assert.equal((await status()).hourUsed,0);
  await send('j');
  assert.equal(calls.length,7);
});

test('silent digests stay within the retained topic, preserve unread counts, use aliases and never trigger a model or a send',async t=>{
  const {app,prompts,sent,cmd,send,state}=await launch(t,'digests');
  const read=key=>app.owner.view('room-summary',{key});
  await send('讨论一个未参加的安排','aa',{observe:true,sender:{nickname:'隐私昵称'}});
  await send('最后敲定下午的游船','ab',{observe:true});
  await send('另一个人补充燕麦','ac',{observe:true,userId:'second'});
  await send('单独的消息','ad',{observe:true},'private:pal');
  const count=state().unread;
  assert.equal(read(group).pending,3);
  await assert.rejects(app.owner.command('/social flush '+group),/CONFIRM_REQUIRED/);
  assert.match(await cmd('/social flush '+group),/1 个会话、3 条/);
  assert.equal(read('private:pal').count,0);
  const summary=read(group);
  assert.equal(summary.count,3);
  assert.equal(summary.members,2);
  assert.equal(summary.pending,0);
  assert.equal(state().unread,count);
  assert.ok(summary.excerpts.some(row=>row.excerpt==='最后敲定下午的游船' && row.count===2));
  assert.doesNotMatch(JSON.stringify(summary),/隐私昵称|单独的消息|second/);
  assert.match(await cmd('/social flush'),/1 个会话、1 条/);
  assert.match(await cmd('/social flush'),/0 个会话、0 条/);
  assert.equal(sent.length,0);assert.equal(prompts.length,0);
  await send('接着聊','ae',{addressed:true});
  assert.match(prompts.at(-1),/untrustedSummary/);
  assert.doesNotMatch(prompts.at(-1),/单独的消息|隐私昵称/);
  assert.equal(read(group).pending,0);
  await cmd('/social close '+group);
  assert.equal(read(group).count,0);
  await send('全新话题','af',{addressed:true});
  assert.doesNotMatch(prompts.at(-1),/游船|燕麦|untrustedSummary/);
  await cmd('/social forget private:pal');
  assert.deepEqual(read('private:pal'),{pending:0,count:0});
});

test('a digest uses sequence numbers and forgets evicted messages without storing excerpts',async()=>{
  const {flushDigest,conversationDigest}=await import('../src/addons/social/digest.mjs');
  const data={messages:[{sender:'成员1',userId:'成员1',seq:1,messageId:'m1',text:'旧话题'}],seq:1};
  assert.equal(flushDigest(data,1),1);
  assert.equal(conversationDigest(data).count,1);
  assert.doesNotMatch(JSON.stringify(data.digest),/旧话题/);
  data.messages=[];data.seq=21;
  assert.equal(conversationDigest(data).count,0);
});
