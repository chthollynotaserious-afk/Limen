import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

test('drop-in example works without any host edit or service grant, and disappears cleanly',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'denia-example-'));
  process.env.DENIA_HOME=path.join(root,'home');
  const {createDenia}=await import('../src/core.mjs');
  const addonsDir=path.join(root,'addons'),addon=path.join(addonsDir,'ping');
  const sent=[];
  const open=plugins=>createDenia({pluginCommands:true,pluginControl:true,plugins},(_,text)=>sent.push(text),undefined,{
    addonsDir,identity:{provider:'custom',self:'bot',owner:'user',peers:['guest']},
  });
  fs.cpSync(fileURLToPath(new URL('../examples/ping/',import.meta.url)),addon,{recursive:true});
  let app=await open({ping:{enabled:true,label:'收到'}});
  t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});
  await app.receive('/ping','x1','private:guest');
  assert.equal(sent.length,0);
  await app.receive('/ping','x1');
  await app.receive('/ping','x1');
  assert.deepEqual(sent,['收到 1']);
  await app.receive('/plugin restart ping','x2');
  await app.receive('/ping','x3');
  assert.equal(sent.at(-1),'收到 2');
  assert.deepEqual(app.host.getStatusHook('ping'),{count:2});
  await app.close();
  fs.rmSync(addon,{recursive:true});
  app=await open({ping:{enabled:false}});
  assert.equal(app.host.getPluginStatus('ping'),null);
  await app.receive('/ping','x4');
  assert.equal(sent.at(-1),'未知命令。');
});
