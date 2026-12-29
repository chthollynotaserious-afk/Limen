import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {verifyParity} from '../scripts/check-parity.mjs';
test('historical names map exactly once and every installed module has a checked contract',async()=>{
  assert.deepEqual(await verifyParity(),{routes:217,tools:167,areas:55,modules:30});
});

import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {releaseJournal,version,buildId} from '../src/runtime/release.mjs';
import {temporaryHome} from './fixture.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';
temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const {openEndpoints}=await import('../src/channels/endpoints.mjs');

test('version changes distinguish upgrades, revisions and rollbacks, not repeated starts',t=>{
  for (const file of ['package.json','package-lock.json']) {
    const pkg=JSON.parse(fs.readFileSync(new URL('../'+file,import.meta.url),'utf8'));
    assert.equal(version,pkg.version);
    if (pkg.packages) assert.equal(version,pkg.packages[''].version);
  }
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const record=releaseJournal(db);
  record.observe('0.5.0','a',1);
  record.observe('0.5.0','a',2);
  record.observe('0.5.0','b',3);
  record.observe('0.10.0','c',4);
  record.observe('0.6.0','d',5);
  assert.deepEqual(record.list().map(r=>r.change),['rollback','upgrade','revision','first']);
  assert.equal(record.list()[0].previous,'c');
  assert.throws(()=>record.observe('bad','x'),/INVALID_BUILD/);
  for(let i=0;i<60;i++) record.observe('1.0.1','v'+i,Date.now());
  assert.equal(record.list().length,32);
});

test('owner release query avoids history, dormant plugins, model calls and unapproved capabilities',async t=>{
  const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  t.after(()=>delete process.env.DENIA_ADMIN_TOKEN);
  const cfg={adminPort:0,pluginCommands:true,plugins:{affect:{enabled:true},workspace:{enabled:true,create:true}}};
  const sent=[],calls=[];
  const open=()=>createDenia(cfg,(_,s)=>sent.push(s),undefined,{chat:async input=>{calls.push(input);return '个人资料';}});
  let app=await open();
  t.after(()=>app.close());
  await app.receive('私密会话内容');
  const before=app.owner.view('versions');
  assert.equal(before[0].build,buildId);
  await app.receive('你最近更新了什么？');
  assert.match(sent.at(-1),/独立版/);
  assert.match(await app.respond('现在是什么版本？'),new RegExp(version));
  assert.equal(calls.length,1);
  const update=async text=>(await app.owner.command('/updates '+text)).reply;
  assert.match(await update('情绪'),/反馈/);
  assert.doesNotMatch(await update('游戏'),/arknights/);
  assert.deepEqual(app.owner.view('updates',{query:'采集'}).capabilities.testing,[]);
  assert.equal((await app.host.restart('affect',{capture:true})).ok,true);
  const enabled=app.owner.view('updates',{query:'采集',status:'testing'});
  assert.equal(enabled.capabilities.testing[0].id,'capture');
  assert.equal(enabled.capabilities.verified,undefined);
  await app.host.disable('affect');
  assert.match(await update('情绪'),/没有匹配/);
  await app.close();
  app=await open();
  assert.deepEqual(app.owner.view('versions'),before);
  const api=await openEndpoints(app,cfg);
  t.after(()=>api.close());
  const get=query=>fetch('http://127.0.0.1:'+api.ports.admin+'/api/socialV2/dua/status?'+query,{headers:{authorization:'Bearer '+token}});
  const report=await (await get('summary=1&status=verified&query=workspace')).json();
  assert.equal(report.release_version,version);
  assert.ok(report.latest_summary_md.includes(version));
  assert.deepEqual(report.capabilities.verified.map(x=>x.id),['workspace']);
  assert.equal(report.capabilities.testing,undefined);
  assert.equal((await get('status=planned')).status,400);
  assert.equal((await get('limit=999')).status,400);
  const mcp=mcpServer(app,{ownerData:true,scopes:['activity']});
  t.after(()=>mcp.close());
  const response=await mcp.handle({jsonrpc:'2.0',method:'tools/call',id:1,params:{
    name:'qq_get_update_awareness',arguments:{query:'情绪',includeSummary:true}}});
  const value=JSON.parse(response.result.content[0].text);
  assert.equal(value.capabilities.verified[0].id,'emotion');
  assert.equal(value.build_id,report.build_id);
  assert.equal(value.recent_rollback,null);
  assert.doesNotMatch(JSON.stringify(value),/私密会话内容|个人资料|config\.json|password/);
  assert.equal(calls.length,1);
});
