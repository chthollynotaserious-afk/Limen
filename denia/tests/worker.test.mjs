import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {temporaryHome,localServer} from './fixture.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const config={pluginCommands:true,plugins:{
  workspace:{enabled:true,create:true},worker:{enabled:true,hourlyLimit:10,timeoutMs:1000},
}};
const identity={provider:'job',owner:'owner',self:'assistant',peers:['other']};
function client(app) {
  const cfg={ownerData:true,scopes:['worker','workspace'],proposals:true};
  const rpc=mcpServer(app,cfg);
  let serial=0;
  const call=async(name,args,signal)=>{
    const value=await rpc.handle({jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args},id:++serial},signal);
    const text=value?.result?.content[0].text;
    return text?.startsWith('{')?JSON.parse(text):null;
  };
  const cmd=async text=>(await app.owner.command(text,{confirm:true})).reply;
  const file=async(i,body='汇总这份报告的要点')=>{
    const taskId='cmd-20261225-'+i,path='outbox/'+taskId+'.md';
    const {sha}=await app.owner.change('files',{action:'create',path,content:body});
    return {taskId,sha,executor:'model'};
  };
  const prepare=async req=>{
    const proposal=await call('claude_request',req);
    assert.equal(proposal.executed,false);
    const reply=await cmd('/review approve '+proposal.id);
    const approval=reply.split('\n').at(-1);
    assert.match(approval,/^\/worker authorize cmd-\d+-\d+ [0-9a-f]{24}$/);
    assert.doesNotMatch(JSON.stringify(await call('claude_status',{})),new RegExp(approval.split(' ').at(-1)));
    return approval;
  };
  const run=(req,s)=>call('claude_nudge',{taskId:req.taskId},s);
  return {file,cmd,prepare,call,run};
}

test('worker claims are scoped, revision pinned, single-use and cancelled across forgetting or restarts',async t=>{
  const runs=[];
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const start=()=>createDenia(config,()=>{},()=>{},{identity,chat:async(messages,opts)=>{
    runs.push({messages,purpose:opts.purpose});
    if (messages.at(-1).content==='慢') await delay(4000,undefined,{signal:opts.signal});
    return '独立执行结果。';
  }});
  let app=await start();t.after(()=>app.close());
  let {file,cmd,prepare,call,run}=client(app);
  const req=await file(1);
  const approval=await prepare(req);
  assert.equal(await run(req),null);
  await app.receive(approval,'unauthorized','private:other');
  assert.equal(await run(req),null);
  assert.match(await cmd(approval),/授权一次/);
  const [one,two]=await Promise.all([run(req),run(req)]);
  assert.equal(one.text,'独立执行结果。');
  assert.equal(two,null);
  assert.equal(runs.length,1);
  assert.equal(runs[0].purpose,'worker');
  assert.equal(runs[0].messages[1].content,'汇总这份报告的要点');
  assert.equal(runs[0].messages.length,2);
  const stale=await file(2);
  await cmd(await prepare(stale));
  await app.owner.change('files',{action:'replace',path:'outbox/'+stale.taskId+'.md',sha:stale.sha,content:'新指令'});
  assert.equal(await run(stale),null);
  const wrong=await file(3),pin=await prepare(wrong);
  for (let j=0;j<3;j++) await cmd('/worker authorize '+wrong.taskId+' 0');
  assert.doesNotMatch(await cmd(pin),/授权一次/);
  assert.equal(await run(wrong),null);
  const expired=await file(4),short=await prepare(expired);
  now+=300001;
  assert.doesNotMatch(await cmd(short),/授权一次/);
  const reset=await file(5);
  await cmd(await prepare(reset));
  await app.close();app=await start();
  ({file,cmd,prepare,call,run}=client(app));
  assert.equal(await run(reset),null);
  assert.equal(await run(req),null);
  assert.equal((await call('claude_status',{})).jobs.find(j=>j.taskId===req.taskId).state,'completed');
  assert.equal(runs.length,1);
  const slow=await file(6,'慢');
  await cmd(await prepare(slow));
  const pending=run(slow);
  await delay(20);
  await cmd('/worker stop '+slow.taskId);
  assert.equal((await pending).state,'cancelled');
  assert.equal(await run(slow),null);
  const direct=await file(7);
  await cmd(await prepare(direct));
  assert.match(await cmd('/worker run '+direct.taskId),/已领取/);
  for (let i=0;i<50&&!/执行结果/.test(await cmd('/worker result '+direct.taskId));i++) await delay(15);
  assert.match(await cmd('/worker result '+direct.taskId),/执行结果/);
  await app.receive('/forget');
  assert.equal((await call('claude_status',{})).jobs.length,0);
  assert.equal(await run(direct),null);
});

