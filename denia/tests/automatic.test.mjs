import test from 'node:test';
import assert from 'node:assert/strict';
import {autonomousRooms} from '../src/addons/room-outreach/automatic.mjs';

test('autonomous outreach needs current consent, quiet window, current revision, privacy checks and reserved delivery',async()=>{
  const key='group:sim';
  let at=Date.parse('2026-01-01T06:00:00Z'),seen={at,revision:1},tick,forget,output='你好！',run,effects=0;
  const data={days:{}};
  const ctx={config:{automatic:true,delivery:true,idleMinutes:10,startHour:8,endHour:18,timeZone:'UTC',dailyLimit:2},
    signal:new AbortController().signal,isBusy:()=>false,now:()=>at,setInterval:fn=>{tick=fn;},
    onDispose:()=>{},registerSessionHook:(_,fn)=>{forget=fn;},service:{automation:true,roomActivity:()=>seen,
      generatePublic:async()=>{run?.();return output;},sendApproved:async()=>{
        assert.equal(data.days[key].outcome,'claimed');effects++;throw Error('no receipt');
      }}};
  const control=autonomousRooms(ctx,{state:data,record:(k,day,outcome)=>{data.days[k]={day,outcome};},
    drafts:new Map(),targets:new Set([key])});
  await tick();
  assert.equal(effects,0);
  control.manage(key,'on');
  at+=3600000;
  await tick();
  assert.equal(effects,0);
  at+=3600000;
  run=()=>{seen={revision:2,at};};
  await tick();
  assert.equal(effects,0);
  run=null;output='主人不在';
  at+=600001;
  await tick();
  assert.equal(effects,0);
  output='好久不见！';
  seen={revision:3,at};
  at+=600001;
  await tick();
  assert.equal(effects,1);
  assert.equal(data.days[key].outcome,'unknown');
  seen={revision:4,at};
  at+=600001;
  await tick();
  assert.equal(effects,1);
  forget();
  assert.equal(control.count(),0);
});

test('global controls cannot broaden the configured set or publish a generation after pause and resume',async()=>{
  const target='private:alice';
  let now=Date.parse('2026-07-08T12:00:00Z'),tick,output=0,seen={revision:1,at:now},during;
  const ctx={config:{automatic:true,delivery:true,idleMinutes:5,startHour:8,endHour:18,timeZone:'UTC',dailyLimit:2},
    signal:new AbortController().signal,isBusy:()=>false,now:()=>now,setInterval:fn=>{tick=fn;},
    onDispose:()=>{},registerSessionHook:()=>{},service:{automation:true,roomActivity:()=>seen,
      generatePublic:async()=>{during?.();return '你好！';},sendApproved:async()=>{output++;}}};
  const state={days:{}};
  const control=autonomousRooms(ctx,{state,record:(k,day,outcome)=>{state.days[k]={day,outcome};},
    drafts:new Map(),targets:new Set([target])});
  assert.deepEqual(control.status().targets,[]);
  control.manage('setTargets',target);
  assert.match(control.manage('setTargets','private:unknown'),/授权/);
  assert.deepEqual(control.status().effectiveTargets,[target]);
  now+=360000;
  during=()=>{control.manage('pause');control.manage('resume');now+=360000;};
  await tick();
  assert.equal(output,0);
  during=null;
  control.manage('pause');
  assert.equal(control.status().paused,true);
  assert.deepEqual(control.status().effectiveTargets,[]);
  control.manage('disable');control.manage('resume');
  now+=360000;
  await tick();
  assert.equal(output,0);
  control.manage('enable');
  now+=360000;
  await tick();
  assert.equal(output,1);
  control.manage('setTargets','none');
  assert.deepEqual(control.status().targets,[]);
});
