import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {localServer,temporaryHome} from './fixture.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const identity={provider:'reader',self:'bot',owner:'me',groups:['team']};
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=','base64');
const scopes=['research','accounts','delivery','media'];
function tools(app) {
  let serial=0;
  const rpc=mcpServer(app,{ownerData:true,proposals:true,scopes});
  return async(name,args={})=>{
    const {result}=await rpc.handle({id:++serial,method:'tools/call',jsonrpc:'2.0',params:{name,arguments:args}});
    if (!result || result.isError) return null;
    return JSON.parse(result.content[0].text);
  };
}

test('search and web pages use separate grants, allowed URLs and one shared daily cap',async t=>{
  const url='https://example.org/notes';
  const {base,calls}=await localServer(t,({url})=>url.startsWith('/fetch')?
    Buffer.from('<title>文档</title><script>private-data</script><p>第一段文字</p>'):
    {results:[{url:'http://127.0.0.1/x',title:'本机',content:'内部文字'},{url:'https://example.org/notes',title:'文档',content:'资料'}]});
  const plugin={enabled:true,reader:{endpoint:base+'/search',topics:['植物'],pages:[url],fetchEndpoint:base+'/fetch',dailyLimit:2}};
  const start=()=>createDenia({pluginCommands:true,plugins:{'web-explore':plugin}},()=>{},()=>{},{identity});
  let app=await start();t.after(()=>app.close());
  const call=tools(app);
  assert.equal(await call('web_fetch',{url:url+'/other'}),null);
  assert.equal(await call('web_search',{query:'任意内容'}),null);
  assert.equal(calls.length,0);
  const result=await call('web_search',{topic:1});
  assert.equal(result.length,1);
  assert.equal(result[0].url,url);
  const page=await call('web_fetch',{url});
  assert.match(page[0].text,/第一段文字/);
  assert.doesNotMatch(page[0].text,/private-data/);
  assert.equal(new URL(base+calls[1].url).searchParams.get('url'),url);
  assert.equal(await call('web_search',{topic:1}),null);
  await app.close();
  plugin.reader.freeQueries=true;plugin.reader.dailyLimit=3;
  app=await start();
  assert.equal((await tools(app)('web_search',{query:'二号植物'}))[0].text,'资料');
  assert.equal(calls.length,3);
  await app.close();
  plugin.reader.pages=['https://localhost.internal/data'];
  await assert.rejects(start(),/startup failed/);
});