test('explicit worker gateway uses only the configured executor, verifies receipts and does not retry unknown results',async t=>{
  process.env.DENIA_SERVICE_WORKER_TEST='isolated-test-credential';
  t.after(()=>{delete process.env.DENIA_SERVICE_WORKER_TEST;});
  const {base,calls}=await localServer(t,({data})=>({ok:true,taskId:data.taskId,sha:'incorrect',text:'伪造结果'}));
  const gateway={executor:'codex',endpoint:base+'/work',tokenEnv:'DENIA_SERVICE_WORKER_TEST'};
  const app=await createDenia({...config,plugins:{...config.plugins,worker:{enabled:true,gateway}}},()=>{},()=>{},
    {identity:{...identity,self:'gateway'}});
  t.after(()=>app.close());
  const {file,cmd,prepare,call,run}=client(app);
  const req={...await file(8),executor:'codex'};
  await cmd(await prepare(req));
  assert.equal(await call('claude_nudge',{taskId:req.taskId,executor:'claude'}),null);
  assert.equal((await run(req)).state,'unknown');
  assert.equal(await run(req),null);
  assert.equal(calls.length,1);
  assert.equal(calls[0].data.executor,'codex');
  assert.equal(calls[0].headers['idempotency-key'],req.taskId+'-'+req.sha);
  assert.doesNotMatch(JSON.stringify(await call('claude_status',{})),/伪造结果|credential/);
});

test('global worker control interrupts running calls, expires unused approvals and stays latched across a restart and forgetting',
  {timeout:15000},async t=>{
  const {openEndpoints}=await import('../src/channels/endpoints.mjs');
  const {randomUUID}=await import('node:crypto');
  const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  t.after(()=>delete process.env.DENIA_ADMIN_TOKEN);
  const start=Promise.withResolvers(),late=Promise.withResolvers(),obs=[];
  const open=(self='pause')=>createDenia(config,()=>{},undefined,{identity:{...identity,self},chat:async(m,{signal})=>{
    obs.push(m.at(-1).content);
    start.resolve(signal);
    return late.promise;
  }});
  let app=await open();
  const api=await openEndpoints(app,{...config,adminPort:0});
  let closed=false;
  t.after(async()=>{if (!closed) await api.close();await app.close();});
  const call=(kind,body)=>fetch('http://127.0.0.1:'+api.ports.admin+'/api/socialV2/claude-wake/'+kind,{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify(body)});
  const {cmd,file,prepare,run}=client(app);
  const active=await file(101,'运行中的任务'),unused=await file(102),pending=await file(103);
  await cmd(await prepare(active));
  await cmd(await prepare(unused));
  const pendingApproval=await prepare(pending);
  const job=run(active);
  const current=await start.promise;
  assert.equal((await call('stop',{})).status,428);
  assert.equal((await call('stop',{confirm:true,taskId:'wrong'})).status,400);
  assert.equal(current.aborted,false);
  assert.equal((await (await call('stop',{confirm:true})).json()).paused,true);
  assert.equal(current.aborted,true);
  assert.equal((await job).state,'cancelled');
  late.resolve('迟到的执行结果');
  assert.equal((await (await call('status')).json()).data.paused,true);
  assert.equal(await run(unused),null);
  assert.match(await cmd(pendingApproval),/未获授权/);
  assert.equal((await (await call('resume',{confirm:true})).json()).paused,false);
  assert.equal(await run(unused),null);
  assert.match(await cmd(pendingApproval),/未获授权/);
  assert.deepEqual(obs,['运行中的任务']);
  await cmd('/worker stop');
  await app.receive('/forget');
  assert.equal(app.owner.view('worker').paused,true);
  await api.close();closed=true;
  await app.close();app=await open('different');
  assert.equal(app.owner.view('worker').paused,false);
  await app.close();app=await open();
  const now=client(app);
  assert.equal(app.owner.view('worker').paused,true);
  const fresh=await now.file(104,'恢复后才执行');
  assert.match(await now.cmd('/worker request '+fresh.taskId+' '+fresh.sha),/未获授权/);
  assert.match(await now.cmd('/worker resume'),/重新申请/);
  await now.cmd(await now.prepare(fresh));
  assert.equal((await now.run(fresh)).state,'completed');
  assert.deepEqual(obs,['运行中的任务','恢复后才执行']);
});
