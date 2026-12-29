import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createPluginHost} from '../src/plugin-host/host.mjs';

function manifest(id,caps=[],extra={}) {
  return {id,name:id,version:'1',enabledByDefault:false,configSchema:{},capabilities:caps,...extra};
}
const active={enabled:true};
function temp(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'denia-host-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
test('discovery does not execute a disabled entry, legacy manifest, or denied service', async t=>{
  const pluginsDir=temp(t);
  const sentinel=path.join(pluginsDir,'side-effect');
  function install(id,caps) {
    const dir=path.join(pluginsDir,id);
    fs.mkdirSync(dir);
    if(caps) fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest(id,caps)));
    for (const name of ['manifest.mjs','index.mjs']) {
      fs.writeFileSync(path.join(dir,name),`import fs from 'node:fs';
        fs.writeFileSync(${JSON.stringify(sentinel)},'unsafe');
        export function createPlugin(){ throw Error('broken'); }`);
    }
  }
  install('disabled',[]); install('legacy'); install('denied',['secrets']);
  const host=await createPluginHost({pluginsDir,cfg:{plugins:{denied:active}},
    bindService:()=>assert.fail('no ports without approval')});
  await host.start();
  assert.equal(host.getPluginStatus('denied').state,'rejected');
  assert.equal(host.getPluginStatus('disabled').state,'disabled');
  assert.equal(fs.existsSync(sentinel),false);
  assert.equal(host.status().loadErrors[0].id,'legacy');
  await host.stop();
});

test('a fault during create/start is isolated and unwinds registrations, timers and disposers',async t=>{
  const cleanup=[];
  const plugins=['create-bad','start-bad','works'].map(id=>({
    manifest:manifest(id,['http:routes','status:hook']),
    create(ctx){
      ctx.onDispose(()=>cleanup.push(id));
      ctx.registerRoute({method:'GET',path:'/api/'+id,handler:()=>{}});
      ctx.setInterval(()=>{},1000);
      if (id==='create-bad') throw Error('boom');
      return {start(){if(id==='start-bad')throw Error('boom');},stop(){cleanup.push(id+':stop');}};
    },
  }));
  const host=await createPluginHost({plugins,cfg:{plugins:Object.fromEntries(plugins.map(p=>[p.manifest.id,active]))}});
  t.after(()=>host.stop());
  await host.start();
  assert.deepEqual(cleanup,['create-bad','start-bad:stop','start-bad']);
  assert.equal(host.status().activeCount,1);
  assert.equal(host.status().routeCount,1);
  for (const id of ['create-bad','start-bad']) {
    assert.equal(host.getPluginStatus(id).timers,0);
    assert.equal(host.getPluginStatus(id).state,'error');
    assert.equal(host.getPluginStatus(id).faults,1);
  }
  await Promise.all([host.stop(),host.stop()]);
  assert.deepEqual(cleanup.slice(3),['works:stop','works']);
  assert.equal(host.listRoutes().length,0);
  await assert.rejects(host.enable('works'),/HOST_CLOSED/);
});

test('per-plugin restarts never resurrect old callbacks or duplicate hooks',async t=>{
  const stateDir=temp(t);
  const contexts=[];
  const plugin={manifest:manifest('p',['state:own','status:hook','http:routes','prompt:hook'],
    {configSchema:{properties:{limit:{type:'integer',min:1}}}}),
    create(ctx){
      contexts.push(ctx);
      const generation=contexts.length;
      ctx.registerStatusHook('generation',()=>generation);
      ctx.registerPromptHook(()=>String(generation));
      ctx.registerRoute({method:'GET',path:'/api/example',handler:()=>{}});
      ctx.setInterval(()=>{},5000);
    }};
  const host=await createPluginHost({plugins:[plugin],stateDir});
  t.after(()=>host.stop());
  await host.start();
  assert.deepEqual(contexts,[]);
  await Promise.all([host.enable('p'),host.enable('p'),host.restart('p'),host.restart('p')]);
  assert.equal(host.getStatusHook('generation'),3);
  assert.deepEqual(await host.runPromptHooks({}),[{pluginId:'p',text:'3'}]);
  assert.equal(host.getPluginStatus('p').timers,1);
  assert.equal(host.listRoutes().length,1);
  assert.throws(()=>contexts[0].registerStatusHook('late',()=>false),/PLUGIN_INACTIVE/);
  assert.throws(()=>contexts[0].state.writeJsonAtomic('late.json',{}),/PLUGIN_INACTIVE/);
  assert.throws(()=>contexts[0].setInterval(()=>{},50),/PLUGIN_INACTIVE/);
  assert.equal((await host.restart('p',{limit:0})).ok,false);
  assert.equal(host.getStatusHook('generation'),3);
  await host.disable('p');
  assert.equal(host.getStatusHook('generation'),undefined);
  assert.equal(host.getPluginStatus('p').timers,0);
  assert.equal(host.listRoutes().length,0);
  assert.deepEqual(fs.readdirSync(stateDir),[]);
});

