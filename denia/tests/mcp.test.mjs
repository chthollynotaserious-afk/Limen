import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {temporaryHome,localServer} from './fixture.mjs';

test('MCP offers separate scoped tools, honours cancellation, works over stdio and revokes disabled plugins',async t=>{
  temporaryHome(t);
  const token=process.env.DENIA_TOOLS_TOKEN=randomUUID();
  t.after(()=>delete process.env.DENIA_TOOLS_TOKEN);
  const {createDenia}=await import('../src/core.mjs');
  const {listenTools,mcpServer}=await import('../src/channels/mcp.mjs');
  const {base,calls}=await localServer(t,()=>({}));
  let seen;
  const began=new Promise(r=>{seen=r;});
  const cfg={toolsPort:0,tools:{ownerData:true,conversation:true,proposals:true},pluginCommands:true,
    plugins:{'local-work':{enabled:true,useRouter:true},selfie:{enabled:true,generation:{endpoint:base+'/images'}}}};
  const core=await createDenia(cfg,()=>assert.fail('no messaging transport'),undefined,{
    chat:async m=>{
      if (m.at(-1).content==='delay') {seen();return new Promise(()=>{});}
      return '回答';
    },
  });
  t.after(()=>core.close());
  const listener=await listenTools(core,cfg);
  t.after(()=>listener.close());
  const url='http://127.0.0.1:'+listener.port+'/mcp';
  const packet=(method,params={},id=1)=>({jsonrpc:'2.0',method,id,params});
  const req=async(method,params,id)=>{
    const res=await fetch(url,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},
      body:JSON.stringify(packet(method,params,id))});
    return res.status===202?null:res.json();
  };
  const tool=(name,args={},id)=>req('tools/call',{name,arguments:args},id);
  assert.equal((await req('initialize',{protocolVersion:'2025-03-26'})).result.protocolVersion,'2025-03-26');
  const list=(await req('tools/list')).result.tools.map(t=>t.name);
  assert.ok(list.includes('qq_local_work') && list.includes('denia_recall') && list.includes('qq_take_selfie'));
  const limited=mcpServer(core);
  const read=(await limited.handle(packet('tools/list'))).result.tools.map(t=>t.name);
  assert.ok(!read.includes('denia_recall') && !read.includes('denia_chat'));
  assert.equal((await limited.handle(packet('tools/call',{name:'qq_local_work',arguments:{action:'wish'}}))).error.code,-32602);
  assert.equal((await tool('qq_local_work',{action:'wish',kind:'tag',note:'整理生活片段'})).result.isError,false);
  assert.match((await tool('qq_local_work')).result.content[0].text,/"waitingWishes":1/);
  assert.equal((await tool('denia_chat',{text:'/forget'})).result.isError,true);
  assert.equal((await tool('denia_chat',{text:'松树'})).result.isError,false);
  assert.match((await tool('denia_recall',{query:'松树'})).result.content[0].text,/松树/);
  assert.equal((await tool('denia_recall',{query:'a',room:'other'})).error.code,-32602);
  const pending=tool('denia_chat',{text:'delay'},33);
  await began;
  const notification=packet('notifications/cancelled',{requestId:33});
  delete notification.id;
  const cancelled=await fetch(url,{method:'POST',body:JSON.stringify(notification),
    headers:{'content-type':'application/json',authorization:'Bearer '+token}});
  assert.equal(cancelled.status,202);
  assert.equal((await pending).error.code,-32800);
  assert.equal(core.owner.view('timeline').length,1);
  const plan=await tool('qq_take_selfie',{sceneDescription:'秋日公园'});
  assert.match(plan.result.content[0].text,/approvalRequired/);
  assert.equal(calls.length,0);
  await core.host.disable('selfie');
  assert.equal((await tool('qq_take_selfie',{sceneDescription:'夏天'})).error.code,-32602);
  const child=spawn(process.execPath,[fileURLToPath(new URL('../src/mcp-stdio.mjs',import.meta.url))],
    {env:{DENIA_TOOLS_PORT:String(listener.port),DENIA_TOOLS_TOKEN:token,PATH:process.env.PATH}});
  t.after(()=>child.kill());
  let stdout='';
  child.stdout.on('data',d=>stdout+=d);
  child.stdin.end(JSON.stringify(packet('tools/list'))+'\n');
  assert.equal((await once(child,'close'))[0],0);
  assert.ok(JSON.parse(stdout).result.tools.length);
  assert.ok(!stdout.includes(token));
});
