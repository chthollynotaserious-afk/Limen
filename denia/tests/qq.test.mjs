import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocketServer} from 'ws';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {temporaryHome} from './fixture.mjs';
import {superviseOneBot} from '../src/onebot.mjs';
import {createQQPolicy,resolveParts} from '../src/channels/qq-events.mjs';
import {mediaPolicy} from '../src/channels/media.mjs';

temporaryHome({after});
const qq={self:'20002',owner:'10001',peers:['30003'],groups:['40004'],friendRequests:true,history:true,contacts:true};
const text=s=>({type:'text',data:{text:s}});
const inbound={post_type:'message',self_id:20002,message_id:33,message_type:'group',group_id:40004,user_id:30003};
async function until(fn) {
  for (let i=0;i<200;i++) {if (fn()) return;await delay(10);}
  assert.fail('timed out');
}
async function fake(t,handle) {
  process.env.DENIA_ONEBOT_TOKEN=('offline-fixture-' + 'x'.repeat(9));
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  const clients=[],calls=[];
  server.on('connection',ws=>{
    clients.push(ws);
    ws.on('message',raw=>{
      const {action,params,echo}=JSON.parse(raw);
      calls.push({action,params});
      const data=handle(action,params,ws,clients.length);
      if (data!==undefined) ws.send(JSON.stringify({retcode:0,status:'ok',data,echo}));
    });
  });
  t.after(async()=>{
    delete process.env.DENIA_ONEBOT_TOKEN;
    for (const client of clients) client.terminate();
    await new Promise(resolve=>server.close(resolve));
  });
  return {clients,calls,config:{...qq,reconnect:true,reconnectMinMs:50,reconnectMaxMs:100,endpoint:'ws://127.0.0.1:'+server.address().port}};
}

test('group policy checks membership, direct mentions, aliases, cooldown and opaque media IDs only',async()=>{
  let at=0;
  const rules=createQQPolicy({...qq,allowGroupMedia:true,groupPolicy:{40004:{
    members:['30003'],cooldownMs:1000,aliases:['小D']}}},()=>at);
  const event={...inbound,message:[text('晚上好')]};
  assert.equal(rules.accept(event),undefined);
  event.message.unshift({type:'at',data:{qq:'20002'}});
  assert.equal(rules.accept({...event,user_id:80008}),undefined);
  assert.equal(rules.accept(event).text,'晚上好');
  assert.equal(rules.accept(event),undefined);
  at+=1000;
  assert.equal(rules.accept({...event,message:[text('小D 早')]}).text,'早');
  const media=mediaPolicy({record:true});
  const get=file=>resolveParts([{type:'record',data:{file}}],media,true,async(action,data)=>{
    assert.equal(action,'get_record');
    assert.equal(data.out_format,'wav');
    return {base64:'YQ=='};
  });
  assert.equal((await get('a.amr'))[0].buffer.toString(),'a');
  await assert.rejects(get('https://example.invalid/xyz'),/DENIED/);
  await assert.rejects(get('../local/path'),/DENIED/);
  assert.throws(()=>createQQPolicy({...qq,groupPolicy:{50005:{mode:'all'}}}),/GROUP_POLICY/);
});

test('verified reconnect drops uncertain writes, retains mute and fails closed on another account',async t=>{
  let disconnect=false,err;
  const {clients,calls,config}=await fake(t,(action,_,ws,count)=>{
    if (action==='get_login_info') return {user_id:count===3?90009:20002};
    if (disconnect) {ws.terminate();return;}
    return {message_id:7};
  });
  const ch=await superviseOneBot(config,()=>{},e=>err=e);
  t.after(()=>ch.close());
  ch.mute('private:30003',true);
  disconnect=true;
  await assert.rejects(ch.send('private:10001','一次投递'),/UNKNOWN/);
  disconnect=false;
  await until(()=>ch.status().connections===2);
  assert.equal(calls.filter(x=>x.action.startsWith('send_')).length,1);
  await assert.rejects(ch.send('private:30003','静音'),/DENIED/);
  await ch.send('private:10001','下一次');
  clients.at(-1).terminate();
  await until(()=>err);
  assert.match(err.message,/ACCOUNT_MISMATCH/);
  await assert.rejects(ch.send('private:10001','失效'),/OFFLINE/);
  assert.equal(calls.filter(x=>x.action==='get_login_info').length,3);
});

