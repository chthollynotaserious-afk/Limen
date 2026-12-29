import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');

test('approved feedback and private purpose previews honor quiet requests, mood veto, erasure and delivery',async t=>{
  const messages=[],sends=[];
  const app=await createDenia({evolution:true,life:false,pluginCommands:true,plugins:{
    purpose:{enabled:true,guide:true},affect:{enabled:true,reports:true,feedback:true},
  }},(_,text)=>{sends.push(text);},()=>{},{chat:async (input,opts)=>{
    messages.push({input,opts});
    return opts.purpose==='background'?'天气暖和了，今天想散步吗？':'在听呢。';
  }});
  t.after(()=>app.close());
  const cmd=async s=>(await app.owner.command('/'+s,{confirm:true})).reply;
  assert.match(await cmd('purpose preview'),/不足/);
  const row=await cmd('feedback improve 少用感叹句');
  await app.receive('最近很想一起学点天文知识，蓝色星盘还在。');
  assert.doesNotMatch(JSON.stringify(messages.at(-1)),/少用感叹句/);
  await cmd('feedback approve '+row.split(' ').at(-1));
  await app.receive('有时间再看星空。');
  assert.match(JSON.stringify(messages.at(-1)),/少用感叹句/);
  assert.match(await cmd('purpose preview'),/drives/);
  assert.match(await cmd('purpose run'),/仅预览/);
  assert.equal(sends.length,2);
  assert.doesNotMatch(JSON.stringify(messages.at(-1)),/蓝色星盘|感叹句/);
  assert.equal(app.owner.view('purpose').drafts.length,1);
  assert.match(await cmd('mood report 好奇 看到了一个新的星座'),/已处理/);
  assert.match(await cmd('mood events'),/新的星座/);
  await app.receive('不要打扰我');
  assert.match(await cmd('purpose run'),/不适合/);
  await cmd('purpose clear');
  await app.receive('一起学天文知识吧。');
  assert.equal(app.owner.view('purpose').plan.held,false);
  assert.match(await cmd('mood veto'),/已处理/);
  assert.match(await cmd('mood report 好奇 这句不应出现'),/未更新/);
  assert.match(await cmd('purpose run'),/不适合/);
  assert.ok(app.owner.view('affect').status.vetoUntil);
  await app.receive('/forget');
  assert.deepEqual(app.owner.view('affect').feedback,[]);
  assert.deepEqual(app.owner.view('purpose').drafts,[]);
});

test('scheduler rechecks live planner and quiet policy after inference before dispatch',async()=>{
  const {openRoutines}=await import('../src/routines.mjs');
  let at=Date.parse('2027-02-03T15:00Z'),held=true;
  const guide=()=>({held,category:{action:'分享'}});
  let active={guidance:guide},calls=0,sends=0;
  const jobs=openRoutines({owner:'local',now:()=>at,getPurpose:()=>active,
    flags:{social:true,ownerDelivery:true},snapshot:()=>({activity:'rest'}),blocked:()=>false,vetoed:()=>false,
    deliver:()=>sends++,generate:async messages=>{
      assert.match(messages.at(-1).content,/分享/);
      calls++;
      if (calls===1) active=null;
      if (calls===2) held=true;
      return '问候。';
    },
    history:()=>[{conversationKey:'private:local',ts:at-4000000,isOwner:true,isSelf:false,text:'最近在画画。'}]});
  try {
    assert.ok(jobs.enable(true));
    await jobs.tick();
    assert.equal(calls,0);
    for (let i=0;i<3;i++) {
      held=false;active={guidance:guide};
      at+=86400000;
      await jobs.tick();
    }
    assert.equal(calls,3);
    assert.equal(sends,1);
  } finally {await jobs.close();}
});
