import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';
import {sampleMedia,zip} from './fixture-media.mjs';
import {fullProfile} from './full-profile.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';

const bytes='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=';
const png=Buffer.from(bytes,'base64');
function gateway({url}) {
  const {pathname,searchParams}=new URL(url,'http://local.invalid');
  const action=searchParams.get('action');
  if (pathname==='/web') return {results:[{title:'本地资料',content:'文字',url:'https://example.org/'}]};
  if (pathname==='/page') return Buffer.from('<html><title>本地</title><p>仅供隔离验收</p></html>');
  if (pathname==='/image') return {data:[{b64_json:bytes}]};
  if (pathname==='/posts') {
    const alice={id:'201',username:'alice',name:'Alice',description:'local'};
    if (action==='profile') return {data:alice};
    const message={id:'401',author_id:'201',text:'local test',attachments:{media_keys:['key']}};
    return {data:action==='post'?message:[message],includes:{users:[alice],media:[{media_key:'key',type:'photo'}]}};
  }
  return {};
}
async function seed(app,requests) {
  const run=async text=>(await app.owner.command(text,{confirm:true})).reply;
  const {id}=await app.owner.change('stickers',{bytes,tags:['测试']});
  requests.qq_get_sticker_image.stickerId=id;
  requests.read_diary.id=(await run('/entry add 测试手记')).split(' ').at(-1);
  requests.qzone_draft_preview.id=requests.qzone_draft_read.id=(await run('/entry draft friends 一张明信片')).split(' ').at(-1);
  const prompt=await run('/selfie 看书');
  await run('/selfie confirm '+prompt.match(/confirm ([a-f0-9]{12})/)?.[1]);
  requests.denia_album_image.id=app.owner.view('album')[0]?.id;
  await app.owner.change('files',{action:'create',path:'notes/test.txt',content:'测试'});
  const capture=(name,buffer)=>app.owner.change('files',{action:'capture',name,bytes:buffer.toString('base64')});
  const {sample,gif}=sampleMedia();
  await capture('sample.mp4',sample);
  await capture('test.gif',gif);
  await capture('test.zip',zip('t.txt','测试'));
  await capture('test.csv',Buffer.from('a,b\n'+('1,'+'内容'.repeat(60)+'\n').repeat(150)));
  const task=await run('/pc begin read,write,word 临时记录');
  await run('/pc grant '+task.split(' ').at(-1));
  await run('/pc write a.txt 测试');
  await run('/pc word_open new');
  await run('/pc word_insert end 测试');
  for (let i=0;i<14;i++) await app.respond('本地历史测试'+i+'星星'.repeat(510));
}