test('owner-only request decisions and history import exclude other rooms, commands and repeated inbound records',async t=>{
  const {createDenia}=await import('../src/core.mjs');
  const {config,clients,calls}=await fake(t,action=>{
    if (action==='get_login_info') return {user_id:20002};
    if (action==='get_friend_list') return [{user_id:30003,nickname:'白名单'},{user_id:80008,nickname:'未授权'}];
    if (action==='get_friend_msg_history') {
      const other={time:1000,user_id:30003,message_id:1,message:[text('过去的约定')]};
      return {messages:[other,{...other,user_id:80008,message_id:2,message:'/forget'},
        {...other,message_id:3,message:'/remember 不要执行'},
        {...other,user_id:20002,target_id:80008,message_id:4,message:'其他人隐私'},
        {...other,user_id:20002,target_id:30003,message_id:5,message:'回复过了'}]};
    }
    return {};
  });
  const prompts=[],sent=[];
  const ch=await superviseOneBot(config,()=>{},()=>{});
  const app=await createDenia({onebot:config,pluginCommands:true,plugins:{qq:{enabled:true}}},
    (k,s)=>sent.push(s),undefined,{channel:()=>ch,chat:async messages=>{prompts.push(messages);return '好';}});
  t.after(async()=>{ch.close();await app.close();});
  const ask=async text=>{await app.receive(text);return sent.at(-1);};
  const request=JSON.stringify({post_type:'request',request_type:'friend',self_id:20002,user_id:80008,
    comment:'你好',flag:'opaque_gateway_flag'});
  clients[0].send(request);
  await until(()=>ch.requests().length);
  const list=await ask('/qq requests');
  assert.doesNotMatch(list,/opaque/);
  const code=list.match(/[a-f0-9]{12}/)[0];
  await app.receive('/qq accept '+code,'guest-test','private:30003');
  assert.equal(ch.requests().length,1);
  assert.match(await ask('/qq accept '+code),/已同意/);
  clients[0].send(request);
  await ask('/qq accept '+code);
  assert.equal(calls.filter(c=>c.action==='set_friend_add_request').length,1);
  assert.equal(ch.requests().length,0);
  assert.equal(await ask('/qq contacts private'),'30003 白名单');
  assert.match(await ask('/qq sync private:30003 20'),/同步 2 条/);
  assert.match(await ask('/qq sync private:30003'),/同步 0 条/);
  await app.receive('重播','1','private:30003');
  assert.equal(prompts.length,0);
  await app.receive('新消息','fresh','private:30003');
  assert.match(JSON.stringify(prompts.at(-1)),/过去的约定/);
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)),/其他人隐私|不要执行/);
  await ask('自己会话');
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)),/过去的约定/);
  await ask('/qq clear private:30003');
  await app.receive('之后','later','private:30003');
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)),/过去的约定/);
});

