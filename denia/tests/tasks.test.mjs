import test from 'node:test';
import assert from 'node:assert/strict';
import {taskClock} from '../src/addons/tasks/index.mjs';
import {temporaryHome} from './fixture.mjs';

test('daily reminder skips nonexistent local minutes and does not repeat in the autumn overlap',()=>{
  const {next}=taskClock('Europe/London');
  const utc=(from,hhmm,skip)=>new Date(next(Date.parse(from),hhmm,skip)).toISOString();
  assert.equal(utc('2026-03-29T00:01:00Z','01:30'),'2026-03-30T00:30:00.000Z');
  assert.equal(utc('2026-10-25T00:30:00Z','01:30','2026-10-25'),'2026-10-26T01:30:00.000Z');
  assert.equal(next(Date.now(),'25:10'),undefined);
});

test('reminder receipts, opt-in delivery, quiet hours, snooze, plugin restart, missing acknowledgement and erasure',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  let now=Date.parse('2026-12-20T22:59:00Z'),lost=true;
  t.mock.method(Date,'now',()=>now);
  const output=[],notifications=[];
  const open=background=>createDenia({background,pluginCommands:true,
    plugins:{tasks:{enabled:true,delivery:true,timeZone:'UTC',dailyLimit:2}}},
    (_,s)=>{
      if (s.startsWith('提醒 · ')) {
        notifications.push(s);
        if (lost) throw Error('uncertain');
      }
      output.push(s);
    });
  let app=await open(true);
  t.after(()=>app.close());
  const view=()=>app.owner.view('tasks'),tick=()=>app.host.tick('tasks');
  await app.receive('/task add 买一枝花','first');
  await app.receive('/task add 不能重复','first');
  const key=view()[0].id;
  assert.equal(view().length,1);
  assert.match((await app.owner.command('/task done '+key,{confirm:true})).reply,/已完成/);
  await app.receive('/remind 2m 消息一');
  now+=130000;
  assert.equal((await tick()).outcome,'quiet');
  now=Date.parse('2026-12-21T08:01:00Z');
  const results=await Promise.all([tick(),tick()]);
  assert.ok(results.some(x=>x.outcome==='unknown'));
  assert.equal(view().find(x=>x.title==='消息一').delivery,'unknown');
  await app.close();app=await open(true);
  await tick();
  assert.deepEqual(notifications,['提醒 · 消息一']);
  lost=false;
  const id=view().find(x=>x.title==='消息一').id;
  await app.receive('/task snooze '+id+' 1m');
  now+=61000;
  assert.equal((await tick()).outcome,'delivered');
  await app.receive('/remind daily 08:05 每天锻炼');
  now+=240000;
  assert.equal((await tick()).outcome,'local');
  assert.equal(notifications.length,2);
  await app.host.restart('tasks');
  now+=86400000;
  assert.equal((await tick()).outcome,'delivered');
  assert.equal(notifications.at(-1),'提醒 · 每天锻炼');
  await app.close();app=await open(false);
  await app.receive('/remind 1m 仅在本机');
  now+=61000;
  assert.equal((await tick()).outcome,'local');
  assert.equal(notifications.length,3);
  await app.receive('/forget');
  assert.deepEqual(view(),[]);
  await app.host.disable('tasks');
  assert.equal(app.host.getPluginStatus('tasks').timers,0);
});
