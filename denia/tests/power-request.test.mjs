import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {temporaryHome,localServer} from './fixture.mjs';
import {powerRequests} from '../src/addons/desktop/power.mjs';

test('a power request is opt-in, cannot share GUI privileges and is cancelled on task stop or restart',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const tokenEnv='DENIA_SERVICE_LOCAL_DESK';
  process.env[tokenEnv]=randomUUID();
  const {base,calls}=await localServer(t,()=>assert.fail('no invocation during countdown'));
  const desktop={enabled:true,features:['read'],gateway:{endpoint:base+'/action',tokenEnv}};
  const open=()=>createDenia({pluginCommands:true,plugins:{desktop}},()=>assert.fail('no automatic reply'));
  let app=await open();
  t.after(async()=>{await app.close();delete process.env[tokenEnv];});
  const run=async text=>(await app.owner.command('/pc '+text,{confirm:true})).reply;
  assert.match(await run('begin power 启动请求'),/未获授权/);
  await app.close();
  desktop.features.push('power');
  app=await open();
  assert.match(await run('begin power,read 混合申请'),/未获授权/);
  const task=()=>app.owner.view('desktop').task;
  const start=async()=>{
    await run('begin power 本机电源确认');
    await run('grant '+task().id);
    assert.match(await run('power invalid'),/未获授权/);
    assert.match(await run('power shutdown extra'),/未获授权/);
    const proposal=await run('power restart');
    const code=proposal.match(/confirm ([0-9a-f]{12})$/)[1];
    assert.equal(task().steps.length,0);
    assert.match(await run('confirm '+code),/60 秒倒计时/);
    assert.match(await run('confirm '+code),/未获授权/);
    assert.match(await run('power shutdown'),/未获授权/);
    assert.equal(task().steps[0].outcome,'countdown');
  };
  await start();
  await run('cancel');
  assert.equal(task().steps[0].outcome,'cancelled');
  await start();
  await app.close();
  app=await open();
  assert.equal(task().state,'paused');
  assert.equal(task().steps[0].outcome,'cancelled');
  assert.equal(calls.length,0);
});

test('only a live, approved power countdown can reach the paired terminal and late receipts never revive it',async()=>{
  let now=1000,callback,calls=0,saves=0,send;
  const controller=new AbortController();
  const ctx={signal:controller.signal,now:()=>now,setTimeout(fn,ms){
    assert.equal(ms,60000);callback=fn;return ()=>{};
  }};
  const requests=powerRequests(ctx,{send:async(op,args,opts)=>{
    assert.equal(op,'power');
    assert.deepEqual(args,['restart']);
    assert.equal(opts.task,'aa');
    calls++;
    return send(opts);
  }},()=>saves++);
  const task={id:'aa',state:'running',expiresAt:900000,features:['power']};
  const row={id:'bb'};
  const queue=()=>requests.arm(task,row,['restart']);
  queue();requests.revoke();
  now+=60000;await callback(ctx.signal);
  assert.equal(calls,0);
  queue();now+=95000;await callback(ctx.signal);
  assert.equal(row.outcome,'expired');
  assert.equal(calls,0);
  send=async()=>({approved:false});
  queue();now+=60000;await callback(ctx.signal);
  assert.equal(row.outcome,'declined');
  send=async opts=>{
    requests.revoke();
    assert(opts.signal.aborted);
    return {approved:true};
  };
  queue();now+=60000;await callback(ctx.signal);
  assert.equal(row.outcome,'cancelled');
  send=async()=>{throw Error('no response');};
  queue();now+=60000;await callback(ctx.signal);
  assert.equal(row.outcome,'unknown');
  await callback(ctx.signal);
  assert.equal(calls,3);
  send=async()=>({approved:true});
  queue();now+=60000;await callback(ctx.signal);
  assert.equal(row.outcome,'accepted');
  assert(saves>=6);
});
