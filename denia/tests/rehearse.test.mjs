import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {capture,verify} from '../src/migration.mjs';
import {temporaryHome} from './fixture.mjs';

test('rehearse a full synthetic character, two memory stores and world without an account transport',async t=>{
  const home=temporaryHome(t);
  const at=name=>path.join(home,name);
  const {createDenia}=await import('../src/core.mjs');
  const identity={owner:'10001',self:'20002'};
  const app=await createDenia({onebot:identity,evolution:true,life:true},()=>{},undefined,{chat:async()=>'离线'});
  try {await app.receive('今天读了一本书','seed-0');} finally {await app.close();}
  fs.mkdirSync(at('character/memory'),{recursive:true});
  for (const name of ['diary','dreams']) fs.mkdirSync(at(name),{recursive:true});
  fs.writeFileSync(at('character/persona.md'),'# Denia\n仅供迁移测试。');
  fs.writeFileSync(at('character/memory/memory-card.json'),'{"records":[]}');
  fs.writeFileSync(at('state/self-identity.json'),JSON.stringify({userId:identity.self}));
  const profile=at('snapshot');
  await capture({character:at('character'),state:at('state'),life:at('life.sqlite'),
    diary:at('diary'),dreams:at('dreams')},profile,identity.owner);
  const before=verify(profile);
  const run=spawnSync(process.execPath,['scripts/rehearse.mjs',profile],{
    encoding:'utf8',timeout:45000,input:JSON.stringify(identity),
    env:{HOME:home,PATH:process.env.PATH,TMPDIR:home,TZ:'UTC'},
  });
  assert.equal(run.status,0,run.stdout+run.stderr);
  const result=JSON.parse(run.stdout);
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.stage,'done');
  for (const name of ['integrated','unplugged','recall','replaySafe','shadow','cleaned']) assert.equal(result[name],true,name);
  assert.equal(result.night,2);
  assert.equal(result.plugins,13);
  assert.deepEqual(before,verify(profile));
});
