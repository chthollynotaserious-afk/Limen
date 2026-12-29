import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';
temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
async function start(t,allowChanges) {
  const app=await createDenia({pluginCommands:true,evolution:true,life:true,plugins:{world:{enabled:true,allowChanges}}},()=>{});
  t.after(()=>app.close());
  const server=mcpServer(app,{ownerData:true,proposals:true,scopes:['activity']});
  const call=(action,args={})=>server.handle({id:1,method:'tools/call',jsonrpc:'2.0',params:{name:'qq_home',arguments:{action,...args}}});
  const get=async(...args)=>{
    const response=await call(...args);
    assert.equal(response.result?.isError,false,JSON.stringify(response));
    return response.result.content[0].text;
  };
  const approve=async(...args)=>{
    const req=JSON.parse(await get(...args));
    assert.equal(req.executed,false);
    return (await app.owner.command('/review approve '+req.id,{confirm:true})).reply;
  };
  return {call,get,approve,app};
}
test('read-only world accepts catalogues and filtered wardrobes with no purchase grant',async t=>{
  const {get,call}=await start(t,false);
  assert.match(await get('wardrobe',{season:'冬'}),/已按条件筛选/);
  assert.match(await get('shop',{category:'decoration'}),/warm_desk_lamp/);
  assert.equal((await call('buy',{itemId:'warm_desk_lamp'})).error.code,-32602);
});
test('owner reviews simulated purchases, room placement, moves, storage and savings only once',async t=>{
  const {get,call,approve,app}=await start(t,true);
  const itemId='warm_desk_lamp';
  const before=await get('wallet');
  const proposal=JSON.parse(await get('buy',{itemId,quantity:1}));
  assert.equal(await get('wallet'),before);
  const submit=async()=>(await app.owner.command('/review approve '+proposal.id,{confirm:true})).reply;
  assert.match(await submit(),/买了/);
  assert.match(await submit(),/不存在/);
  assert.notEqual(await get('wallet'),before);
  const reply=await approve('place',{itemId,zone:'study_corner'});
  assert.match(reply,/摆好了/);
  const objectId=reply.match(/warm_desk_lamp-\d+/)?.[0];
  assert.ok(objectId);
  assert.match(await approve('move',{objectId,zone:'bed_area'}),/台灯|移动|挪/);
  assert.match(await approve('remove',{objectId,mode:'store'}),/收回|仓库/);
  assert.match(await approve('deposit',{amount:1}),/存入|储蓄|存了/);
  assert.match(await approve('withdraw',{amount:1}),/取出|储蓄|取了/);
  assert.equal((await call('buy',{itemId:'a /grant'})).error.code,-32602);
  assert.equal((await call('move',{objectId})).result.isError,true);
  assert.equal((await call('wallet',{amount:1})).result.isError,true);
});
