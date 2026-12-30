import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {localServer,temporaryHome} from './fixture.mjs';
import {allModules,fullProfile} from './full-profile.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';

test('all selected modules coexist and the independent tool catalogue covers every historical tool name',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {base,calls}=await localServer(t,()=>({}));
  const config=fullProfile(base);
  const app=await createDenia(config,()=>assert.fail('unexpected delivery'),()=>{},{chat:async()=>'本地回复',
    channel:()=>({status:()=>({connected:false})})});
  const rpc=mcpServer(app,config.tools);
  t.after(async()=>{rpc.close();await app.close();});
  const list=async()=> (await rpc.handle({id:1,jsonrpc:'2.0',method:'tools/list'})).result.tools;
  const tools=await list(),names=new Set(tools.map(t=>t.name));
  const historical=fs.readFileSync(new URL('./contracts/tool-names.txt',import.meta.url),'utf8').trim().split('\n');
  assert.equal(historical.length,167);
  assert.equal(allModules().length,app.host.status().activeCount);
  assert.deepEqual(historical.filter(name=>!names.has(name)),[]);
  assert.equal(names.size,tools.length);
  const hints=Object.fromEntries(tools.map(t=>[t.name,t.annotations]));
  for (const name of ['web_search','web_fetch','gmail_list','qq_get_message_images','twitter_search','claude_nudge']) {
    assert.equal(hints[name].openWorldHint,true,name);
    assert.equal(hints[name].idempotentHint,false,name);
  }
  for (const name of ['fs_list','denia_recall','qq_send_message','twitter_follow','gmail_draft'])
    assert.equal(hints[name].openWorldHint,false,name);
  for (const name of ['qq_send_message','gmail_draft','denia_worker_nudge'])
    assert.equal(hints[name].readOnlyHint,false,name);
  t.diagnostic(`${tools.length} tools for ${app.host.status().activeCount} loaded modules`);
  for (const {name,inputSchema} of tools) {
    assert.match(name,/^[a-z_0-9]+$/);
    assert.equal(inputSchema.additionalProperties,false,name);
    for (const required of inputSchema.required) assert.ok(Object.hasOwn(inputSchema.properties,required),name);
    const denied=await rpc.handle({id:2,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:{unexpected:'reject'}}});
    assert.equal(denied.error?.code,-32602,name);
  }
  for (const id of allModules()) {
    const old=app.host.getPluginInstance(id);
    assert.equal((await app.host.disable(id)).ok,true,id);
    assert.equal(app.host.getPluginInstance(id),null,id);
    assert.equal(app.host.listRoutes().some(row=>row.pluginId===id),false,id);
    if (id==='workspace') assert.ok(!(await list()).some(t=>/^(fs_|vw_|workspace_|claude_)/.test(t.name)));
    if (id==='twitter') assert.ok(!(await list()).some(t=>t.name.startsWith('twitter_')));
    if (id==='voice') assert.ok(!(await list()).some(t=>t.name==='qq_list_voices'));
    assert.equal((await app.host.enable(id)).ok,true,id);
    assert.notEqual(app.host.getPluginInstance(id),old,id);
    assert.deepEqual((await list()).map(t=>t.name).sort(),[...names].sort(),id);
  }
  assert.equal(calls.length,0);
});
