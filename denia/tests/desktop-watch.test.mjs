import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {temporaryHome,localServer} from './fixture.mjs';
import {windowsSession} from '../companions/desktop/windows.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const spec={arknights:{path:'C:\\Example\\Launcher.exe',sha256:'1'.repeat(64)},
  maa:{path:'C:\\Example\\MAA.exe',sha256:'2'.repeat(64)}};
const action=(task='a',type='arknights_daily',app='arknights')=>({task,type,params:{app},expiresAt:Date.now()+10000});
function fake(button='dismiss',allowUpdates=false) {
  const calls=[];
  let state='running',control=button;
  const driver=async({app,action,handle})=>{
    calls.push([app,action]);
    const pid=app==='maa'?81:42;
    if (action==='launch') return {ok:true,state:'running',handle:{pid,created:100}};
    assert.deepEqual(handle,{pid,created:100});
    if (app==='arknights') return {ok:true,state:'running',control:'play'};
    if (action==='dismiss'||action==='update') {control='start';state='idle';}
    if (action==='start') {control='busy';state='busy';}
    return {ok:true,state,control};
  };
  const win=windowsSession({...spec,allowUpdates},{driver,wait:async s=>s.throwIfAborted()});
  return {calls,win};
}

test('paired local workflow issues a single approved start and cannot claim other tasks or updates without consent',async()=>{
  const {calls,win}=fake();
  const signal=new AbortController().signal;
  assert.equal((await win.run(action(),signal)).state,'busy');
  assert.deepEqual(calls.map(r=>r.join(' ')),[
    'arknights launch','arknights inspect','arknights play','maa launch','maa inspect',
    'maa dismiss','maa inspect','maa start','maa inspect']);
  await assert.rejects(win.run(action('other','close_app','maa'),signal));
  await assert.rejects(win.run(action('a','ui_click','maa'),signal));
  await assert.rejects(win.run({...action(),params:{app:'arknights',text:'shell'}},signal));
  await assert.rejects(win.run({...action(),expiresAt:1},signal));
  await assert.rejects(win.run(action(),signal));
  assert.equal(calls.filter(([,k])=>k==='start').length,1);
  assert.equal(calls.filter(([,k])=>k==='play').length,1);
  const blocked=fake('update');
  await assert.rejects(blocked.win.run(action(),signal));
  assert.ok(!blocked.calls.some(([,k])=>k==='update'));
  const approved=fake('update',true);
  assert.equal((await approved.win.run(action(),signal)).state,'busy');
  assert.equal(approved.calls.filter(([,k])=>k==='update').length,1);
  const missing=fake('waiting');
  await assert.rejects(missing.win.run(action(),signal));
  assert.ok(!missing.calls.some(([,k])=>k==='start'));
  const cancelled=fake();
  await assert.rejects(cancelled.win.run(action(),AbortSignal.abort()));
  assert.equal(cancelled.calls.length,0);
  assert.throws(()=>windowsSession({...spec,maa:{...spec.maa,path:'../MAA.exe'}}));
});

test('paired applications require both grants, one confirmed action, a revocable heartbeat and a local idle notice',async t=>{
  let now=Date.now(),state='busy';
  t.mock.method(Date,'now',()=>now);
  const server=await localServer(t,({data})=>({ok:true,task:data.task,id:data.id,message:'确认执行',state}));
  const config={enabled:true,daily:true,watch:true,features:['apps'],applications:['arknights','maa'],
    gateway:{endpoint:server.base+'/action',tokenEnv:'DENIA_SERVICE_DESKTOP'}};
  process.env.DENIA_SERVICE_DESKTOP=randomUUID();
  t.after(()=>delete process.env.DENIA_SERVICE_DESKTOP);
  const app=await createDenia({pluginCommands:true,background:true,plugins:{desktop:config}},()=>assert.fail());
  t.after(()=>app.close());
  const run=async text=>(await app.owner.command('/pc '+text,{confirm:true})).reply;
  const status=()=>app.owner.view('desktop').task;
  const tick=async()=> (await app.host.tick('desktop')).outcome;
  const approve=async text=>run('confirm '+(await run(text)).split(' ').at(-1));
  await run('begin apps 日常任务');
  const id=status().id;
  assert.match(await run('arknights_daily arknights'),/未获/);
  await run('grant '+id);
  assert.match(await run('arknights_daily maa'),/未获/);
  const preview=await run('arknights_daily arknights');
  assert.match(preview,/MAA/);
  assert.equal(server.calls.length,0);
  const confirm='confirm '+preview.split(' ').at(-1);
  assert.match(await run(confirm),/确认执行/);
  assert.match(await run(confirm),/未获/);
  assert.match(await run('arknights_daily arknights'),/未获/);
  assert.equal(server.calls.length,1);
  assert.equal(status().observations[0].app,'maa');
  assert.equal(await tick(),'idle');
  await run('pause');
  now+=61000;
  await tick();
  assert.equal(server.calls.length,1);
  await run('resume '+id);
  state='idle';
  await tick();
  assert.deepEqual(server.calls.map(c=>c.data.type),['arknights_daily','watch_status']);
  assert.equal(status().observations[0].monitored,false);
  assert.equal(app.owner.view('notices')[0].code,'DESKTOP_WINDOW_IDLE');
  now+=61000;await tick();
  assert.equal(server.calls.length,2);
  state='running';
  await approve('watch_app maa');
  await run('finish');
  now+=61000;await tick();
  assert.equal(server.calls.length,3);
  await app.host.restart('desktop',{applications:['arknights']});
  await run('begin apps 只启动');
  await run('grant '+status().id);
  assert.match(await run('arknights_daily arknights'),/未获/);
  assert.equal(server.calls.length,3);
});