test('owner gating, command timeout and disable block late deliveries',async t=>{
  const sent=[];
  const p={manifest:manifest('p',['commands:owner'],{timeouts:{command:30}}),create(ctx){
    ctx.registerOwnerCommand({match:()=>true,handler:async({sendOwner})=>{
      await delay(90);await sendOwner('late');
    }});
  }};
  const host=await createPluginHost({plugins:[p],cfg:{plugins:{p:active}}});
  t.after(()=>host.stop());await host.start();
  const call={text:'do',isOwner:true,sendOwner:x=>sent.push(x)};
  assert.deepEqual(await host.handleOwnerCommand({...call,isOwner:false}),{handled:false});
  assert.equal((await host.handleOwnerCommand(call)).ok,false);
  const second=host.handleOwnerCommand(call);
  await delay(5);
  await host.disable('p');
  assert.equal((await second).ok,false);
  await delay(110);
  assert.deepEqual(sent,[]);
  assert.equal(host.getPluginStatus('p').faults,1);
});

test('timed out create may finish later but cannot register or steal replacement state',async t=>{
  let first=true, stopped=0,late;
  const p={manifest:manifest('slow',['status:hook'],{timeouts:{create:15}}),async create(ctx){
    if (first) {
      first=false;
      await delay(55);
      try{ctx.registerStatusHook('late',()=>true);}catch(e){late=e.message;}
      return {stop(){stopped++;}};
    }
    ctx.registerStatusHook('active',()=>true);
  }};
  const host=await createPluginHost({plugins:[p],cfg:{plugins:{slow:active}}});
  t.after(()=>host.stop());
  assert.equal(host.getPluginStatus('slow').reason,'CREATE_TIMEOUT');
  await host.enable('slow');await delay(80);
  assert.equal(late,'PLUGIN_INACTIVE');
  assert.equal(stopped,1);
  assert.equal(host.getStatusHook('active'),true);
  assert.equal(host.getStatusHook('late'),undefined);
});

test('zero-delay timers wait for start and completed commands lose borrowed send access',async t=>{
  const log=[];
  let retained;
  const p={manifest:manifest('stage',['commands:owner']),create(ctx){
    ctx.setTimeout(()=>log.push('timer'),0);
    const cancel=ctx.setTimeout(()=>log.push('cancelled'),0);
    cancel();
    ctx.registerOwnerCommand({name:'one',match:()=>true,handler(command){
      retained=command.sendOwner;
      command.sendOwner('immediate');
    }});
    return {async start(){await delay(20);log.push('started');}};
  }};
  const host=await createPluginHost({plugins:[p],cfg:{plugins:{stage:active}}});
  t.after(()=>host.stop());
  await delay(20);
  assert.deepEqual(log,[]);
  await host.start();
  await delay(20);
  assert.deepEqual(log,['started','timer']);
  await host.handleOwnerCommand({text:'/run',isOwner:true,sendOwner:text=>log.push(text)});
  assert.equal(retained('late'),false);
  assert.deepEqual(log,['started','timer','immediate']);
});

