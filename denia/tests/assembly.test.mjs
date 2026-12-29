import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {root} from '../scripts/plugins.mjs';

function run(cwd,args) {
  const result=spawnSync(process.execPath,args,{cwd,encoding:'utf8',timeout:25000});
  assert.ifError(result.error);
  return result;
}
test('assembly copies only chosen plugins and leaves existing output untouched',t=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'denia-assemble-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const dir=path.join(base,'selected modules');
  const build=(...args)=>run(root,['--experimental-vm-modules','scripts/assemble.mjs',...args]);
  for (const ids of [['missing'],['voice','voice'],['../escape']]) {
    const bad=build(dir,...ids);
    assert.notEqual(bad.status,0);
    assert.match(bad.stderr,/DUPLICATE_OR_UNKNOWN_PLUGIN/);
    assert.equal(fs.existsSync(dir),false);
  }
  const selected=build(dir,'voice','local-work','room-outreach');
  assert.equal(selected.status,0,selected.stderr);
  const result=JSON.parse(selected.stdout);
  assert.deepEqual([result.plugins,result.addons,result.errors],[2,1,[]]);
  const out=path.join(dir,'denia');
  assert.deepEqual(fs.readdirSync(path.join(out,'src/plugins')).sort(),['local-work','voice']);
  assert.deepEqual(fs.readdirSync(path.join(out,'src/addons')),['room-outreach']);
  for (const name of ['tests','scripts/test.mjs','node_modules','.git','.env','config.json','state']) {
    assert.equal(fs.existsSync(path.join(out,name)),false,name);
  }
  assert.ok(fs.existsSync(path.join(out,'scripts/stage-voice.mjs')));
  assert.ok(!fs.existsSync(path.join(out,'scripts/run-visual-worker.mjs')));
  const worker=path.join(base,'worker');
  const resultWorker=build(worker,'selfie');
  assert.equal(resultWorker.status,0,resultWorker.stderr);
  const helper=run(path.join(worker,'denia'),['--input-type=module','-e',"import './scripts/visual-worker.mjs'"]);
  assert.equal(helper.status,0,helper.stderr);
  assert.ok(fs.existsSync(path.join(worker,'denia/scripts/run-visual-worker.mjs')));
  assert.ok(!fs.existsSync(path.join(worker,'denia/scripts/stage-voice.mjs')));
  const marker=path.join(dir,'keep');
  fs.writeFileSync(marker,'untouched');
  assert.notEqual(build(dir).status,0);
  assert.equal(fs.readFileSync(marker,'utf8'),'untouched');
  for(const name of ['plugins.mjs','check-boundaries.mjs']) {
    const audit=run(out,['--experimental-vm-modules','scripts/'+name,'--json']);
    assert.equal(audit.status,0,audit.stderr);
    assert.deepEqual(JSON.parse(audit.stdout).errors,[]);
  }
  const lean=path.join(base,'base');
  const empty=build(lean);
  assert.equal(empty.status,0,empty.stderr);
  assert.equal(JSON.parse(empty.stdout).plugins,0);
  const smoke=run(path.join(lean,'denia'),['scripts/smoke.mjs']);
  assert.equal(smoke.status,0,smoke.stderr);
  assert.deepEqual(JSON.parse(smoke.stdout),{ok:true,active:[],routes:0,life:true,memory:true});
});
