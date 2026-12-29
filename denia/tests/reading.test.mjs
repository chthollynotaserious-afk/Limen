import test from 'node:test';
import assert from 'node:assert/strict';
import {localServer,temporaryHome} from './fixture.mjs';

test('standalone search notes and X feed store bounded public sources without disclosing owner context',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {base,calls}=await localServer(t,({url})=>url.startsWith('/search')?{results:[
    {title:'河岸植物',url:'https://example.org/botany',content:'<b>河边</b>长着柳树。'},
    {title:'本机',url:'file:///etc/hosts',content:'不要读取'},
    {title:'不可信',url:'javascript:alert(1)',content:'不要执行'}]}:
    {data:[{id:'42',author_id:'4',text:'Open source software',created_at:'2026-01-01T00:00:00Z'},
      {id:'44',author_id:'4',text:'excluded',possibly_sensitive:true}],
      includes:{users:[{id:'4',name:'测试',username:'sample'}]}});
  const config={pluginCommands:true,persona:'hidden-personal-data',plugins:{
    twitter:{enabled:true,reader:{endpoint:base+'/x',topics:['from:sample'],summarize:false}},
    'web-explore':{enabled:true,reader:{endpoint:base+'/search',topics:['柳树'],dailyLimit:1}},
  }};
  const sent=[],prompts=[];
  const open=()=>createDenia(config,(_,s)=>sent.push(s),undefined,{chat:async input=>{prompts.push(input);return '值得多观察。';}});
  let app=await open();
  t.after(()=>app.close());
  const ask=async text=>{await app.receive(text);return sent.at(-1);};
  await ask('/remember owner-information');
  const note=await ask('/web read');
  assert.match(note,/河岸植物/);
  assert.match(note,/https:\/\/example.org\/botany/);
  assert.doesNotMatch(note,/不要读取|不可信|<b>/);
  assert.doesNotMatch(JSON.stringify(prompts),/hidden-personal-data|owner-information/);
  assert.equal(prompts.length,1);
  assert.match(await ask('/web show 1'),/值得多观察/);
  const x=await ask('/twitter read 1');
  assert.match(x,/https:\/\/x.com\/sample\/status\/42/);
  assert.doesNotMatch(x,/excluded/);
  assert.equal(calls.length,2);
  assert.equal(new URL(base+calls[0].url).searchParams.get('q'),'柳树');
  assert.equal(new URL(base+calls[1].url).searchParams.get('query'),'from:sample');
  await app.close();app=await open();
  assert.match(await ask('/web read'),/READER_LIMIT/);
  assert.match(await ask('/twitter notes'),/@sample/);
  assert.equal(calls.length,2);
  await app.close();
  config.plugins.twitter.reader={topics:['demo']};
  await assert.rejects(open(),/startup failed/);
});
