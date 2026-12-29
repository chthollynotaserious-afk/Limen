import test from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';

test('voice engine commands are typed, persist ownership and only idle-stop the acquired engine',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {operation}=await import('../src/channels/operations.mjs');
  let lease=null,idleSeconds=0,busy=false;
  const local=await localServer(t,({data})=>{
    if (data.action==='status') return {ok:true,lease,active:lease?'active':'inactive',ready:!!lease,
      busy,idleSeconds,availableMb:10000,hidden:'private'};
    if (data.action==='start') {lease=data.lease;return {ok:true,lease,ready:true};}
    if (data.action==='stop'&&lease===data.lease&&idleSeconds>=data.ifIdleSeconds) {
      lease=null;return {ok:true,lease:data.lease,stopped:true};
    }
    return {ok:false};
  });
  const config={background:true,pluginCommands:true,plugins:{voice:{enabled:true,maxSelfStartsPerHour:1,
    idleMinutes:1,engineControl:{endpoint:local.base+'/engine'}}}};
  const sent=[];
  const open=()=>createDenia(config,(_,s)=>sent.push(s));
  let app=await open();
  t.after(()=>app.close());
  const run=(name,body)=>operation(app,body?'POST':'GET','/api/gsv/'+name,body);
  assert.equal(local.calls.length,0);
  await app.receive('/tts on');
  assert.match(sent.at(-1),/就绪/);
  assert.equal((await run('status')).data.owned,true);
  assert.doesNotMatch(JSON.stringify((await run('status')).data),/lease|private/);
  await app.close();app=await open();
  assert.equal((await run('status')).data.owned,true);
  idleSeconds=62;busy=true;
  await app.host.tick('voice');
  assert.ok(lease);
  busy=false;
  await app.host.tick('voice');
  assert.equal(lease,null);
  assert.equal(local.calls.at(-1).data.ifIdleSeconds,60);
  assert.equal((await run('start',{actor:'self'})).status,200);
  assert.equal((await run('stop',{})).status,200);
  assert.equal((await run('start',{actor:'self'})).status,429);
  lease='different-engine';
  assert.equal((await run('stop',{})).data.code,'ENGINE_NOT_OWNED');
  assert.equal(local.calls.at(-1).data.action,'status');
});
