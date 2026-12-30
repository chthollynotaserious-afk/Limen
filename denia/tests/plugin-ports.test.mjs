import {localServer} from './fixture.mjs';
import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-ports-'));
process.env.DENIA_HOME=home;
after(()=>fs.rmSync(home,{recursive:true,force:true}));
const {createDenia}=await import('../src/core.mjs');

test('explicit activation and owner commands do not spawn system programs or use accounts',()=>{
  const code=[
    "import net from 'node:net';import child from 'node:child_process';",
    "import {syncBuiltinESMExports} from 'node:module';",
    "function deny(){process.exit(83);}",
    "net.Socket.prototype.connect=net.Server.prototype.listen=globalThis.fetch=deny;",
    "for(const k of ['spawn','exec','fork','execFile','spawnSync','execSync','execFileSync'])child[k]=deny;",
    "syncBuiltinESMExports();",
    "const {createDenia}=await import('./src/core.mjs');",
    "const {grants}=await import('./src/plugin-policy.mjs');",
    "const plugins=Object.fromEntries(Object.keys(grants).map(id=>[id,{enabled:true}]));",
    "const app=await createDenia({plugins,background:true,pluginCommands:true},(_,s)=>console.log(s));",
    "for(const text of ['/tts on','/tts off','/余额','/叫醒 08:14','/邮件 状态','/训练 通过','/approve'])await app.receive(text);",
    "const host=app.host;",
    "for(const id of ['twitter','web-explore','local-work'])await host.tick(id);",
    "if(host.status().plugins.some(p=>p.faults))process.exitCode=14;",
    "await app.close();",
  ].join('\n');
  const result=spawnSync(process.execPath,['--input-type=module','-e',code],{
    cwd:fileURLToPath(new URL('../',import.meta.url)),
    env:{HOME:home,DENIA_HOME:path.join(home,'empty'),PATH:process.env.PATH,
      DEEPSEEK_API_KEY:'private-fixture',GEMINI_API_KEY:'private-fixture'},encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
  assert.match(result.stdout,/语音合成控制服务未接入/);
  assert.match(result.stdout,/仅保存了本地日程/);
  assert.match(result.stdout,/未接入邮箱服务/);
  assert.match(result.stdout,/未接入模型部署服务/);
  assert.doesNotMatch(result.stdout,/private-fixture|插件命令失败/);
});

test('provider adapters are lazy, scoped per activation, and stop on removal',async t=>{
  const sent=[],seen=[],disposed=[],signals=[];
  let count=0;
  const adapters={
    voice:({signal,onDispose})=>{
      const id=++count;
      signals.push(signal);onDispose(()=>disposed.push(id));
      return {gsvController:{
        status:async()=>({active:'inactive'}),
        start:async()=>{seen.push('on'+id);return {ok:true};},
        stop:async()=>{seen.push('off'+id);return {ok:true};},
      }};
    },
    'wake-call':{startGeneration:async ({alarm})=>{seen.push(alarm.time);return {ok:true};}},
    'billing-watch':{fetchers:{
      deepseek:async()=>({ok:true,platform:'deepseek',total:120,available:true,toppedUp:120,granted:0}),
      qwen:async()=>({ok:true,platform:'qwen',available:210}),
    }},
  };
  const app=await createDenia({pluginCommands:true,plugins:{
    voice:{enabled:false},'wake-call':{enabled:true},'billing-watch':{enabled:true},
  }},(_,text)=>sent.push(text),undefined,{adapters});
  t.after(()=>app.close());
  assert.equal(count,0);
  await app.host.enable('voice');
  await app.receive('/tts on','t1');
  await app.receive('/tts on','t1');
  await app.receive('/wake 07:10','t2');
  assert.match(sent.at(-1),/已提交/);
  await app.receive('/余额','t3');
  assert.match(sent.at(-1),/120/);
  assert.match(sent.at(-1),/210/);
  await app.host.restart('voice');
  assert.equal(signals[0].aborted,true);
  await app.receive('/tts off','t4');
  await app.host.disable('voice');
  assert.deepEqual(seen,['on1','07:10','off2']);
  assert.deepEqual(disposed,[1,2]);
  assert.equal(signals[1].aborted,true);
});

test('deployment needs injected approval service and a verified candidate inside its staging folder',async t=>{
  const sent=[],deployed=[];
  const app=await createDenia({pluginCommands:true,plugins:{'train-pipeline':{enabled:true}}},
    (_,text)=>sent.push(text),undefined,{adapters:{
      'train-pipeline':{deployModel:async data=>{deployed.push(data);return {ok:true};}},
    }});
  t.after(()=>app.close());
  const {stagingDir,service}=app.host.getPluginInstance('train-pipeline');
  const id='trial-1',dir=path.join(stagingDir,id);
  fs.mkdirSync(dir,{recursive:true});
  const bytes=Buffer.alloc(48);
  bytes.write('GGUF');bytes.writeUInt32LE(3,4);bytes.writeBigUInt64LE(1n,8);
  const modelPath=path.join(dir,'trial.gguf'),file=path.basename(modelPath);
  const sibling=path.join(dir,'unrelated');
  fs.writeFileSync(sibling,'keep');
  fs.writeFileSync(modelPath,bytes);
  assert.throws(()=>service.registerCandidate({id:'foreign',modelPath:sibling}),/OUTSIDE/);
  service.registerCandidate({id,modelPath});
  await app.receive('/训练 通过 '+id,'t5');
  assert.match(sent.at(-1),/未通过产物验收/);
  assert.equal(deployed.length,0);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(dir,'artifact-manifest.json'),JSON.stringify({
    file,version:1,genId:id,bytes:bytes.length,sha256,inference:{visible:true},
  }));
  await app.receive('/训练 通过 '+id,'t6');
  await app.receive('/训练 通过 '+id,'t6');
  assert.equal(deployed.length,1);
  assert.equal(deployed[0].candidate.artifactSha256,sha256);
  assert.equal(service.getState().candidates[0].status,'approved');
  assert.equal(fs.readFileSync(sibling,'utf8'),'keep');
  assert.equal(fs.existsSync(modelPath),false);
});

test('voice rules are preview-only and actual owner recordings need a separately injected transport',async t=>{
  const seen=[],audio=[],sent=[];
  const sendMedia=(key,item)=>audio.push([key,item]);
  const adapters={voice:{synthesize:async({text})=>{seen.push(text);return Buffer.from('synthetic-audio');}}};
  const config={pluginCommands:true,plugins:{voice:{enabled:true}}};
  const app=await createDenia(config,(_,text)=>sent.push(text),undefined,{adapters,sendMedia});
  t.after(()=>app.close());
  const {host}=app;
  const route=async(method,pathname,body,authorized=true)=>{
    let response;
    await host.handleHttpRoute({
      req:{method,headers:{}},url:{pathname},readBody:async()=>body,
      sendJson:(data,status=200)=>{response={status,data};},
    },authorized?{consoleRouteAuth:()=>({ok:true})}:{});
    return response;
  };
  const rules='/api/voice/rules';
  assert.equal((await route('POST',rules,{enabled:true},false)).status,403);
  assert.equal((await route('POST',rules,{dryRun:false})).status,400);
  assert.equal((await route('POST',rules,{enabled:true})).data.rules.dryRun,true);
  assert.equal((await route('GET','/api/voice/packs')).data.managementAvailable,false);
  assert.equal((await route('POST','/api/voice/packs/install',{})).status,501);
  assert.equal((await route('POST','/api/voice/send',{real:true})).status,403);
  assert.equal((await route('POST','/api/voice/send',{dryRun:true,text:'预览'})).data.dryRun,true);
  await app.receive('/tts say one','s1');
  assert.deepEqual(seen,[]);
  await host.restart('voice',{voiceDelivery:true});
  assert.equal((await route('GET',rules)).data.rules.enabled,true);
  assert.equal((await route('POST','/api/voice/tts-check')).data.voiceDelivery,true);
  await app.receive('/tts say token=sample-secret','s2');
  await app.receive('/tts say hello','s3');
  await app.receive('/tts say hello','s3');
  assert.deepEqual(seen,['hello']);
  assert.deepEqual(audio,[['private:local',{kind:'record',buffer:Buffer.from('synthetic-audio')}]]);
});

test('replacing a local model permission revokes access on the new activation',async t=>{
  const local=await localServer(t,()=>[{is_processing:true}]);
  const seen=local.calls;
  const app=await createDenia({background:true,plugins:{'local-work':{enabled:true}}},()=>{});
  t.after(()=>app.close());
  const id='local-work';
  await app.host.tick(id);
  assert.deepEqual(seen,[]);
  assert.equal((await app.host.restart(id,{modelBaseUrl:local.base})).ok,true);
  assert.equal(app.host.getPluginStatus(id).timers,1);
  await app.host.tick(id);
  assert.deepEqual(seen.map(x=>x.url),['/slots']);
  const old=app.host.getPluginInstance(id);
  assert.equal((await app.host.restart(id,{modelBaseUrl:''})).ok,true);
  assert.equal(app.host.getPluginStatus(id).timers,0);
  await app.host.tick(id);
  await assert.rejects(old.tick(),/PLUGIN_INACTIVE/);
  assert.equal(seen.length,1);
});

test('published controller references are cleared once before replacement and on shutdown',async t=>{
  const seen=[];
  const adapters={};
  const plugins={};
  for(const [id,key] of [['voice','setGsvController'],['twitter','setTwitterScheduler'],
      ['web-explore','setWebExploreScheduler'],['bili','setBiliShare']]) {
    plugins[id]={enabled:true};
    adapters[id]={[key]:async value=>{
      await new Promise(resolve=>setImmediate(resolve));
      seen.push([id,!!value]);
    }};
  }
  const app=await createDenia({plugins},()=>{},undefined,{adapters});
  t.after(()=>app.close());
  for (const id of ['voice','twitter','web-explore','bili']) {
    assert.equal((await app.host.restart(id)).ok,true,id);
  }
  await app.close();
  for(const id of ['voice','twitter','web-explore']) {
    assert.deepEqual(seen.filter(([key])=>key===id).map(([,v])=>v),[true,false,true,false],id);
  }
  assert.deepEqual(seen.filter(([key])=>key==='bili'),[]);
});

test('a rejected controller publication rolls back the adapter, plugin and all its registrations',async t=>{
  const seen=[];
  const app=await createDenia({plugins:{voice:{enabled:true}},pluginFailure:'isolate'},()=>{},undefined,{
    adapters:{voice:{async setGsvController(value){
      seen.push(!!value);
      if(value) throw Error('cannot register');
    }}},
  });
  t.after(()=>app.close());
  assert.deepEqual(seen,[true,false]);
  assert.equal(app.host.getPluginStatus('voice').reason,'START_FAILED');
  assert.equal(app.host.status().routeCount,0);
});
