import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {inspect} from '../scripts/check-config.mjs';
import {resolvePluginRawConfig} from '../src/plugin-host/schema.mjs';
import {temporaryHome,localServer} from './fixture.mjs';

const example=name=>JSON.parse(fs.readFileSync(new URL('../examples/'+name+'.json',import.meta.url)));
test('offline preflight validates the standalone schema, installation and routes without probing a service',async t=>{
  const {base,calls}=await localServer(t,()=>({}));
  for (const name of ['standalone','local-tools','local-voice']) {
    const report=await inspect(example(name));
    assert.equal(report.ok,true,JSON.stringify(report));
    assert.deepEqual(report.warnings,[]);
  }
  const cfg=example('local-tools');
  cfg.routing.providers[0].endpoint=base+'/model';
  cfg.routing.providers[0].tokenEnv='DENIA_SERVICE_FIXTURE';
  assert.equal((await inspect(cfg)).ok,true);
  const value=randomUUID();
  cfg.routing.routes.owner=['missing'];
  cfg.toolsPort=cfg.adminPort=54321;
  cfg.localWork={enabled:true,password:value};
  cfg.plugins.voice={enabled:true,callPort:-1,credentials:value};
  cfg.plugins.uninstalled={enabled:true};
  const result=await inspect(cfg);
  assert.equal(result.ok,false);
  const reasons=result.errors.map(e=>e.kind);
  for (const code of ['UNKNOWN_TOP_LEVEL_KEY','INVALID_ROUTING','PORT_CONFLICT','INVALID_MODULE_SETTINGS','MISSING_MODULE'])
    assert.ok(reasons.includes(code));
  assert.ok(!JSON.stringify(result).includes(value));
  assert.deepEqual(calls,[]);
  const routines={evolution:true,routines:{diary:true},plugins:{'diary-dream':{enabled:true}}};
  assert.ok((await inspect(routines)).errors.some(e=>e.kind==='ROUTINE_MODEL_REQUIRED'));
  const external={plugins:{selfie:{enabled:true,localWorkerEndpoint:'https://example.org/'}}};
  assert.ok((await inspect(external)).errors.some(e=>e.kind==='INVALID_LOCAL_WORKER'));
  const manifest={id:'local-work',legacyConfigKey:'localWork'};
  assert.deepEqual(resolvePluginRawConfig(cfg,manifest),cfg.plugins[manifest.id]);
  assert.equal(resolvePluginRawConfig({localWork:cfg.localWork},manifest),undefined);
});

test('example tool profile loads with a local chat fixture and only the named listeners',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {openEndpoints}=await import('../src/channels/endpoints.mjs');
  const config=example('local-tools');
  const {base,calls}=await localServer(t,()=>({choices:[{message:{content:'示例回复'}}]}));
  config.routing.providers[0].endpoint=base+'/v1/chat/completions';
  process.env.DENIA_ADMIN_TOKEN=randomUUID();
  const token=process.env.DENIA_TOOLS_TOKEN=randomUUID();
  const app=await createDenia(config,()=>assert.fail('unexpected delivery'));
  t.after(async()=>{await app.close();delete process.env.DENIA_ADMIN_TOKEN;delete process.env.DENIA_TOOLS_TOKEN;});
  const api=await openEndpoints(app,config);
  t.after(()=>api.close());
  assert.deepEqual(Object.keys(api.ports).sort(),['admin','tools']);
  assert.equal(app.host.status().activeCount,Object.keys(config.plugins).length);
  assert.equal(calls.length,0);
  const call=async(method,params)=>{
    const response=await fetch('http://127.0.0.1:'+api.ports.tools+'/mcp',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+token},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    return (await response.json()).result;
  };
  const {tools}=await call('tools/list',{});
  assert.ok(tools.some(x=>x.name==='denia_task_add'));
  assert.ok(!tools.some(x=>x.name==='pc_task_begin'||x.name==='qq_send_message'));
  const invoke=(name,args)=>call('tools/call',{name,arguments:args});
  assert.match((await invoke('denia_chat',{text:'你好'})).content[0].text,/示例回复/);
  assert.equal(calls.length,1);
  const review=JSON.parse((await invoke('denia_task_add',{title:'检查文稿'})).content[0].text);
  assert.equal(review.executed,false);
  assert.equal(app.owner.view('tasks').length,0);
  await app.owner.command('/review approve '+review.id,{confirm:true});
  assert.equal(app.owner.view('tasks').length,1);
});