test('a hook snapshot cannot invoke either a removed handler or its replacement',async t=>{
  let begin,finish,version=0;
  const started=new Promise(resolve=>{begin=resolve;});
  const wait=new Promise(resolve=>{finish=resolve;});
  const order=[];
  const blocker={manifest:manifest('blocker',['prompt:hook']),create(ctx){
    ctx.registerPromptHook(async()=>{begin();await wait;return 'first';});
  }};
  const reload={manifest:manifest('reload',['prompt:hook']),create(ctx){
    const index=++version;
    ctx.registerPromptHook(()=>{order.push(index);return String(index);});
  }};
  const host=await createPluginHost({plugins:[blocker,reload],cfg:{plugins:{blocker:active,reload:active}}});
  t.after(()=>host.stop());
  await host.start();
  const run=host.runPromptHooks({});
  await started;
  await host.restart('reload');
  finish();
  assert.deepEqual(await run,[{pluginId:'blocker',text:'first'}]);
  assert.deepEqual(order,[]);
  await host.runPromptHooks({});
  assert.deepEqual(order,[2]);
});

test('plugin storage rejects namespace reuse, path escapes and linked files',async t=>{
  const {createOwnStatePort}=await import('../src/plugin-host/capabilities.mjs');
  const root=temp(t),stateDir=path.join(root,'state');
  const data={stateDir,pluginId:'one',stateSubdir:'one'};
  const own=createOwnStatePort(data);
  assert.equal(fs.existsSync(stateDir),false);
  own.writeJsonAtomic('nested/db.json',{v:1});
  own.writeJsonAtomic('nested/db.json',{v:2});
  assert.deepEqual(own.readJson('nested/db.json'),{v:2});
  assert.throws(()=>createOwnStatePort({...data,stateSubdir:'two'}),/NAMESPACE/);
  for (const target of ['../two','a/../two','..\\two','C:\\bad','/tmp/foreign','x\0y']) {
    assert.throws(()=>own.resolvePath(target));
  }
  const victim=path.join(root,'victim');
  fs.writeFileSync(victim,'{"safe":true}');
  fs.symlinkSync(root,path.join(own.dir,'link'),'dir');
  fs.linkSync(victim,path.join(own.dir,'hard'));
  for (const rel of ['link/new','link/victim','hard']) {
    assert.throws(()=>own.writeJsonAtomic(rel,{}),/UNSAFE/);
    assert.throws(()=>own.appendJsonl(rel,{}),/UNSAFE/);
    assert.throws(()=>own.readJson(rel),/UNSAFE/);
  }
  assert.equal(fs.readFileSync(victim,'utf8'),'{"safe":true}');
  assert.equal(fs.existsSync(path.join(root,'new')),false);
});

test('manifest service and private material grants are checked before imports or adapter setup',async t=>{
  const {SENSITIVE_CAPABILITIES,STANDARD_CAPABILITIES}=await import('../src/plugin-host/capabilities.mjs');
  STANDARD_CAPABILITIES.add('materials:self-diary');
  SENSITIVE_CAPABILITIES.delete('materials:self-diary');
  let imports=0,setups=0,reads=0;
  function def(id,capabilities,ports) {
    const create=()=>({});
    return {manifest:manifest(id,capabilities,{ports}),create,load:async()=>{imports++;return {create};}};
  }
  const host=await createPluginHost({
    plugins:[def('bad',['materials:self-diary'],[]),def('undeclared',[],['notify']),def('good',[],['notify'])],
    cfg:{plugins:{bad:active,undeclared:active,good:active}},allowServicePorts:{good:['notify']},
    bindService:()=>{setups++;return {};},materials:async()=>{reads++;return {};},
  });
  t.after(()=>host.stop());
  await host.start();
  assert.equal(host.getPluginStatus('bad').reason,'CAPABILITY_DENIED');
  assert.equal(host.getPluginStatus('undeclared').reason,'SERVICE_PORT_DENIED');
  assert.equal(host.getPluginStatus('good').state,'active');
  assert.deepEqual([imports,setups,reads],[1,1,0]);
  STANDARD_CAPABILITIES.delete('materials:self-diary');
  SENSITIVE_CAPABILITIES.add('materials:self-diary');
});