test('every advertised MCP tool handles a representative request with synthetic owner data and isolated adapters',async t=>{
  if (['ffmpeg','ffprobe'].some(cmd=>spawnSync(cmd,['-version']).error)) return t.skip('FFmpeg tools unavailable');
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {base,calls}=await localServer(t,gateway);
  const config=fullProfile(base);
  config.onebot.avatar=true;
  config.plugins.voice.packs=[{id:'local',name:'本地声线',provider:{endpoint:base+'/speech'}}];
  config.plugins.desktop.features=['read','write','word'];
  config.plugins.gmail={enabled:true,backgroundWatch:false,mailbox:{read:true,drafts:true,organize:true,recipients:['sample@example.org']}};
  config.plugins.qzone.targets=['private:30003'];
  config.plugins.twitter.reader.watchlist=['alice'];
  const message={id:'a1',labelIds:['INBOX'],snippet:'本地测试',payload:{headers:[{name:'Subject',value:'测试'}]}};
  const client={profile:async()=>({emailAddress:'test@example.org',messagesTotal:1}),list:async()=>({messages:[{id:'a1'}]}),meta:async()=>message,full:async()=>message};
  const sent=[];
  const channel={status:()=>({connected:true}),avatar:async()=>png,contacts:()=>[{id:'40004',name:'测试群'}],
      members:()=>[{id:'30003',name:'测试',role:'member'}],
      inspect:(key,id,mode)=>mode==='media'?[{kind:'image',buffer:png}]:{id,text:'测试'},
      qzone:()=>[{tid:'101',content:'测试',images:0}]};
  const app=await createDenia(config,(_,s)=>sent.push(s),()=>{},{chat:async()=> '已收悉',sendMedia:(_,m)=>sent.push(m),
    adapters:{perception:{transcribe:async()=>'合成'},gmail:{client}},
    channel:()=>channel});
  const rpc=mcpServer(app,config.tools);
  t.after(async()=>{rpc.close();await app.close();});
  const requests=JSON.parse(fs.readFileSync(new URL('./contracts/tool-requests.json',import.meta.url),'utf8'));
  const tools=(await rpc.handle({jsonrpc:'2.0',id:1,method:'tools/list'})).result.tools;
  assert.deepEqual(tools.map(t=>t.name).sort(),Object.keys(requests).sort());
  await seed(app,requests);
  const reads={
    denia_recall:/本地历史测试/,qq_owner_recall:/本地历史测试/,qq_list_groups:/40004 测试群/,
    qq_get_group_members:/30003 测试/,gmail_status:/已连接/,gmail_list:/测试/,gmail_read:/测试/,
    qq_list_voices:/本地声线/,qq_qzone_list:/101 测试/,qzone_draft_read:/一张明信片/,
    qzone_draft_preview:/一张明信片/,qzone_draft_list:/一张明信片/,pc_list_dir:/a\.txt/,
    pc_read_text:/^测试$/,pc_word_read:/normal.*测试/,qq_home:/生活模拟/,
  };
  const expectImages=new Set(['qq_get_message_images','qq_get_self_image','qq_get_sticker_image','denia_album_image',
    'vw_sheet','vw_grid','vw_gif','vw_seq','vw_read']);
  let serial=1,reviewed=0,denied=0;
  const invalid=[],pending=[];
  const groups=JSON.parse(fs.readFileSync(new URL('./contracts/review-groups.json',import.meta.url),'utf8'));
  let selfie;
  for (const [name,args] of Object.entries(requests)) {
    const rpcResult=await rpc.handle({jsonrpc:'2.0',id:++serial,method:'tools/call',params:{name,arguments:args}});
    const {result,error}=rpcResult;
    if (name.endsWith('_nudge')) {
      denied++;
      assert.equal(result?.isError,true,name);
      continue;
    }
    if (error||result.isError) {
      invalid.push([name,error?.code||result.content?.[0]?.text]);
      continue;
    }
    const value=result.content[0];
    let output=value.text;
    try {output=JSON.parse(output);} catch {}
    if (output?.retained) requests[output.readWith].id=output.id;
    if (output?.approvalRequired && name!=='qq_take_selfie') {
      assert.equal(output.executed,false,name);
      assert.equal(app.owner.view('reviews')[0].text,output.preview,name);
      assert.equal((await app.owner.command('/review reject '+output.id,{confirm:true})).reply,'已拒绝。');
      pending.push(name);
      reviewed++;
    }
    if (typeof output==='string') assert.doesNotMatch(output,/未获授权|操作失败|未接入|参数无效|用法\s/,name);
    if (reads[name]) assert.match(output,reads[name],name);
    if (expectImages.has(name)) assert.ok(result.content.some(x=>x.type==='image'&&x.data?.length),name);
    if (name==='qq_take_selfie') {
      assert.equal(output.approvalRequired,true);
      selfie=output.pendingRequestId;
    }
    if (name==='denia_chat') assert.equal(output.reply,'已收悉');
    if (name==='vw_seq') assert.ok(output.mapping.shots.length>=2,name);
    if (name.endsWith('_read_retention')) assert.ok(output.items.length,name);
  }
  t.diagnostic(`${tools.length} tools exercised, ${reviewed} reviewed, ${calls.length} fixture requests`);
  assert.deepEqual(invalid,[]);
  assert.equal(denied,2);
  assert.equal(reviewed,90);
  assert.deepEqual(pending.sort(),Object.values(groups).flat().sort());
  assert.equal(calls.filter(r=>r.url==='/image').length,1);
  assert.equal(calls.some(r=>r.method!=='GET'&&r.url!=='/image'),false);
  assert.deepEqual(app.owner.view('reviews'),[]);
  assert.deepEqual(sent,[]);
  assert.match(selfie,/^[0-9a-f]{12}$/);
  const confirm=()=>app.owner.command('/selfie confirm '+selfie,{confirm:true});
  await confirm();
  assert.match((await confirm()).reply,/无效/);
  assert.equal(calls.filter(r=>r.url==='/image').length,2);
  assert.ok(app.owner.view('album').some(entry=>entry.id===selfie));
  assert.deepEqual(sent,[]);
});
