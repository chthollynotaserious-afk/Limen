import {test} from 'node:test';
import {once} from 'node:events';
import {spawn,spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';

test('a live workspace has one writer, recovers after exit and aborts its own pending startup', {timeout:20000},async t=>{
  const root=temporaryHome(t);
  const main=fileURLToPath(new URL('../main.mjs',import.meta.url));
  const env={HOME:root,PATH:process.env.PATH,DENIA_HOME:root,TMPDIR:root,SystemRoot:process.env.SystemRoot};
  const launch=()=>{
    const child=spawn(process.execPath,[main],{env,stdio:['pipe','pipe','pipe']});
    let log='';
    child.stderr.on('data',data=>{log+=data;});
    const exit=once(child,'exit');
    t.after(async()=>{
      if (child.exitCode===null && !child.signalCode) {child.kill('SIGKILL');await exit;}
    });
    return {child,exit,log:()=>log};
  };
  const waitFor=async check=>{
    for(let i=0;i<200;i++) {if (check()) return;await delay(25);}
    assert.fail('condition not reached');
  };
  const first=launch();
  await waitFor(()=>first.log().includes('DENIA_READY'));
  const second=spawnSync(process.execPath,[main],{env,input:'/exit\n',encoding:'utf8',timeout:4000});
  assert.equal(second.status,1);
  assert.match(second.stderr,/DENIA_HOME_BUSY/);
  first.child.kill('SIGKILL');await first.exit;
  const third=spawnSync(process.execPath,[main],{env,input:'/exit\n',encoding:'utf8',timeout:4000});
  assert.equal(third.status,0,third.stderr);
  if (process.platform==='win32') return;
  const executable=path.join(root,'slow-server'),marker=path.join(root,'marker');
  fs.writeFileSync(executable,`#!/usr/bin/env node
const fs=require('node:fs');
const marker=${JSON.stringify(marker)};
process.once('SIGTERM',()=>{fs.writeFileSync(marker,'closed');process.exit(0);});
fs.writeFileSync(marker,'running');
setInterval(()=>{},1000);
`,{mode:0o700});
  fs.mkdirSync(path.join(root,'models'));
  fs.writeFileSync(path.join(root,'models','fixture.gguf'),'fake');
  fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({managedModel:{executable,modelFile:'fixture.gguf',startTimeoutMs:10000}}));
  const slow=launch();
  await waitFor(()=>fs.existsSync(marker));
  slow.child.kill('SIGTERM');
  const [code]=await slow.exit;
  assert.equal(code,0,slow.log());
  assert.equal(fs.readFileSync(marker,'utf8'),'closed');
  assert.ok(!fs.readdirSync(root).some(x=>x.startsWith('denia-model-')));
});
