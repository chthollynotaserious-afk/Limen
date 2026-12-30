import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';
temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const identity={owner:'me',self:'bot',provider:'proof',groups:['33333'],peers:['peer']};
const key='group:33333',target='private:peer';
const config={pluginCommands:true,background:true,plugins:{
  outbox:{enabled:true,scheduled:true,delivery:true,targets:['owner',key,target],kinds:['text','reply','burst']},
  social:{enabled:true,targets:[key,target],mode:'normal'},
}};
const query=(app,allow=true)=>{
  const scopes=allow?['messages','delivery']:['messages'];
  const server=mcpServer(app,{ownerData:true,scopes});
  return async(text,fields={})=>{
    const result=await server.handle({id:1,method:'tools/call',jsonrpc:'2.0',
      params:{name:'qq_owner_verify_sent',arguments:{text,...fields}}});
    assert.equal(result.result?.isError,false,JSON.stringify(result));
    return JSON.parse(result.result.content[0].text);
  };
};
test('evidence is tied to the actual target, channel result, time, authorized origin and erasure',async t=>{
  let at=Date.parse('2027-04-03T01:00:00.000Z');
  t.mock.method(Date,'now',()=>at);
  let send=0;
  const start=()=>createDenia(config,(_,body)=>{
    send++;
    if (body==='超时') throw Error('no receipt');
    if (body==='已拒绝') return {accepted:false};
    return {messageId:100+send};
  },()=>{},{identity,chat:async()=> '午后 去散步',channel:()=>({action:async()=>({messageId:720})})});
  let app=await start();
  t.after(()=>app.close());
  const cmd=async text=>(await app.owner.command(text,{confirm:true})).reply;
  const dispatch=async text=>{
    const draft=await cmd('/outbox '+text);
    assert.match(draft,/confirm/);
    return cmd('/outbox confirm '+draft.split(' ').at(-1));
  };
  await app.respond('你好',{surface:'web'});
  assert.equal((await query(app)('午后去散步')).status,'out_of_coverage');
  assert.match(await dispatch('text '+key+' 乌 江 A'),/受理/);
  assert.match(await dispatch('reply '+target+' 777 看这里'),/受理/);
  assert.match(await dispatch('burst owner 一起看 || 超时 || 没发过'),/回执不明/);
  assert.match(await dispatch('text owner 已拒绝'),/回执不明/);
  assert.match(await dispatch('in 7200 text '+key+' 明天去公园'),/排期/);
  await app.receive('普通来信','a',target);
  const search=query(app);
  assert.equal((await search('午后',{target})).status,'sent');
  assert.equal((await search('午后',{target:key})).receipts.length,0);
  assert.equal((await search('看这里',{target})).receipts[0].external,'720');
  assert.equal((await search('看这里',{target:key})).receipts.length,0);
  assert.equal((await search('乌江a',{target:'33333',kind:'group',exact:true})).receipts[0].external,'101');
  assert.equal((await search('乌江',{target:key})).status,'out_of_coverage');
  assert.equal((await search('乌江a',{target:key,since:new Date(at+1).toISOString()})).receipts.length,0);
  assert.equal((await search('公园',{target:key})).status,'queued');
  assert.equal((await search('一起看')).status,'sent');
  assert.equal((await search('超时')).status,'unknown');
  assert.equal((await search('已拒绝')).status,'unknown');
  assert.equal((await search('没发过',{exact:true})).status,'not_found');
  assert.equal((await query(app,false)('乌江a',{target:key})).receipts.length,0);
  assert.throws(()=>app.owner.view('verify-sent',{target:'private:unknown',text:'x'}),/BAD_REQUEST/);
  assert.throws(()=>app.owner.view('verify-sent',{target,text:'x',since:'yesterday'}),/BAD_REQUEST/);
  await app.close();
  app=await start();
  assert.equal((await query(app)('超时')).status,'unknown');
  await cmd('/social forget '+target);
  assert.equal((await query(app)('看这里',{target})).status,'out_of_coverage');
  await app.receive('/forget');
  assert.equal((await query(app)('超时')).status,'out_of_coverage');
  assert.equal((await query(app)('公园',{target:key})).scheduled.length,0);
});
test('an explicit text-retention grant enables substring checks without exposing sent bodies in summaries',async t=>{
  const app=await createDenia({...config,plugins:{outbox:{...config.plugins.outbox,retainText:true}}},
    ()=>({messageId:700}),undefined,{identity:{...identity,self:'kept'}});
  t.after(()=>app.close());
  const draft=await app.owner.command('/outbox text owner 海棠花开',{confirm:true});
  await app.owner.command('/outbox confirm '+draft.reply.split(' ').at(-1),{confirm:true});
  assert.equal((await query(app)('海棠')).status,'sent');
  assert.equal((await query(app)('海棠',{exact:true})).status,'not_found');
  assert.doesNotMatch(JSON.stringify(app.owner.view('dispatch')),/海棠/);
  assert.doesNotMatch(JSON.stringify(await query(app)('海棠')),/花开/);
});
