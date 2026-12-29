import {test} from 'node:test';
import {randomUUID,randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {serve} from './service.mjs';

test('real isolated Chromium window, edit, click, snapshot, save and reopen through owner approvals',{timeout:90000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'denia-editor-'));
  const home=path.join(root,'private');
  const token=process.env.DENIA_SERVICE_DESKTOP=randomUUID();
  process.env.DENIA_HOME=path.join(root,'core');
  const {createDenia}=await import('../../src/core.mjs');
  let app,server;
  t.after(async()=>{
    await app?.close();await server?.close();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
    delete process.env.DENIA_SERVICE_DESKTOP;
  });
  const open=async()=>{
    server=await serve({home,token});
    const gateway={endpoint:'http://127.0.0.1:'+server.port+'/action',tokenEnv:'DENIA_SERVICE_DESKTOP',timeoutMs:30000};
    app=await createDenia({pluginCommands:true,plugins:{desktop:{enabled:true,features:['apps','gui'],applications:['editor'],gateway}}},
      ()=>assert.fail('unexpected send'));
  };
  const run=async text=>(await app.owner.command('/pc '+text,{confirm:true})).reply;
  const step=async text=>{
    const pending=await run(text);
    const match=pending.match(/\/pc confirm ([0-9a-f]{12})$/);
    assert.ok(match,'missing proposal: '+pending);
    const result=await run('confirm '+match[1]);
    assert.equal(app.owner.view('desktop').task.steps.at(-1).outcome,'ok','failed step: '+text+' '+result);
    return result;
  };
  const start=async()=>{
    await run('begin apps,gui 浏览器测试');
    const id=app.owner.view('desktop').task.id;
    assert.match(await run('grant '+id),/已授权/);
    assert.match(await step('open_app editor'),/已打开/);
    return id;
  };
  await open();
  await start();
  assert.match(await step('watch_app editor'),/观察中/);
  await step('ui_type editor title 五月的日记');
  await step('key editor Tab');
  await step('ui_type editor body 窗外的紫藤开了。');
  assert.match(await step('ui_snapshot editor'),/窗外的紫藤开了/);
  await step('mouse editor 150 60');
  const saved=await step('ui_click editor save');
  assert.match(saved,/已保存 [0-9a-f]{16}/);
  const doc=saved.split(' ').at(-1);
  await step('screenshot editor');
  const image=Buffer.from(app.owner.view('desktop-screen').bytes,'base64');
  assert.equal(image.readUInt32BE(16),1024);
  assert.equal(image.readUInt32BE(20),660);
  assert.ok(image.length>2000);
  await step('ui_click editor blank');
  assert.doesNotMatch(await step('ui_snapshot editor'),/紫藤/);
  await step('close_app editor');
  await run('finish');
  const request={id:randomBytes(6).toString('hex'),task:randomBytes(6).toString('hex'),
    type:'open_app',params:{app:'unknown'},expiresAt:Date.now()+58000};
  const post=async(body,secret=token)=>fetch('http://127.0.0.1:'+server.port+'/action',{method:'POST',
    headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(body)}).then(r=>r.status);
  assert.equal(await post(request,randomUUID()),403);
  assert.equal(await post({...request,expiresAt:Date.now()-1}),400);
  assert.equal(await post(request),409);
  await app.close();await server.close();
  await open();
  assert.equal(await post({...request,params:{app:'editor'}}),409);
  await start();
  await step('open_doc editor '+doc);
  assert.match(await step('ui_snapshot editor'),/窗外的紫藤开了/);
  assert.match(await step('watch_status editor'),/未启用观察/);
  await run('finish');
});

test('Windows requests cross the same authenticated channel and reserve the whole paired action once',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-native-')),token=randomUUID();
  const windows={arknights:{path:'C:\\Example\\Launcher.exe',sha256:'1'.repeat(64)},
    maa:{path:'C:\\Example\\MAA.exe',sha256:'2'.repeat(64)}};
  let launched=false;
  const calls=[];
  async function driver({app,action}) {
    calls.push(app+' '+action);
    if (action==='launch') return {ok:true,state:'running',handle:{pid:10,created:10}};
    if (action==='start') launched=true;
    return {ok:true,state:launched?'busy':'running',control:app==='maa'?'start':'play'};
  }
  const open=()=>serve({home,token,windows},{driver,wait:async()=>{}});
  let server=await open();
  t.after(async()=>{await server.close();fs.rmSync(home,{recursive:true,force:true});});
  const post=async()=>fetch('http://127.0.0.1:'+server.port+'/action',{method:'POST',
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({task:'abc123abc456',id:randomBytes(6).toString('hex'),type:'arknights_daily',
      params:{app:'arknights'},expiresAt:Date.now()+58000})});
  assert.equal((await (await post()).json()).state,'busy');
  assert.equal((await post()).status,409);
  await server.close();
  server=await open();
  assert.equal((await post()).status,409);
  assert.equal(calls.filter(row=>row==='maa start').length,1);
  assert.equal(calls.filter(row=>row==='arknights play').length,1);
});

