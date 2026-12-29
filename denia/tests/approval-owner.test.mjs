import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {temporaryHome} from './fixture.mjs';
import {reviewClient} from './approval-fixture.mjs';

const home=temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const identity={provider:'fixture',self:'20002',owner:'10001',peers:['30003'],groups:['40004']};
function noSend() {assert.fail('Unexpected send');}

test('social policy, private diary, dream, memory, mood, reminders and alarm proposals execute in the correct scope',async t=>{
  const targets=['group:40004'];
  const plugins={
    'diary-dream':{enabled:true,manual:true},'wake-call':{enabled:true},'memory-book':{enabled:true},
    personality:{enabled:true},tasks:{enabled:true},affect:{enabled:true,reports:true,feedback:true},
    social:{enabled:true,targets},'room-outreach':{enabled:true,targets,delivery:true,automatic:true},
  };
  const app=await createDenia({pluginCommands:true,evolution:true,plugins},noSend,undefined,{identity,chat:async()=>'好'});
  const {approve,call,run,covered}=reviewClient(t,app);
  await approve('qq_mark_read',/已标为已读/);
  await approve('qq_set_wake_config',/已恢复活跃/);
  await approve('qq_close_conversation',/话题已结束/);
  await approve('qq_owner_set_group_speech_policy',/发言模式已设为 normal/);
  await approve('qq_owner_autonomous',/"paused":true/);
  const diary=await approve('write_diary',/日记已保存/);
  assert.match(JSON.stringify(await call('read_diary',{id:diary.split(' ').at(-1)})),/去观察星星/);
  await approve('dream_schedule_set',/已更新 22:50/);
  assert.equal((await call('dream_schedule_get')).customTime,'22:50');
  const cycleDate='2026-12-04';
  const candidates=[{id:'first',kind:'fact',summary:'主人喜欢周末去看星星',sourceDate:cycleDate,status:'pending',ownerExplicit:true}];
  const dir=path.join(home,'state/dream');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'candidates-'+cycleDate+'.json'),JSON.stringify({cycleDate,candidates}));
  assert.match(await call('dream_candidates_list'),/周末去看星星/);
  await approve('dream_review',/已确认/,{id:'first'});
  const draft=await approve('qzone_draft_create',/已保存本地草稿/);
  assert.match(await call('qzone_draft_preview',{id:draft.split(' ').at(-1)}),/去观察星星/);
  const pending=await approve('qq_memory_append',/待审核/);
  const id=pending.split(' ').at(-1);
  assert.match(await run('/book approve '+id),/已更新/);
  await approve('denia_memory_update',/已更新/,{id});
  assert.match(await call('qq_memory_query'),/你好呀/);
  await approve('qq_memory_remove',/已更新/,{id});
  assert.doesNotMatch(await call('qq_memory_query'),/你好呀/);
  const clear=await approve('qq_memory_clear',/\/book clear /);
  assert.match(await run('/book clear '+clear.split(' ').at(-1)),/已清除/);
  await approve('qq_slang_submit',/词条已更新/);
  assert.equal((await call('qq_slang_query'))[0].word,'测试');
  await approve('qq_report_emotion',/已处理/);
  await approve('qq_report_feedback',/待审核/);
  const task=await approve('denia_task_add',/已记录/);
  const reminder=await approve('denia_reminder',/已记录/);
  const reminderId=reminder.split(' ')[1];
  await approve('qq_owner_task_update',/待办/,{id:reminderId});
  await approve('qq_owner_task_cancel',/已取消/,{id:task.split(' ')[1]});
  const jobs=await call('qq_owner_task_status');
  assert.ok(jobs.find(j=>j.id===reminderId).due>Date.now()+840000);
  await approve('denia_wake_alarm',/已设好/);
  covered('owner');
});

test('mail proposals can draft and organize but cannot send, and both worker names need separate single-use consent',async t=>{
  const drafts=[],changes=[],jobs=[];
  const client={
    createDraft:async raw=>{drafts.push(raw);return {id:'mail1'};},
    modify:async(...args)=>changes.push(args),
    sendDraft:async()=>assert.fail('Unexpected mail delivery'),
  };
  const plugins={workspace:{enabled:true,create:true},worker:{enabled:true,hourlyLimit:10},
    gmail:{enabled:true,backgroundWatch:false,mailbox:{read:true,drafts:true,organize:true,recipients:['sample@example.org']}}};
  const app=await createDenia({plugins,pluginCommands:true},noSend,undefined,
    {identity,adapters:{gmail:{client}},chat:async messages=>{jobs.push(messages.at(-1).content);return '已完成。';}});
  const {run,call,approve,covered}=reviewClient(t,app);
  await approve('gmail_draft',/待确认草稿/);
  assert.equal(drafts.length,1);
  assert.match(Buffer.from(drafts[0],'base64url').toString(),/sample@example\.org/);
  await approve('gmail_mark',/已更新/);
  await approve('gmail_archive',/已更新/);
  assert.deepEqual(changes,[['a1',[],['UNREAD']],['a1',[],['INBOX']]]);
  for (const name of ['denia_worker','claude']) {
    const taskId='cmd-20261201-'+(jobs.length+1);
    const content='归纳测试记录 '+taskId;
    const {sha}=await app.owner.change('files',{action:'create',path:'outbox/'+taskId+'.md',content});
    const before=jobs.length;
    const request=await approve(name+'_request',/\/worker authorize /,{taskId,sha});
    assert.equal(jobs.length,before);
    assert.match(await run(request.split('\n').at(-1)),/授权一次/);
    assert.equal((await call(name+'_nudge',{taskId})).text,'已完成。');
    assert.equal(jobs.length,before+1);
    assert.equal(jobs.at(-1),content);
  }
  covered('jobs');
});
