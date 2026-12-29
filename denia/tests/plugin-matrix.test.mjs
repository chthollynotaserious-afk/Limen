import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {grants} from '../src/plugin-policy.mjs';

const app=fileURLToPath(new URL('../',import.meta.url));
const plugins=path.join(app,'src/plugins');
const ids=Object.keys(grants).sort();
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'denia-matrix-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('zero plugins, each physical plugin alone, then a full offline installation', {timeout:90000}, t=>{
  const root=temp(t), copy=path.join(root,'denia'), target=path.join(copy,'src/plugins');
  assert.deepEqual(fs.readdirSync(plugins).sort(),ids);
  fs.cpSync(app,copy,{recursive:true,filter:p=>p!==plugins && !['tests','scripts'].includes(path.basename(p))});
  fs.cpSync(path.join(app,'../lifesim'),path.join(root,'lifesim'),{recursive:true});
  fs.writeFileSync(path.join(copy,'deny.mjs'),`
    import net from 'node:net';
    import child from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    function deny(){console.error('UNEXPECTED_EFFECT');process.exit(5);}
    net.Socket.prototype.connect=net.Server.prototype.listen=globalThis.fetch=deny;
    for(const api of ['spawn','exec','fork','execFile','spawnSync','execSync','execFileSync']) child[api]=deny;
    syncBuiltinESMExports();
  `);
  const start=name=>{
    const home=path.join(root,name);
    fs.mkdirSync(home);
    const result=spawnSync(process.execPath,['--import','./deny.mjs','main.mjs','--offline'],{
      cwd:copy,env:{HOME:home,USERPROFILE:home,PATH:process.env.PATH,SystemRoot:process.env.SystemRoot},
      input:'/status\n/remember regression\n/memory\n/exit\n',encoding:'utf8',timeout:10000});
    assert.equal(result.status,0,name+' '+result.stderr);
    assert.doesNotMatch(result.stderr,/TURN_FAILED|UNEXPECTED_EFFECT/);
    const rows=result.stdout.trim().split('\n').map(s=>JSON.parse(s).text);
    assert.equal(rows[2],'regression');
    const state=JSON.parse(rows[0]);
    assert.deepEqual(state.loadErrors,[]);
    return state;
  };
  assert.equal(start('empty').activeCount,0);
  for (const id of ids) {
    const dst=path.join(target,id);
    fs.cpSync(path.join(plugins,id),dst,{recursive:true});
    const state=start(id);
    assert.equal(state.activeCount,1,id);
    assert.equal(state.plugins[0].id,id);
    assert.equal(state.plugins[0].timers,0,id);
    fs.rmSync(dst,{recursive:true});
  }
  fs.cpSync(plugins,target,{recursive:true});
  assert.equal(start('all').activeCount,ids.length);
});

test('every built-in can be removed and reactivated while the rest keep serving',async t=>{
  process.env.DENIA_HOME=temp(t);
  const {createDenia}=await import('../src/core.mjs');
  const replies=[];
  const core=await createDenia({plugins:Object.fromEntries(ids.map(id=>[id,{enabled:true}]))},
    async(_,text)=>replies.push(text));
  t.after(()=>core.close());
  const {host}=core;
  const original=host.listRoutes().map(r=>r.method+' '+r.path).sort();
  for (const id of ids) {
    const previous=host.getPluginInstance(id);
    assert.equal((await host.disable(id)).ok,true,id);
    assert.equal(host.listRoutes().some(r=>r.pluginId===id),false,id);
    assert.equal(host.status().activeCount,ids.length-1,id);
    if(id==='diary-dream') assert.equal(host.getJob('dream'),null);
    await core.receive('/memory');
    assert.equal(replies.at(-1),'暂无记录。');
    assert.equal((await host.enable(id)).ok,true,id);
    assert.notEqual(host.getPluginInstance(id),previous);
    assert.equal((await host.restart(id)).ok,true,id);
    assert.equal(host.status().activeCount,ids.length);
    assert.deepEqual(host.listRoutes().map(r=>r.method+' '+r.path).sort(),original);
    assert.equal(host.getPluginStatus(id).faults,0,id);
  }
  const {openRoutines}=await import('../src/routines.mjs');
  const at=Date.parse('2026-12-03T22:40Z');
  let settle;
  const engine=openRoutines({owner:'10001',flags:{diary:true},getJob:host.getJob,now:()=>at,
    blocked:()=>false,vetoed:()=>false,history:()=>[{conversationKey:'private:10001',ts:at-3600000,text:'在家画画'}],
    generate:()=>new Promise(resolve=>{settle=resolve;})});
  const pending=engine.tick();
  await host.disable('diary-dream');
  settle('{"notes":["主人在家画画"]}');
  await pending;
  assert.equal(engine.status()[0].state,'cancelled');
  assert.equal(fs.existsSync(path.join(process.env.DENIA_HOME,'diary/entries')),false);
  await engine.close();
});

test('plain text core boots from a minimal archive without external npm packages, LifeSim, plugins or scripts',t=>{
  const root=temp(t),minimal=path.join(root,'denia');
  fs.mkdirSync(minimal);
  for (const file of ['main.mjs','package.json']) fs.copyFileSync(path.join(app,file),path.join(minimal,file));
  fs.cpSync(path.join(app,'src'),path.join(minimal,'src'),{recursive:true,filter:source=>
    !['plugins','addons','onebot.mjs','life.mjs','public-world.mjs','continuity.mjs','evolution.mjs',
      'routines.mjs','exploration-budget.js','materials.mjs'].includes(path.basename(source))});
  const r=spawnSync(process.execPath,['main.mjs'],{cwd:minimal,encoding:'utf8',timeout:6000,
    env:{HOME:root,USERPROFILE:root,PATH:process.env.PATH,SystemRoot:process.env.SystemRoot},
    input:'/status\n/remember independent\n/memory\n/exit\n'});
  assert.equal(r.status,0,r.stderr);
  const rows=r.stdout.trim().split('\n').map(line=>JSON.parse(line).text);
  assert.equal(JSON.parse(rows[0]).activeCount,0);
  assert.equal(rows[2],'independent');
});
