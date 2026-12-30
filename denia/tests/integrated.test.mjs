import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

test('fresh independent evolution coexists with life, plugins, calls and owner-only memory',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-integrated-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  process.env.DENIA_HOME=home;
  const {createDenia}=await import('../src/core.mjs');
  const auth={provider:'fixture',self:'bot',owner:'local',peers:['peer'],groups:['club']};
  const conf={evolution:true,background:true,pluginControl:true,pluginCommands:true,
    plugins:{voice:{enabled:true},'diary-dream':{enabled:true}},routines:{diary:true,dream:true}};
  const sent=[],prompts=[];
  const open=(who=auth)=>createDenia(conf,(key,s)=>sent.push(s),undefined,{
    identity:who,chat:async messages=>{prompts.push(JSON.stringify(messages)); return '收到啦';}});
  let app=await open();
  t.after(()=>app.close());
  await app.receive('/prefer 色彩 浅蓝');
  await app.receive('/plugin restart voice');
  assert.equal(sent.at(-1),'voice active');
  await app.receive('我最喜欢的船是蓝色小帆船','choice');
  await app.receive('客人喜欢红茶','guest','private:peer');
  assert.doesNotMatch(prompts.at(-1),/小帆船/);
  assert.equal(await app.respond('喜欢什么船呢',{requestId:'q2'}),'收到啦');
  assert.match(prompts.at(-1),/小帆船/);
  assert.doesNotMatch(prompts.at(-1),/红茶/);
  assert.ok(app.reads['/api/socialV2/state']().life);
  assert.ok(app.reads['/api/socialV2/state']().emotion);
  assert.equal(app.reads['/api/socialV2/memory']().recall,true);
  await app.close();
  await assert.rejects(open({...auth,owner:'another'}),/OWNER_BINDING_MISMATCH/);
  await assert.rejects(open({...auth,self:'other'}),/OWNER_BINDING_MISMATCH/);
  app=await open();
  await app.receive('/now 色彩');
  assert.equal(sent.at(-1),'浅蓝');
  await app.receive('/recall 帆船');
  assert.match(sent.at(-1),/帆船/);
  await app.receive('/forget');
  await app.close();
  app=await open();
  assert.equal(app.reads['/api/socialV2/memory']().recall,false);
  await app.receive('/recall 帆船');
  assert.doesNotMatch(sent.at(-1),/帆船/);
  const db=new DatabaseSync(path.join(home,'life.sqlite'),{readOnly:true});
  try {assert.equal(db.prepare('SELECT count(*) n FROM canonical_world_state').get().n,1);}
  finally {db.close();}
});
