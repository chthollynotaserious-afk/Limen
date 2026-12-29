import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {temporaryHome} from './fixture.mjs';

test('owner pause interrupts guest inference, ends pending batches silently and survives restart without plugin support',
  {timeout:18000},async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {openEndpoints}=await import('../src/channels/endpoints.mjs');
  const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  t.after(()=>delete process.env.DENIA_ADMIN_TOKEN);
  const sent=[],requests=[];
  const identity={provider:'fixture',owner:'user',self:'bot',groups:['club'],peers:['pal','other']};
  const group='group:club',peer='private:pal',other='private:other';
  const config={adminPort:0,pluginCommands:true,background:true,plugins:{
    social:{enabled:true,targets:[peer,group],mode:'normal'},
    'room-outreach':{enabled:true,targets:[peer,group],delivery:true,automatic:true},
  }};
  const began=Promise.withResolvers(),late=Promise.withResolvers();
  const start=(cfg=config)=>createDenia(cfg,(key,text)=>sent.push([key,text]),undefined,{identity,chat:async(m,{signal})=>{
    const text=m.at(-1).content;
    requests.push({text,signal});
    if (requests.length===1&&text.includes('慢消息')) {began.resolve(signal);return late.promise;}
    return '收到';
  }});
  let app=await start();
  const api=await openEndpoints(app,config);
  t.after(async()=>{await api.close();await app.close();});
  const url='http://127.0.0.1:'+api.ports.admin+'/api/socialV2/activity';
  const call=(params,auth=token)=>fetch(url,{method:params?'POST':'GET',headers:{authorization:'Bearer '+auth,
    'content-type':'application/json'},body:JSON.stringify(params)});
  const change=async paused=>{
    const result=await call({params:{paused},confirm:true});
    assert.equal(result.status,200);
    assert.equal((await result.json()).paused,paused);
  };
  assert.equal((await call({paused:true})).status,428);
  assert.equal((await call({paused:'false',confirm:true})).status,400);
  assert.equal((await call({confirm:true,params:{paused:true},paused:false})).status,400);
  assert.equal((await call({paused:true,confirm:true},randomUUID())).status,403);
  assert.equal((await (await call()).json()).paused,false);
  const cmd=async text=>(await app.owner.command(text,{confirm:true})).reply;
  assert.match(await cmd('/social wake '+group+' {"mode":"active","batchWindowMs":30000}'),/活跃/);
  const first=app.receive('慢消息','a',peer);
  const active=await began.promise;
  const queued=app.receive('等一下','b',other);
  const batch=app.receive('群组消息','c',group,[],{userId:'one'});
  await change(true);
  assert.equal(active.aborted,true);
  await change(false);
  late.resolve('迟到的答复');
  await Promise.all([first,queued,batch]);
  assert.deepEqual(sent,[]);
  assert.equal(requests.length,1);
  assert.equal(app.owner.view('rooms').find(r=>r.key===group).unread,1);
  const flush=body=>fetch(url.replace('/socialV2/activity','/social/flush'),{method:'POST',headers:{authorization:'Bearer '+token,
    'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await flush({key:group})).status,428);
  assert.equal((await flush({key:'group:missing',confirm:true})).status,400);
  const result=await (await flush({key:group,confirm:true})).json();
  assert.match(result.data.reply,/1 个会话、1 条/);
  assert.equal(app.owner.view('room-summary',{key:group}).pending,0);
  assert.deepEqual(sent,[]);
  await app.receive('等一下','b',other);
  await app.receive('慢消息','a',peer);
  assert.equal(requests.length,1);
  await app.receive('恢复后的消息','d',peer);
  assert.deepEqual(sent,[[peer,'收到']]);
  await change(true);
  await app.receive('又一条消息','e',peer);
  assert.equal(requests.length,2);
  assert.equal(await app.respond('主人可以继续吗'),'收到');
  assert.equal(requests.length,3);
  assert.match(await cmd('/room draft '+peer),/暂无|过去|无法|近期|互动/);
  await api.close();
  await app.close();
  app=await start({pluginCommands:true});
  assert.equal(JSON.parse(await cmd('/activity')).paused,true);
  await app.receive('保持暂停','f',other);
  assert.equal(requests.length,3);
  await assert.rejects(app.owner.command('/activity resume'),/CONFIRM_REQUIRED/);
  assert.match(await cmd('/activity resume'),/已恢复/);
  await app.receive('新消息','g',other);
  assert.deepEqual(sent.at(-1),[other,'收到']);
  await app.close();app=await start();
  assert.equal(app.owner.view('activity').paused,false);
});
