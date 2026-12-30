import {test,after} from 'node:test';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';
import {sourceFeed} from '../src/runtime/source-feed.mjs';
temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const {openEndpoints}=await import('../src/channels/endpoints.mjs');

test('platform items are bounded, separated by owner and filtered by active modules',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const feed=sourceFeed(db);
  feed.append('b','twitter','watch','隐身');
  for(let i=1;i<=207;i++) feed.append('a','web-explore','read','阅读'+i);
  feed.append('a','qzone','publish','私人正文');
  const all=()=>true;
  assert.equal(feed.list('a',all,{limit:200}).length,200);
  assert.equal(feed.list('a',all,{limit:200}).at(-1).summary,'网页阅读 · 阅读9');
  assert.equal(feed.list('a',all,{limit:1,accounts:false})[0].kind,'read');
  assert.equal(feed.list('a',s=>s==='qzone').length,1);
  assert.doesNotMatch(JSON.stringify(feed.list('a',all)),/私人正文|隐身/);
  assert.throws(()=>feed.append('a','unknown','action'),/INVALID_SOURCE_EVENT/);
  feed.clear('a');
  assert.equal(feed.list('a',all).length,0);
  assert.equal(feed.list('b',all).length,1);
});

test('cross-events show recorded notes, trim private fields and respect research and account tool grants',async t=>{
  const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  t.after(()=>delete process.env.DENIA_ADMIN_TOKEN);
  const {base}=await localServer(t,({url})=>url.startsWith('/x/')?{code:0,data:url.includes('/nav')?
    {mid:17,isLogin:true}:{dyn_id_str:'445'}}:{results:[{title:'桦树林',content:'河边长着白桦树。',url:'https://example.org/birch'}]});
  const config={adminPort:0,pluginCommands:true,plugins:{bili:{enabled:true,creator:{gateway:{endpoint:base+'/x'},mid:'17',publish:true}},
    'web-explore':{enabled:true,reader:{endpoint:base+'/read',topics:['小树'],summarize:false}}}};
  const sent=[];
  const open=()=>createDenia(config,(_,text)=>sent.push(text));
  let app=await open();
  t.after(()=>app.close());
  await app.receive('/web read');
  await app.receive('/bili post 月夜草地');
  await app.receive('/bili confirm '+sent.at(-1).split(' ').at(-1));
  await app.close();
  app=await open();
  const api=await openEndpoints(app,config);
  t.after(()=>api.close());
  const get=async(args='',auth=token)=>fetch('http://127.0.0.1:'+api.ports.admin+'/api/memory/cross-events'+args,
    {headers:{authorization:'Bearer '+auth}});
  assert.equal((await get('','wrong')).status,403);
  const data=await (await get()).json();
  assert.deepEqual(data.items.map(r=>r.kind),['publish','read']);
  assert.doesNotMatch(JSON.stringify(data),/河边|月夜草地|example.org/);
  assert.equal((await (await get('?limit=1&query=桦树')).json()).items[0].source,'web-explore');
  assert.equal((await get('?limit=-1')).status,400);
  async function rpc(scopes) {
    const server=mcpServer(app,{ownerData:true,scopes});
    const r=await server.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'denia_cross_events',arguments:{}}});
    return r.result?.isError||!r.result?null:JSON.parse(r.result.content[0].text);
  }
  assert.equal(await rpc(['accounts']),null);
  assert.equal((await rpc(['research'])).length,1);
  assert.equal((await rpc(['research','accounts'])).length,2);
  await app.host.disable('web-explore');
  assert.equal((await (await get()).json()).items.length,1);
  await app.receive('/forget');
  await app.host.enable('web-explore');
  assert.deepEqual(app.owner.view('cross-events'),[]);
});
