import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome,localServer,silentWav} from './fixture.mjs';
import {accountStickers} from '../src/channels/qq-stickers.mjs';
import {reviewClient} from './approval-fixture.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const bytes='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=';
const png=Buffer.from(bytes,'base64');
const onebot={self:'20002',owner:'10001',peers:['30003'],groups:['40004'],actions:true,media:{image:true,record:true,file:true}};
const group='group:40004',peer='private:30003';

test('delivery approvals materialize actual files, stickers, synthesis and post assets only through scoped local providers',async t=>{
  const {base,calls}=await localServer(t,({url})=>{
    if (url==='/tts') return silentWav();
    if (url==='/control') return {ok:true};
    const action=new URL(url,'http://local.invalid').searchParams.get('action');
    const user={id:'201',username:'alice',name:'Alice',description:'local'};
    if (action==='profile') return {data:user};
    if (action==='media') return png;
    const message={id:'401',author_id:'201',text:'local test',attachments:{media_keys:['key']}};
    return {data:action==='post'?message:[message],includes:{users:[user],media:[{media_key:'key',type:'photo'}]}};
  });
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const targets=[group,peer],kinds=['text','reply','burst','poke','image','sticker','file','record','voice','forward','twitter'];
  const plugins={
    outbox:{enabled:true,delivery:true,scheduled:true,targets,kinds,dailyLimit:40},
    voice:{enabled:true,voiceDelivery:true,packs:[{id:'local',name:'本地声线',provider:{endpoint:base+'/tts'},control:{endpoint:base+'/control'}}]},
    stickers:{enabled:true},workspace:{enabled:true,create:true,capture:true},
    twitter:{enabled:true,reader:{endpoint:base+'/account',topics:['local'],media:true,followMode:'local',dailyLimit:60}},
  };
  const sent=[];
  const submit=(key,part)=>{
    sent.push([key,part.kind,part]);
    return {messageId:100+sent.length};
  };
  const channel={action:submit,inspect:async(key,id,mode)=>{
    assert.deepEqual([key,id,mode],[group,'81','media']);
    return [{kind:'image',buffer:png}];
  }};
  const app=await createDenia({onebot,plugins,background:true,pluginCommands:true},(to,text)=>submit(to,{kind:'text',text}),
    undefined,{channel:()=>channel,sendMedia:submit});
  const {approve,call,run,covered}=reviewClient(t,app);
  await app.receive('/tts install local');
  await app.receive('/tts activate local');
  sent.length=0;
  await approve('qq_tts_control',/已启用/);
  const {id:stickerId}=await app.owner.change('stickers',{bytes,tags:['测试']});
  for (const [name,data] of [['sample.png',png],['sample.wav',silentWav()]]) {
    const {path}=await app.owner.change('files',{action:'capture',name,bytes:data.toString('base64')});
    await app.owner.change('files',{action:'publish',path,dest:'outbox/'+name});
  }
  await app.owner.change('files',{action:'create',path:'outbox/test.txt',content:'文件'});
  const follow=async op=>{
    const preview=await approve('twitter_'+op,/\/twitter confirm/);
    assert.match(await run('/twitter confirm '+preview.split(' ').at(-1)),/已受理/);
  };
  await follow('follow');
  assert.equal((await call('twitter_get_tweet'))[0].id,'401');
  for (const [name,kind,overrides] of [
    ['qq_send_message','text'],['qq_send_group_message','text'],['qq_send_private_message','text'],
    ['qq_owner_send_message','text'],['qq_reply','reply'],['qq_send_burst','text'],['qq_send_poke','poke'],
    ['qq_send_image','image',{imageRef:'outbox/sample.png'}],['qq_send_file','file',{fileId:'outbox/test.txt'}],
    ['qq_send_audio_file','record',{fileId:'outbox/sample.wav'}],['qq_send_sticker','image',{stickerId}],
    ['qq_owner_send_sticker','image',{stickerId}],['qq_send_voice','record'],['qq_owner_send_voice','record'],
    ['denia_forward_attachment','image'],['twitter_send_media','image'],['qq_owner_schedule_message','text'],
  ]) {
    const before=sent.length;
    const preview=await approve(name,/\/outbox confirm /,overrides);
    assert.equal(sent.length,before,name);
    const confirm='/outbox confirm '+preview.split(' ').at(-1);
    const scheduled=name==='qq_owner_schedule_message';
    assert.match(await run(confirm),scheduled?/已排期/:/已受理/,name);
    if (scheduled) {
      assert.equal(sent.length,before);
      now+=1801000;
      await app.host.tick('outbox');
      await app.host.tick('outbox');
    }
    assert.match(await run(confirm),/无效/);
    assert.equal(sent.length,before+(name==='qq_send_burst'?2:1),name);
    const [key,actual,data]=sent.at(-1);
    assert.equal(key,name==='qq_send_private_message'?peer:group,name);
    assert.equal(actual,kind,name);
    if (kind==='image') assert.deepEqual(data.buffer,png);
    if (kind==='record') assert.deepEqual(data.buffer,silentWav());
    if (kind==='file') assert.equal(data.buffer.toString(),'文件');
    if (kind==='reply') assert.equal(data.id,'81');
    if (kind==='poke') assert.equal(data.id,'30003');
  }
  await follow('unfollow');
  covered('delivery');
  assert.equal(calls.filter(c=>c.url==='/tts').length,2);
  assert.equal(calls.filter(c=>c.url.includes('action=media')).length,1);
  assert.equal(calls.some(c=>!['/tts','/control'].includes(c.url)&&c.method!=='GET'),false);
});