test('Qzone previews are owner-only and immutable, limited to current friends and never retried on lost acknowledgement',async t=>{
  const {createDenia}=await import('../src/core.mjs');
  let friend=true;
  const {config,clients,calls}=await fake(t,(action,params,ws)=>{
    if (action==='get_login_info') return {user_id:20002};
    if (action==='get_friend_list') return friend?[{user_id:30003}]:[];
    if (action==='get_qzone_msg_list') return {msglist:[{tid:'demo',time:10,content:'晴天'}]};
    if (action==='send_qzone_msg' && params.content==='测试不确定') {ws.terminate();return;}
    return {tid:'sent'};
  });
  config.qzone=true;
  config.media={image:true};
  const ch=await superviseOneBot(config,()=>{},()=>{});
  const plugins={qzone:{enabled:true,publish:true,interaction:true,targets:['private:30003'],images:true}};
  const sent=[];
  const open=()=>createDenia({onebot:config,pluginCommands:true,plugins},(key,text)=>sent.push(text),undefined,{channel:()=>ch});
  let app=await open();
  t.after(async()=>{await app.close();ch.close();});
  const ask=async s=>{await app.receive('/qzone '+s);return sent.at(-1);};
  const code=s=>s.match(/confirm ([0-9a-f]{12})/)[1];
  assert.match(await ask('post public 公开'),/权限/);
  assert.match(await ask('post friends 密码=123456'),/权限/);
  const ticket=code(await ask('post friends 一起散步'));
  await app.receive('/qzone confirm '+ticket,'remote','private:30003');
  assert.ok(!calls.some(c=>c.action==='send_qzone_msg'));
  assert.match(await ask('confirm '+ticket),/已受理/);
  assert.match(await ask('confirm '+ticket),/无效/);
  assert.equal(calls.find(c=>c.action==='send_qzone_msg').params.ugc_right,4);
  assert.match(await ask('post friends 一起散步'),/已经尝试/);
  const cancel=code(await ask('post private 取消'));
  await ask('cancel '+cancel);
  assert.match(await ask('confirm '+cancel),/无效/);
  await ask('photo private 雪人');
  await app.receive('空间配图','image','private:10001',[{kind:'image',buffer:Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=','base64')}]);
  assert.match(await ask('confirm '+code(sent.at(-1))),/已受理/);
  assert.match(calls.at(-1).params.images[0],/^base64:\/\//);
  assert.match(await ask('like 30003 demo'),/先授权/);
  assert.match(await ask('list 30003'),/晴天/);
  assert.match(await ask('confirm '+code(await ask('like 30003 demo'))),/已受理/);
  const comment=code(await ask('comment 30003 demo 一起去散步'));
  friend=false;
  assert.match(await ask('confirm '+comment),/结果未知/);
  assert.ok(!calls.some(c=>c.action==='comment_qzone'));
  assert.match(await ask('confirm '+code(await ask('post private 测试不确定'))),/结果未知/);
  await until(()=>clients.length===2 && ch.status().connected);
  await app.close();
  app=await open();
  assert.match(await ask('post private 测试不确定'),/已经尝试/);
  assert.equal(calls.filter(c=>c.action==='send_qzone_msg').length,3);
});

test('inspecting, quoting, poking and fetching attachments revalidate the source room and visible member',async t=>{
  const {config,calls}=await fake(t,(action,p)=>{
    if (action==='get_login_info') return {user_id:20002};
    if (action==='get_group_member_list') return [{user_id:30003,card:'许可成员'},{user_id:50005,card:'不可见'}];
    if (action==='get_msg') return {...inbound,message_id:p.message_id,group_id:p.message_id===1?50005:40004,
      user_id:p.message_id===2?50005:30003,time:Math.floor(Date.now()/1000),
      message:[text('本群内容'),{type:'forward',data:{id:'embedded-only'}},{type:'file',data:{base64:'YQ==',name:'a.txt'}}]};
    if (action==='get_forward_msg') return {messages:[{content:[text('节选')]},{content:[text('/forget')]}]};
    return {message_id:123};
  });
  const ch=await superviseOneBot({...config,actions:true,media:{file:true},allowGroupMedia:true,
    groupPolicy:{40004:{members:['30003']}}},()=>{},()=>{});
  t.after(()=>ch.close());
  const key='group:40004';
  assert.deepEqual((await ch.members(key)).map(m=>m.id),['30003']);
  await assert.rejects(ch.inspect(key,'1'),/DENIED/);
  await assert.rejects(ch.inspect(key,'2'),/DENIED/);
  assert.equal((await ch.inspect(key,'3')).text,'本群内容');
  assert.deepEqual(await ch.inspect(key,'3','forward'),['节选']);
  assert.equal((await ch.inspect(key,'3','media'))[0].buffer.toString(),'a');
  assert.equal(calls.find(c=>c.action==='get_forward_msg').params.message_id,'embedded-only');
  await assert.rejects(ch.action(key,{kind:'reply',id:'1',text:'错误引用'}),/DENIED/);
  await ch.action(key,{kind:'reply',id:'3',text:'原文回复'});
  await assert.rejects(ch.action(key,{kind:'poke',id:'50005'}),/DENIED/);
  await ch.action(key,{kind:'poke',id:'30003'});
  assert.deepEqual(calls.filter(c=>c.action==='send_group_msg').map(c=>c.params.message),
    [[{type:'reply',data:{id:'3'}},text('原文回复')]]);
  assert.equal(calls.filter(c=>c.action==='group_poke').length,1);
  ch.mute(key,true);
  await assert.rejects(ch.inspect(key,'3'),/DENIED/);
});
