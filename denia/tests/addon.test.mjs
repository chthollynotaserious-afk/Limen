import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-addon-'));
process.env.DENIA_HOME=home;
after(()=>fs.rmSync(home,{recursive:true,force:true}));
const {createDenia}=await import('../src/core.mjs');
const owner='private:owner',peer='private:friend',group='group:test';
const identity={provider:'fixture',owner:'owner',self:'bot',peers:['friend'],groups:['test']};
const configured=(delivery=false,targets=[peer,group])=>({
  pluginCommands:true,persona:'OWNER_SENTINEL',plugins:{'room-outreach':{enabled:true,targets,delivery}},
});

test('optional add-on is selected explicitly and can only preview public, recently active rooms',async t=>{
  const calls=[],sent=[];
  const send=(key,text)=>sent.push({key,text});
  const options={identity,chat:async input=>{calls.push(input);return '早上好呀。';}};
  let core=await createDenia({},send,undefined,options);
  t.after(()=>core.close());
  assert.equal(core.host.getPluginStatus('room-outreach'),null);
  await core.close();
  await assert.rejects(createDenia(configured(true,['private:unknown']),send,undefined,options),/startup failed/);
  core=await createDenia(configured(),send,undefined,options);
  const draft=()=>core.receive('/room draft '+group);
  await draft();
  assert.equal(calls.length,0);
  await core.receive('/room draft '+group,'a1',group);
  assert.equal(calls.length,0);
  await core.receive('group-secret','a2',group);
  await core.receive('/remember OWNER_PRIVATE');
  await draft();
  assert.match(sent.at(-1).text,/仅预览/);
  assert.equal(calls.at(-1).length,1);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)),/OWNER|group-secret|private:|group:/);
  await core.receive('/room send '+group+' invalid');
  assert.equal(sent.filter(s=>s.key===group).length,1);
  await core.receive('/forget');
  assert.equal(core.host.getStatusHook('outreach').drafts,0);
  assert.equal(core.reads['/api/socialV2/history']().length,0);
});

test('draft confirmation is specific to one target and invalidates on traffic, reload and restart',async t=>{
  const sent=[];
  const open=()=>createDenia(configured(true),(key,text)=>{
    sent.push({key,text});
    if (key===group && text==='大家好呀。') throw Error('uncertain');
  },undefined,{identity,chat:async input=>input.length===1?'大家好呀。':'reply'});
  let core=await open();
  t.after(()=>core.close());
  const command=async text=>{await core.receive('/room '+text);assert.equal(sent.at(-1).key,owner);return sent.at(-1).text;};
  const draft=async key=>(await command('draft '+key)).match(/ ([a-f0-9]{8})$/)[1];
  const send=(key,id)=>command('send '+key+' '+id);
  await core.receive('hello','b1',peer);
  await core.receive('hello','b1',group);
  let id=await draft(peer);
  assert.match(await send(group,id),/失效/);
  await core.receive('new','b2',peer);
  assert.match(await send(peer,id),/失效/);
  id=await draft(peer);
  await core.host.restart('room-outreach');
  assert.match(await send(peer,id),/失效/);
  assert.match(await send(peer,await draft(peer)),/已按确认/);
  assert.match(await send(group,await draft(group)),/结果未确认/);
  await core.close();
  core=await open();
  await core.receive('again','b3',group);
  assert.match(await command('draft '+group),/避免重复/);
  assert.equal(sent.filter(s=>s.key===group && s.text==='大家好呀。').length,1);
  assert.equal(sent.filter(s=>s.key===peer && s.text==='大家好呀。').length,1);
  assert.deepEqual(core.reads['/api/socialV2/history'](),[]);
});
