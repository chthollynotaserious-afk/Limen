import {test} from 'node:test';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';

test('workbench boot is isolated from ordinary profiles and never prints a token in redirected output', {timeout:20000},async t=>{
  const home=temporaryHome(t),profile=path.join(home,'.denia-workbench');
  const config=path.join(profile,'config.json');
  fs.writeFileSync(path.join(home,'config.json'),'not a valid ordinary profile');
  const token=randomUUID(),env={PATH:process.env.PATH,HOME:home,USERPROFILE:home,DENIA_HOME:home};
  const args=['main.mjs','--workbench'];
  const fail=(reason,...extra)=>{
    const result=spawnSync(process.execPath,[...args,...extra],{env,encoding:'utf8',timeout:5000});
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,reason);
    assert.ok(!result.stderr.includes(token));
  };
  fail(/WORKBENCH_TOKEN_REQUIRED/);
  assert.equal(fs.existsSync(config),false);
  env.DENIA_ADMIN_TOKEN=token;
  fail(/WORKBENCH_ENDPOINT/,'--endpoint','http://192.0.2.1/chat','--name','fixture');
  fail(/WORKBENCH_MODEL/,'--server','/example','--gguf','../model.gguf');
  const launch=async(...extra)=>{
    const app=spawn(process.execPath,[...args,...extra],{env,stdio:['ignore','pipe','pipe']});
    const exit=once(app,'exit');
    t.after(()=>{if (app.exitCode===null&&!app.signalCode) app.kill('SIGKILL');});
    let stderr='',stdout='',port;
    app.stderr.on('data',chunk=>{stderr+=chunk;});
    app.stdout.on('data',chunk=>{stdout+=chunk;});
    const lines=createInterface({input:app.stderr});
    for await (const line of lines) {
      if (line.startsWith('DENIA_ENDPOINTS ')) {
        const ports=JSON.parse(line.slice(16));
        assert.deepEqual(Object.keys(ports),['admin']);
        port=ports.admin;
      }
      if (line==='DENIA_READY') break;
    }
    assert.ok(port,stderr);
    const call=async(s,data)=>{
      const res=await fetch('http://127.0.0.1:'+port+'/manage/'+s,{method:data?'POST':'GET',
        headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(data)});
      const result=await res.json();
      assert.equal(result.ok,true,JSON.stringify(result));
      return result.data;
    };
    const stop=async()=>{
      app.kill('SIGTERM');
      assert.deepEqual(await exit,[0,null]);
      assert.equal(stdout,'');
      assert.ok(!stderr.includes(token));
    };
    return {call,stop};
  };
  let {call,stop}=await launch();
  const cfg=fs.readFileSync(config,'utf8');
  assert.equal(JSON.parse(cfg).background,false);
  assert.ok(!cfg.includes(token));
  if (process.platform!=='win32') assert.equal(fs.statSync(config).mode&0o077,0);
  const overview=await call('overview');
  assert.equal(overview.status.activeCount,Object.keys(JSON.parse(cfg).plugins).length);
  assert.equal(overview.models.localModelConfigured,false);
  await call('command',{text:'/remember 手绘的小猫',confirm:true});
  await stop();
  fail(/WORKBENCH_ALREADY_CONFIGURED/,'--name','replacement');
  assert.equal(fs.readFileSync(config,'utf8'),cfg);
  ({call,stop}=await launch());
  assert.match((await call('command',{text:'/memory'})).reply,/手绘的小猫/);
  await stop();
  const {base,calls}=await localServer(t,()=>({choices:[{message:{content:'新的会话'}}]}));
  env.DENIA_WORKBENCH_HOME=path.join(home,'another');
  ({call,stop}=await launch('--endpoint',base+'/v1/chat/completions','--name','demo'));
  assert.equal((await call('chat',{text:'你好'})).reply,'新的会话');
  assert.equal(calls.length,1);
  assert.doesNotMatch(JSON.stringify(calls[0].data),/手绘的小猫/);
  await stop();
});

test('workbench, normal and offline profiles ignore inherited state locations including LifeSim and sealing defaults',t=>{
  const home=temporaryHome(t);
  const other=path.join(home,'discarded');
  fs.mkdirSync(other);
  const regular=path.join(home,'personal'),workbench=path.join(home,'lab');
  const env={HOME:home,USERPROFILE:home,PATH:process.env.PATH,DENIA_HOME:regular,DENIA_WORKBENCH_HOME:workbench,
    DENIA_SEALED_FILE:path.join(other,'sealed.json'),DENIA_MEMORY_DB:path.join(other,'history.sqlite'),
    DENIA_STATE_DIR:other,DENIA_VISION_USAGE_FILE:path.join(other,'usage.jsonl')};
  const script=`
    import {lifeData} from '../lifesim/src/paths.mjs';
    import {lifeSimDbPath} from './src/lifesim-paths.js';
    import {resolveSealedFile} from './src/recall/sealed.mjs';
    import {DATA_ROOT} from './src/paths.mjs';
    console.log(JSON.stringify([DATA_ROOT,lifeData('life.sqlite'),lifeSimDbPath(),resolveSealedFile()]));
  `;
  for (const [flag,root] of [['--workbench',workbench],['--offline',path.join(home,'.denia-sandbox')],['normal',regular]]) {
    const result=spawnSync(process.execPath,['--input-type=module','-e',script,'--',flag],{encoding:'utf8',env,timeout:6000});
    assert.equal(result.status,0,result.stderr);
    const life=path.join(root,'life.sqlite');
    assert.deepEqual(JSON.parse(result.stdout),[root,life,life,path.join(root,'state','memory-sealed.json')]);
  }
  assert.deepEqual(fs.readdirSync(other),[]);
});
