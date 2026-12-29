import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';
temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const bytes='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=';
const png=Buffer.from(bytes,'base64');
const media=[{kind:'image',buffer:png}];
const config={pluginCommands:true,plugins:{stickers:{enabled:true,recent:true,automatic:true},outbox:{
  enabled:true,targets:['owner'],kinds:['sticker'],delivery:true,
}}};
async function open(t,self) {
  const sent=[];
  const identity={owner:'me',provider:'stickers',self,peers:['other']};
  const app=await createDenia(config,()=>{},()=>{},{identity,chat:async()=>'真棒！',
    sendMedia:async(key,item)=>{sent.push([key,item]);return {messageId:55};}});
  t.after(()=>app.close());
  const server=mcpServer(app,{ownerData:true,proposals:true,scopes:['media','messages']});
  const command=async text=>(await app.owner.command(text,{confirm:true})).reply;
  const call=async (name,args={})=>server.handle({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}});
  const tool=async(...args)=>{
    const result=await call(...args);
    assert.equal(result.result?.isError,false,JSON.stringify(result));
    return JSON.parse(result.result.content[0].text);
  };
  const approve=async(...args)=>{
    const proposal=await tool(...args);
    assert.equal(proposal.executed,false);
    return command('/review approve '+proposal.id);
  };
  return {app,sent,tool,call,command,approve};
}

test('recent image capture is private, bounded, expiring, never saved until owner confirmation and cleared on forget',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const {app,tool,call,approve}=await open(t,'capture');
  const recent=()=>tool('denia_recent_images');
  await app.receive('看这里','g','private:other',media);
  assert.deepEqual(await recent(),[]);
  await app.receive('看这里','first','private:me',media);
  assert.equal((await recent())[0].id,'first');
  assert.deepEqual(await tool('qq_list_stickers'),[]);
  now+=900001;
  assert.deepEqual(await recent(),[]);
  assert.equal((await call('qq_collect_sticker',{messageId:'first'})).result.isError,true);
  for (let i=1;i<=10;i++) await app.receive('图片','m'+i,'private:me',media);
  assert.equal((await recent()).length,8);
  assert.equal((await call('qq_collect_sticker',{messageId:'m3',key:'private:other'})).error.code,-32602);
  assert.match(await approve('qq_collect_sticker',{messageId:'m3',remark:'收藏',keywords:['好耶'],content:'合成像素'}),/已收藏/);
  assert.equal((await recent()).length,7);
  assert.equal((await tool('qq_list_stickers',{query:'像素'})).length,1);
  await app.host.restart('stickers');
  assert.deepEqual(await recent(),[]);
  assert.equal((await tool('qq_list_stickers')).length,1);
  await app.receive('','again','private:me',media);
  await app.receive('/forget');
  assert.deepEqual(await recent(),[]);
  assert.deepEqual(await tool('qq_list_stickers'),[]);
});
test('annotations, explicit use feedback and reversible hiding control automatic selection and outstanding outbox drafts',async t=>{
  const {app,sent,tool,call,command,approve}=await open(t,'annotations');
  const upload=body=>app.owner.change('stickers',body);
  await assert.rejects(upload({bytes:'Zm9v',tags:['bad']}),/UPDATE_REJECTED/);
  const {id}=await upload({bytes,tags:['测试']});
  const action=action=>approve('qq_sticker_manage',{stickerId:id,action});
  const note=patch=>approve('qq_sticker_note',{stickerId:id,...patch});
  const get=()=>app.owner.view('stickers')[0];
  assert.match(await note({note:'看图',emotion:'赞',content:'一个像素',usage:'朝气',keywords:['厉害']}),/已更新/);
  assert.equal((await tool('qq_list_stickers',{query:'厉害'}))[0].emotion,'赞');
  assert.match(await note({preferenceFeedback:'negative'}),/未更改/);
  await app.receive('/sticker send 太好了');
  assert.equal(sent.length,1);
  assert.match(await note({preferenceFeedback:'negative',preferenceContext:'daily'}),/已更新/);
  assert.equal(get().preference,'negative');
  await app.receive('一起聊聊');
  assert.equal(sent.length,1);
  await action('favorite');
  assert.equal((await tool('qq_sticker_manage',{action:'stats'})).favorites,1);
  const preview=async()=>(await command('/outbox sticker owner '+id)).split(' ').at(-1);
  const draft=await preview();
  assert.match(draft,/^[a-z0-9]{12}$/);
  await action('disable');
  assert.equal(get().available,false);
  assert.equal((await call('qq_get_sticker_image',{stickerId:id})).result.isError,true);
  assert.match(await command('/outbox confirm '+draft),/权限已变更/);
  assert.equal(sent.length,1);
  await action('enable');await action('delete');
  assert.deepEqual(await tool('qq_list_stickers'),[]);
  assert.equal((await tool('qq_list_stickers',{includeHidden:true}))[0].hidden,true);
  await action('restore');
  assert.equal(get().available,true);
  assert.match(await command('/outbox confirm '+await preview()),/通道已受理/);
  assert.equal(sent.length,2);
  assert.deepEqual(sent.at(-1)[1].buffer,png);
  const last=await preview();
  await app.host.disable('stickers');
  assert.match(await command('/outbox confirm '+last),/权限已变更/);
  assert.equal(sent.length,2);
});
