import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('manual and scheduled night operations share one claim, consent and stop signal',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'denia-night-'));
  process.env.DENIA_HOME=root;
  fs.mkdirSync(path.join(root,'state'));
  const {openPlugins}=await import('../src/services.mjs');
  const {openRoutines}=await import('../src/routines.mjs');
  const owner='10001';
  let at=Date.parse('2026-12-03T15:00Z'),engine,runs=0;
  const host=await openPlugins({owner,config:{plugins:{'diary-dream':{enabled:true}}},
    routines:()=>engine,busy:()=>false});
  t.after(async()=>{
    await host.stop();
    await engine?.close();
    fs.rmSync(root,{recursive:true,force:true});
  });
  const route=async (pathname,method='GET',body={})=>{
    let reply;
    await host.handleHttpRoute({
      req:{method,headers:{}},url:{pathname},
      readBody:async()=>body,sendJson:(data,status=200)=>{reply={status,data};},
    },{ownerRouteAuth:()=>({ok:true}),consoleRouteAuth:()=>({ok:true})});
    return reply;
  };
  assert.equal((await route('/api/diary/status')).data.status.registered,true);
  assert.equal((await route('/api/diary/trigger','POST')).status,503);
  engine=openRoutines({owner,now:()=>at,getJob:host.getJob,blocked:()=>false,vetoed:()=>false,
    history:()=>[{conversationKey:'private:'+owner,ts:at-2000000,text:'我今天读了一本书'}],
    flags:{diary:true,dream:true},generate:async()=>{runs++;return '{"notes":["主人今天读了一本书"]}';}});
  assert.equal((await route('/api/diary/status')).data.available,true);
  assert.equal((await route('/api/diary/trigger','POST')).data.ok,true);
  assert.equal((await route('/api/diary/trigger','POST',{force:true})).status,409);
  at=Date.parse('2026-12-03T22:37Z');
  await engine.tick();
  assert.equal(runs,1);
  assert.equal((await route('/api/dream/status')).data.available,true);
  assert.equal((await route('/api/dream/schedule','POST',{enabled:false})).data.ok,true);
  assert.equal((await route('/api/dream/status')).data.available,false);
  assert.equal((await route('/api/dream/run','POST',{force:true})).status,503);
  await host.disable('diary-dream');
  assert.equal(engine.jobStatus('diary').enabled,false);
  assert.equal(host.status().routeCount,0);
  await host.enable('diary-dream',{diary:{enabled:false}});
  assert.equal(engine.jobStatus('diary').registered,false);
  assert.equal(engine.jobStatus('dream').enabled,false);
});