test('paired terminal requires a fresh local decision after the full Denia countdown, with no real device', {timeout:110000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'denia-consent-'));
  const token=process.env.DENIA_SERVICE_DESKTOP=randomUUID();
  const lastHome=process.env.DENIA_HOME;
  process.env.DENIA_HOME=path.join(root,'core');
  const {powerRequests}=await import('../../src/addons/desktop/power.mjs');
  const {guiPort}=await import('../../src/addons/desktop/gateway.mjs');
  const pending=Promise.withResolvers();
  let prompts=0,operations=0,done;
  const terminal={
    authorize:async({challenge,label})=>{
      assert.match(challenge,/^RESTART [a-f0-9]{8}$/);
      assert.equal(label,'重启');
      prompts++;
      return false;
    },
    operate:async()=>{operations++;},
  };
  const server=await serve({home:path.join(root,'private'),token,allowLocalPower:true},{terminal});
  const signal=new AbortController().signal;
  const gateway={endpoint:'http://127.0.0.1:'+server.port+'/action',tokenEnv:'DENIA_SERVICE_DESKTOP',timeoutMs:30000};
  const ctx={now:Date.now,signal,config:{features:['power'],gateway,applications:[]},
    setTimeout(fn,ms) {
      const id=setTimeout(()=>fn(signal).catch(pending.reject),ms);
      return ()=>clearTimeout(id);
    }};
  const client=guiPort(ctx);
  const row={id:randomBytes(6).toString('hex')};
  const task={id:randomBytes(6).toString('hex'),state:'running',expiresAt:Date.now()+150000,features:['power']};
  const power=powerRequests(ctx,client,()=>{
    if (row.outcome!=='waiting-local') {done=Date.now();pending.resolve();}
  });
  t.after(async()=>{
    power.revoke();await server.close();fs.rmSync(root,{recursive:true,force:true});
    delete process.env.DENIA_SERVICE_DESKTOP;
    if (lastHome===undefined) delete process.env.DENIA_HOME;
    else process.env.DENIA_HOME=lastHome;
  });
  const began=Date.now();
  power.arm(task,row,['restart']);
  assert.equal(prompts,0);
  await pending.promise;
  assert(done-began>=60000);
  assert.equal(row.outcome,'declined');
  assert.equal(prompts,1);
  assert.equal(operations,0);
  for (const id of [row.id,randomBytes(6).toString('hex')]) {
    await assert.rejects(client.send('power',['restart'],{task:task.id,id,signal,expiresAt:Date.now()+30000}));
  }
  assert.equal(prompts,1);
  console.log('Paired consent after',done-began,'ms, declined, no device action');
});

test('local terminal driver refuses cancelled, invalid, disabled and stale power requests, allows an explicit fixture decision',async()=>{
  const {localPower}=await import('./power.mjs');
  let calls=0,granted=false;
  const operations=[];
  const terminal={authorize:async()=>{calls++;return granted;},operate:async action=>operations.push(action)};
  assert.equal(localPower(undefined,terminal),undefined);
  assert.equal(localPower(false,terminal),undefined);
  assert.throws(()=>localPower('yes',terminal),/POWER_CONFIG/);
  const run=localPower(true,terminal),signal=new AbortController().signal;
  const req={params:{action:'shutdown'},expiresAt:Date.now()+30000};
  await assert.rejects(run({...req,params:{action:'invalid'}},signal));
  await assert.rejects(run({...req,params:{action:'shutdown',extra:1}},signal));
  await assert.rejects(run({...req,expiresAt:Date.now()},signal));
  await assert.rejects(run(req,AbortSignal.abort()));
  assert.equal(calls,0);
  assert.deepEqual(await run(req,signal),{approved:false});
  assert.deepEqual(operations,[]);
  granted=true;
  assert.deepEqual(await run(req,signal),{approved:true});
  assert.deepEqual(operations,['shutdown']);
  const controller=new AbortController();
  terminal.authorize=async()=>{controller.abort();return true;};
  assert.deepEqual(await run(req,controller.signal),{approved:false});
  assert.deepEqual(operations,['shutdown']);
});

test('a pinned pet can be used independently and cannot invoke game-specific controls',async()=>{
  const {windowsSession}=await import('./windows.mjs');
  const pet={path:'C:\\Example\\Pet.exe',sha256:'3'.repeat(64)};
  const actions=[];
  const instance=windowsSession({pet},{driver:async({action})=>{
    actions.push(action);
    return {ok:true,state:action==='close'?'closed':'running',handle:{pid:101,created:1}};
  }});
  const call=(type,task='fixture')=>instance.run({type,params:{app:'pet'},task,expiresAt:Date.now()+5000},new AbortController().signal);
  assert(instance.handles('pet'));
  assert(!instance.handles('maa'));
  await call('open_app');
  await assert.rejects(call('arknights_daily'));
  await assert.rejects(call('close_app','other'));
  await call('watch_status');
  await call('close_app');
  assert.deepEqual(actions,['launch','inspect','close']);
  instance.close();
});
