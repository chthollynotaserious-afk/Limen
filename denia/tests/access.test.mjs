import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {temporaryHome} from './fixture.mjs';
import {createQQPolicy} from '../src/channels/qq-events.mjs';
const home=temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const {openEndpoints}=await import('../src/channels/endpoints.mjs');
const {inspectPermissions}=await import('../src/runtime/access.mjs');
const {settingsStore}=await import('../src/runtime/settings.mjs');
const onebot={self:'11111',owner:'22222',peers:['33333'],groups:['44444'],friendRequests:true,
  endpoint:'ws://127.0.0.1:1/never-connected',groupPolicy:{44444:{mode:'all'}}};
const file=path.join(home,'config.json');
test('admin access editing narrows a live channel, queued delivery and new friend requests without ever widening live permissions',async t=>{
  const cfg={adminPort:0,adminSettings:true,adminAccess:true,onebot,pluginCommands:true,
    plugins:{social:{enabled:true,targets:['group:44444','private:33333'],mode:'normal'}}};
  const initial=JSON.stringify(cfg);
  fs.writeFileSync(file,initial,{mode:0o600});
  const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  t.after(()=>delete process.env.DENIA_ADMIN_TOKEN);
  const policy=createQQPolicy(onebot);
  const pending={post_type:'request',request_type:'friend',user_id:99999,self_id:11111,flag:'not-disclosed'};
  policy.collect(pending);
  const [{code}]=policy.requests();
  const started=Promise.withResolvers(),waiting=Promise.withResolvers();
  const sent=[];
  const core=await createDenia(cfg,(k,v)=>sent.push([k,v]),()=>{},{channel:()=>policy,chat:async()=>{
    started.resolve();await waiting.promise;return '消息';
  }});
  t.after(()=>core.close());
  const api=await openEndpoints(core,cfg);
  t.after(()=>api.close());
  const origin='http://127.0.0.1:'+api.ports.admin;
  const call=async(action,body)=>{
    const res=await fetch(origin+'/manage/'+action,{method:body?'POST':'GET',headers:{
      origin,authorization:'Bearer '+token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    const json=await res.json();
    assert.doesNotMatch(JSON.stringify(json),/not-disclosed|never-connected/);
    return {...json,status:res.status};
  };
  const settings=(await call('settings')).data,revision=settings.revision;
  assert.equal(settings.access.owner,'22222');
  const write=(access,confirm=true)=>call('configure',{access,confirm,revision});
  for (const edit of [{owner:'55555'},{self:'44444'},{peers:['22222']},{groups:[]},{peers:[]},{ignore:['22222']},
    {denyPeers:['22222']},{groups:['44444','44444']},{groups:['not-number']},{token:'x'}]) {
    assert.equal((await write(edit)).status,403,JSON.stringify(edit));
  }
  assert.equal((await write({denyGroups:['44444']},false)).status,428);
  assert.equal(fs.readFileSync(file,'utf8'),initial);
  const receiving=core.receive('在吗','a','group:44444',[],{userId:'66666',mentioned:true});
  await started.promise;
  const saved=await write({peers:['33333','55555'],denyPeers:['33333'],denyGroups:['44444'],ignore:['99999']});
  assert.equal(saved.status,200);
  waiting.resolve();await receiving;
  assert.deepEqual(sent,[]);
  assert.equal(policy.canSend('group:44444'),false);
  assert.equal(policy.canSend('private:33333'),false);
  assert.equal(policy.canSend('private:55555'),false);
  assert.equal(policy.canSend('private:22222'),true);
  assert.throws(()=>policy.take(code),/EXPIRED/);
  assert.equal((await write({peers:[]})).status,409);
  await assert.rejects(core.receive('又来了','b','private:33333'),/TURN_REJECTED/);
  const afterRestart=createQQPolicy(JSON.parse(fs.readFileSync(file)).onebot);
  assert.equal(afterRestart.canSend('private:55555'),true);
  assert.equal(afterRestart.canSend('private:33333'),false);
  const restored=await call('configure',{confirm:true,revision:saved.data.revision,restore:true});
  assert.equal(restored.status,200);
  assert.equal(fs.readFileSync(file,'utf8'),initial);
  assert.equal(policy.canSend('private:33333'),false);
  assert.equal((await call('security')).data.supported,typeof process.getuid==='function');
  assert.equal((await call('harden',{})).status,428);
  if (typeof process.getuid==='function') assert.equal((await call('harden',{confirm:true})).status,200);
});
test('editing is separately gated and normal settings visibility never includes account ids',()=>{
  const store=settingsStore({onebot,adminSettings:true});
  assert.equal(store.inspect().access,null);
  const {revision}=store.inspect();
  assert.throws(()=>store.update({revision,access:{ignore:['99999']}}),/DENIED/);
});
test('permission repair only touches named standalone files, leaves links, hardlinks and user content alone',{
  skip:typeof process.getuid!=='function',
},()=>{
  const config={adminSettings:true,adminAccess:true};
  fs.chmodSync(file,0o640);
  const user=path.join(home,'my-file');
  fs.writeFileSync(user,'other');fs.chmodSync(user,0o644);
  const previous=path.join(home,'config.previous.json');
  fs.rmSync(previous,{force:true});
  fs.linkSync(user,previous);
  const privatePath=path.join(home,'private'),target=path.join(home,'user-folder');
  fs.mkdirSync(target);fs.chmodSync(target,0o755);
  fs.symlinkSync(target,privatePath,'dir');
  assert.throws(()=>inspectPermissions({adminSettings:true},true),/DENIED/);
  assert.equal(fs.statSync(file).mode&0o777,0o640);
  const status=inspectPermissions(config,true);
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.equal(fs.statSync(user).mode&0o777,0o644);
  assert.equal(fs.statSync(target).mode&0o777,0o755);
  assert.equal(status.issues.find(i=>i.name==='private').reason,'unsafe');
  assert.equal(status.issues.find(i=>i.name==='config.previous.json').reason,'unsafe');
  assert.doesNotMatch(JSON.stringify(status),/my-file|user-folder/);
});