test('settings replacement can recover from a valid configuration whose provider fails to start',async t=>{
  const events=[];
  const p={manifest:manifest('replacement',['status:hook'],{
    configSchema:{required:['region'],properties:{region:{type:'string'},offset:{type:'integer'}}},
  }),create(ctx){
    ctx.registerStatusHook('region',()=>[ctx.config.region,ctx.config.offset]);
    ctx.setInterval(()=>{},5000);
    ctx.onDispose(()=>events.push('clean-'+ctx.config.region));
    return {start(){
      events.push('start-'+ctx.config.region);
      if (ctx.config.region==='failed') throw Error('unavailable');
    }};
  }};
  const host=await createPluginHost({plugins:[p],cfg:{plugins:{replacement:{enabled:false}}}});
  t.after(()=>host.stop());
  assert.equal(host.getPluginStatus('replacement').state,'disabled');
  await host.enable('replacement',{region:'here',offset:5});
  const r=await host.restart('replacement',{region:'failed'});
  assert.equal(r.ok,false);
  assert.equal(r.recovered,true);
  assert.deepEqual(events,['start-here','clean-here','start-failed','clean-failed','start-here']);
  assert.deepEqual(host.getStatusHook('region'),['here',5]);
  assert.equal(host.getPluginStatus('replacement').timers,1);
  assert.equal((await host.restart('replacement',{offset:9})).ok,true);
  assert.deepEqual(host.getStatusHook('region'),['here',9]);
});

test('even enabled plugins may not execute a JavaScript manifest before admission',async t=>{
  const pluginsDir=temp(t);
  const dir=path.join(pluginsDir,'legacy');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'manifest.mjs'),'await new Promise(()=>{});');
  const host=await createPluginHost({pluginsDir,timeouts:{create:50},
    cfg:{plugins:{legacy:active,other:active}},plugins:[{manifest:manifest('other'),create(){}}]});
  t.after(()=>host.stop());
  await host.start();
  assert.deepEqual(host.status().loadErrors,[{id:'legacy',reason:'MANIFEST_JSON_REQUIRED'}]);
  assert.equal(host.getPluginStatus('other').state,'active');
});

test('stalled stop and failing disposers do not strand resources or prevent other stops',async t=>{
  const events=[];
  let saved;
  const never=()=>new Promise(()=>{});
  const good={manifest:manifest('good'),create(){return {stop:()=>events.push('good')};}};
  const slow={manifest:manifest('slow',['http:routes'],{timeouts:{stop:30}}),create(ctx){
    saved=ctx;
    ctx.registerRoute({method:'GET',path:'/api/orphan',handler:()=>{}});
    ctx.setInterval(()=>{},1000);
    ctx.onDispose(()=>events.push('close'));
    ctx.onDispose(()=>{events.push('fail');throw Error('fault');});
    ctx.onDispose(()=>{events.push('hang');return never();});
    return {stop(){events.push('stop');return never();}};
  }};
  const host=await createPluginHost({plugins:[good,slow],cfg:{plugins:{good:active,slow:active}}});
  await host.start();
  const result=await host.stop();
  assert.deepEqual(events,['stop','hang','fail','close','good']);
  assert.deepEqual(result.slow,{ok:false,error:'STOP_FAILED'});
  assert.equal(result.good.ok,true);
  assert.equal(host.status().activeCount,0);
  assert.equal(host.status().routeCount,0);
  assert.equal(host.getPluginStatus('slow').faults,2);
  assert.equal(host.getPluginStatus('slow').timers,0);
  assert.throws(()=>saved.onDispose(()=>{}),/PLUGIN_INACTIVE/);
  assert.equal(await host.stop(),result);
});

test('invalid asynchronous status and silence hooks fail closed without unhandled rejections',async t=>{
  const p={manifest:manifest('bad',['status:hook']),create(ctx){
    ctx.registerStatusHook('fault',async()=>{throw Error('async status');});
    ctx.registerSilenceHook(async()=>{throw Error('async silence');});
  }};
  const host=await createPluginHost({plugins:[p],cfg:{plugins:{bad:active}}});
  t.after(()=>host.stop());
  await host.start();
  assert.equal(host.isConversationSilenced('private:owner'),true);
  assert.equal(host.getStatusHook('fault'),undefined);
  assert.deepEqual(Object.keys(host.getStatusHooks()),[]);
  assert.equal(host.getPluginStatus('bad').faults,3);
});