test('sticker and Qzone approvals use current identifiers and preserve separate publication consent',async t=>{
  const config={...onebot,qzone:true,stickers:true,stickerImages:true,stickerRemarks:true};
  const stickers=accountStickers({config,verified:()=>true,request:async action=>{
    if (action==='get_login_info') return {user_id:20002};
    if (action==='fetch_custom_face_detail') return [{emoji_id:'test/star',desc:'小星星',md5:'one',base64:bytes}];
    assert.fail('Unexpected remote sticker change');
  }});
  const actions=[];
  const channel={stickers,qzone:async p=>{
    if (p.action==='list') return [{tid:'101',content:'测试',images:0}];
    actions.push(p);
    return {ok:true};
  }};
  const plugins={stickers:{enabled:true},qzone:{enabled:true,publish:true,interaction:true,targets:[peer]}};
  const app=await createDenia({onebot:config,plugins,pluginCommands:true},()=>assert.fail(),undefined,{channel:()=>channel});
  const {approve,call,run,covered}=reviewClient(t,app);
  await approve('denia_sync_stickers',/已同步/);
  const {id:stickerId}=(await call('qq_list_stickers')).find(s=>s.id.startsWith('qq-'));
  await approve('denia_cache_sticker',/已缓存/,{stickerId});
  await approve('qq_set_sticker_remark',/已更新/,{stickerId});
  await approve('qq_sticker_note',/已更新/,{stickerId});
  await approve('qq_sticker_manage',/已更新/,{stickerId});
  const [sticker]=await call('qq_list_stickers',{favorites:true});
  assert.deepEqual([sticker.remark,sticker.note],['今晚','星星']);
  assert.equal(sticker.available,true);
  await approve('qq_collect_sticker',/单独上传/);
  await run('/sticker cancel');
  assert.match(await call('qq_qzone_list'),/101 测试/);
  for (const action of ['like','comment','publish']) {
    const count=actions.length;
    const prompt=await approve('qq_qzone_'+(action==='publish'?'request_publish':action),/\/qzone confirm /);
    assert.equal(actions.length,count);
    const confirm='/qzone confirm '+prompt.split(' ').at(-1);
    assert.match(await run(confirm),/已受理/);
    assert.match(await run(confirm),/无效/);
    assert.equal(actions.length,count+1);
    assert.equal(actions.at(-1).action,action);
  }
  assert.equal(actions.at(-1).visibility,'private');
  covered('accounts');
});
