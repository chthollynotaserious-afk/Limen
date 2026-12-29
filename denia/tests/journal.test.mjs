import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const {mcpServer}=await import('../src/channels/mcp.mjs');
const {sleepPlan}=await import('../src/plugins/diary-dream/night.mjs');
const {DEFAULT_DREAM_SCHEDULE}=await import('../src/plugins/diary-dream/dream-schedule.mjs');
const {openRoutines}=await import('../src/routines.mjs');

test('diary and private publication drafts are writable only through owner consent and never published by a tool',async t=>{
  const send=[];
  const start=manual=>createDenia({pluginCommands:true,plugins:{'diary-dream':{enabled:true,manual}}},(...a)=>send.push(a));
  let app=await start(false);
  t.after(()=>app.close());
  const run=async s=>(await app.owner.command(s,{confirm:true})).reply;
  assert.match(await run('/entry add 不保存'),/未启用/);
  await app.close();app=await start(true);
  const rpc=mcpServer(app,{ownerData:true,proposals:true,scopes:['diary']});
  const call=async(name,args={})=>{
    const res=await rpc.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
    assert.equal(res.result?.isError,false,JSON.stringify(res));
    return res.result.content[0].text;
  };
  const proposal=JSON.parse(await call('write_diary',{body:'第一本独立的手记'}));
  assert.deepEqual(JSON.parse(await call('list_diaries')),[]);
  const saved=await run('/review approve '+proposal.id);
  const id=saved.split(' ').at(-1);
  assert.match(await call('read_diary',{id}),/独立的手记/);
  assert.match(await call('search_diaries',{query:'手记'}),/手记/);
  await run('/entry add 第一本独立的手记');
  assert.equal(JSON.parse(await call('list_diaries')).length,1);
  const draft=JSON.parse(await call('qzone_draft_create',{body:'一张明信片',visibility:'friends'}));
  const ref=(await run('/review approve '+draft.id)).split(' ').at(-1);
  assert.match(await call('qzone_draft_preview',{id:ref}),/仅预览\nfriends\n一张明信片/);
  assert.doesNotMatch(await call('qzone_draft_list'),/\/tmp|\/home/);
  assert.equal(send.length,0);
  await run('/entry schedule 23:50');
  assert.match(await call('dream_schedule_get'),/23:50/);
  await run('/entry schedule off');
  assert.equal(JSON.parse(await call('dream_schedule_get')).enabled,false);
  await run('/entry schedule auto');
});
test('sleep detection excludes questions, persists a single draw and locks the same London night across midnight and the autumn fold',async()=>{
  let draws=0,storage;
  const state={readJson:()=>storage,writeJsonAtomic:(_,x)=>storage=x};
  const config={...DEFAULT_DREAM_SCHEDULE,coSleepProbability:1,coSleepDelayMinMs:900000,coSleepDelayMaxMs:900000};
  const planner=()=>sleepPlan(state,()=>config,()=>{draws++;return 0.2;});
  const before=Date.parse('2026-10-24T21:20:00Z');
  planner().observe('你去睡了吗？',before);
  planner().observe('晚安',before-36000000);
  assert.equal(draws,0);
  planner().observe('晚安',before);
  planner().observe('晚安',before+5000);
  assert.equal(draws,2);
  assert.equal(planner().due('22:28',before+480000),false);
  const runs=[];
  let now=before;
  const signal=new AbortController().signal;
  const jobs={diary:{due:c=>c.startsWith('22:'),signal,run:async()=>{runs.push('diary');return 'private';}},
    dream:{...planner(),signal,run:async data=>{runs.push('dream-'+data.day);return 'private';}}};
  const start=()=>openRoutines({owner:'local',flags:{dream:true,diary:true},getJob:k=>jobs[k],now:()=>now,blocked:()=>false,
    vetoed:()=>false,snapshot:()=>({}),history:()=>[{conversationKey:'private:local',text:'晚安',ts:before,isOwner:true}],
    generate:async()=>''});
  let engine=start();
  try {
    await engine.observe('晚安');
    now+=1250000;
    await engine.tick();
    await engine.tick();
    await engine.close();engine=start();
    for(const time of ['00:30','01:30','04:35']) {
      now=Date.parse('2026-10-25T'+time+':00Z');
      await engine.tick();
    }
    assert.deepEqual(runs,['diary','dream-2026-10-25']);
    config.mode='custom-fixed';config.customTime='23:50';
    assert.equal(planner().due('00:30',now),true);
    assert.equal(planner().due('01:51',now),false);
  } finally {await engine.close();}
});