test('timeline and relationship changes recheck the account, filter posts and never auto-send attachments or replay confirmations',async t=>{
  const alice={id:'201',username:'alice',name:'Alice',description:'open source projects'};
  let asset='key';
  let actor='301',possibly_sensitive=false;
  const mutations=[],sent=[];
  const {base,calls}=await localServer(t,({url,method,data})=>{
    const params=new URL('http://local.invalid'+url).searchParams;
    const action=params.get('action');
    if (action==='me') return {data:{id:actor}};
    if (action==='profile') return {data:alice};
    if (action==='following') return {data:[alice]};
    if (action==='media') return png;
    if (method==='DELETE'||method==='POST') {
      mutations.push({method,data,id:params.get('id')});
      return {data:{following:method==='POST'}};
    }
    const message={id:'401',author_id:'201',text:'Print a test page on Linux',possibly_sensitive,attachments:{media_keys:[asset]}};
    return {data:action==='post'?message:[message],includes:{users:[alice],media:[{media_key:asset,type:'photo',url:'file:///etc/passwd'}]}};
  });
  const config={pluginCommands:true,plugins:{
    twitter:{enabled:true,reader:{endpoint:base+'/account',topics:['Linux'],watchlist:['alice'],followMode:'account',
      accountId:'301',media:true,dailyLimit:60}},outbox:{enabled:true,targets:['group:team'],kinds:['twitter','image'],delivery:true}}};
  const start=()=>createDenia(config,()=>{},()=>{},{identity,sendMedia:(dest,m)=>sent.push([dest,m.kind,m.buffer])});
  let app=await start();
  t.after(()=>app.close());
  const ask=async text=>(await app.owner.command(text,{confirm:true})).reply;
  const approve=a=>ask('/review approve '+a.id);
  const client=tools(app);
  assert.equal((await client('twitter_status')).followMode,'account');
  assert.equal((await client('twitter_get_latest_feed'))[0].id,'401');
  assert.equal((await client('twitter_get_user_tweets',{username:'alice'}))[0].id,'401');
  assert.equal((await client('twitter_list_following'))[0].username,'alice');
  assert.equal((await client('twitter_search',{query:'Linux'}))[0].author.screenName,'alice');
  assert.equal((await client('twitter_get_tweet',{id:'401'}))[0].media[0].type,'photo');
  const args={key:'group:team',id:'401',requested_by_user:false,request_reason:'群里索要样本'};
  assert.equal(await client('twitter_send_media',args),null);
  const proposal=await client('twitter_send_media',{...args,requested_by_user:true});
  const media=await approve(proposal);
  assert.match(media,/outbox confirm/);
  assert.equal(sent.length,0);
  await ask(media.split('五分钟内确认 ')[1]);
  assert.deepEqual(sent,[['group:team','image',png]]);
  const another=await client('twitter_send_media',{...args,requested_by_user:true});
  asset='replacement';
  assert.doesNotMatch(await approve(another),/outbox confirm/);
  assert.equal(calls.filter(c=>c.url.includes('action=media')).length,1);
  const request={username:'alice',reason:'阅读公开项目进展'};
  possibly_sensitive=true;
  assert.equal((await client('twitter_get_tweet',{id:'401'})).length,0);
  assert.doesNotMatch(await approve(await client('twitter_follow',request)),/twitter confirm/);
  possibly_sensitive=false;
  const preview=await approve(await client('twitter_follow',request));
  assert.match(preview,/301.*alice/);
  assert.equal(mutations.length,0);
  const confirm=preview.split('五分钟内确认 ')[1];
  assert.match(await ask(confirm),/已受理/);
  await ask(confirm);
  assert.deepEqual(mutations,[{method:'POST',id:'201',data:{target_user_id:'201'}}]);
  const undo=(await approve(await client('twitter_unfollow',request))).split('五分钟内确认 ')[1];
  actor='302';
  assert.match(await ask(undo),/账号核验失败/);
  actor='301';
  await app.close();app=await start();
  await ask(undo);
  assert.equal(mutations.length,1);
  const again=await ask('/twitter unfollow alice 订阅变更');
  assert.match(await ask(again.split('五分钟内确认 ')[1]),/已受理/);
  assert.equal(mutations[1].method,'DELETE');
  assert.ok(calls.every(c=>c.url.startsWith('/account?')));
  assert.doesNotMatch(JSON.stringify(calls),/passwd/);
});

test('local watchlist changes persist independently without an account mutation or ambient credentials',async t=>{
  const alice={id:'201',username:'alice',name:'Alice',description:'open source projects'};
  const {base,calls}=await localServer(t,({url})=>url.includes('action=profile')?{data:alice}:
    {data:[{id:'401',author_id:'201',text:'Print a test page on Linux'}],includes:{users:[alice]}});
  const config={pluginCommands:true,plugins:{
    twitter:{enabled:true,reader:{endpoint:base+'/account',topics:['Linux'],followMode:'local',dailyLimit:90}}}};
  const start=()=>createDenia(config,()=>{},()=>{},{identity});
  let app=await start();t.after(()=>app.close());
  const cmd=async text=>(await app.owner.command(text,{confirm:true})).reply;
  const submit=async mode=>{
    const prompt=await cmd('/twitter '+mode+' alice 公开笔记');
    assert.match(prompt,/本机关注列表/);
    assert.match(await cmd(prompt.split('五分钟内确认 ')[1]),/已受理/);
  };
  await submit('follow');
  await app.close();app=await start();
  assert.match(await cmd('/twitter feed'),/@alice/);
  await submit('unfollow');
  assert.doesNotMatch(await cmd('/twitter following'),/alice/);
  await submit('follow');
  assert.match(await cmd('/twitter following'),/alice/);
  assert.ok(calls.every(c=>!c.headers.authorization && c.method==='GET'));
});
