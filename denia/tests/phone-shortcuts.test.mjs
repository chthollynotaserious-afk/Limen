import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {temporaryHome,silentWav} from './fixture.mjs';

async function phone(t,core) {
  const {listenApp}=await import('../src/channels/phone.mjs');
  const token=process.env.DENIA_APP_TOKEN=randomUUID();
  const app=await listenApp(core,{appPort:0});
  t.after(async()=>{await app.close();delete process.env.DENIA_APP_TOKEN;});
  return async(route,body)=>{
    const r=await fetch('http://127.0.0.1:'+app.port+'/v1/app/'+route,{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
    const data=await r.json();
    assert(!JSON.stringify(data).includes(token));
    return {status:r.status,...data};
  };
}

test('mobile shortcuts preserve local-only reports, enabled plugins, owner approvals and replay checks',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const emitted=[];
  const app=await createDenia({pluginCommands:true,life:true,evolution:true,plugins:{
    desktop:{enabled:true,features:['read'],applications:['editor']},world:{enabled:true,allowChanges:true},
    'wake-call':{enabled:true},voice:{enabled:true},'train-pipeline':{enabled:true},
  }},(_,value)=>emitted.push(value));
  t.after(()=>app.close());
  const request=await phone(t,app);
  const run=(text,confirm=false,requestId=randomUUID())=>request('command',{text,confirm,requestId});
  const catalog=(await request('commands')).groups.flatMap(g=>g.items);
  assert.equal(catalog.find(e=>e.cmd==='/activity pause').tier,'confirm');
  assert.equal(catalog.find(e=>e.cmd==='/pc applications').tier,'direct');
  assert(!catalog.some(e=>e.cmd.startsWith('/qq')||e.cmd.startsWith('/mail')));
  for(const {cmd,tier} of catalog) if(tier==='confirm') assert.equal((await run(cmd)).status,428,cmd);
  for (const s of ['/help','/菜单','/指令','/health','/cost','/warnings','/version','/房间','/家 钱包','/叫醒 状态',
    '/闹钟','/模型 状态','/gsv 状态','/训练 状态','/电脑 任务 状态']) {
    const result=await run(s);
    assert(result.reply && result.status===200 && result.tier==='direct',s+' '+result.code);
  }
  assert.match((await run('/version')).reply,/1\.0\.0/);
  assert.equal((await run('/电脑 应用')).reply,'editor');
  assert.equal((await run('/暂停')).status,404);
  for (const name of ['/pending','/friends','/groups','/gmail 状态','/邮件 发送 42','/充值 10','/gift 0','/赠送 2001','/家\n钱包'])
    assert.equal((await run(name,true)).status,404,name);
  assert.equal((await run('/pause')).status,428);
  assert.equal(app.owner.view('activity').paused,false);
  assert.match((await run('/pause',true)).reply,/已暂停/);
  assert.equal(app.owner.view('activity').paused,true);
  assert.match((await run('/resume',true)).reply,/已恢复/);
  assert.equal((await run('/赠送 12')).status,428);
  const gift=await run('/赠送 12',true,'gift-12');
  assert.match(gift.reply,/生活模拟/);
  assert.equal((await run('/gift 12',true,'gift-12')).status,409);
  assert.equal((await run('/电脑 遥控 读')).status,428);
  const id=(await run('/电脑 遥控 读',true)).reply.split(' ').at(-1);
  assert.match(id,/^[a-f0-9]{12}$/);
  assert.equal((await run('/电脑 任务 授权 '+id)).status,428);
  assert.match((await run('/电脑 任务 授权 '+id,true)).reply,/已授权/);
  assert.match((await run('/电脑 任务 暂停',true)).reply,/paused/);
  assert.match((await run('/电脑 任务 继续 '+id,true)).reply,/已授权/);
  assert.match((await run('/电脑 任务 终止',true)).reply,/cancelled/);
  const log=(await run('/logs')).reply;
  assert.match(log,/command:pc/);
  assert(!log.includes(id));
  assert.deepEqual(emitted,[]);
});

test('mobile transcription reports measured times, prevents concurrent use, clears the input and caps bursts',async t=>{
  temporaryHome(t);
  const started=Promise.withResolvers(),resume=Promise.withResolvers();
  let calls=0,last;
  const core={host:{getStatusHook:()=>({speech:true})},owner:{perceive:async([clip])=>{
    last=clip.buffer;
    calls++;
    if(calls===1){started.resolve();await resume.promise;}
    return {items:[{text:'[语气 平静] 早上好'}]};
  }}};
  const request=await phone(t,core);
  const data={audio:{data:silentWav().toString('base64'),mediaType:'audio/wav'}};
  const next=()=>request('transcribe',data);
  const first=next();
  await started.promise;
  try {assert.equal((await next()).code,'BUSY');}
  finally {resume.resolve();}
  const res=await first;
  assert.equal(res.durationMs,10);
  assert(Number.isSafeInteger(res.ms)&&res.ms>=0);
  assert.equal(res.text,'早上好');
  assert(last.every(b=>b===0));
  for (let k=0;k<5;k++) assert.equal((await next()).status,200);
  const excess=await next();
  assert.equal(excess.status,429);
  assert.equal(excess.code,'RATE_LIMIT');
  assert.equal(calls,6);
});
