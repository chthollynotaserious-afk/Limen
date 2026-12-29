import test from 'node:test';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';

test('a two-step reload drains just this service, pins the admin port, preserves receipts and archives on request', {timeout:20000},async t=>{
  const home=temporaryHome(t),token=randomUUID();
  let started,release;
  const invoked=new Promise(done=>{started=done;}),hold=new Promise(done=>{release=done;});
  const {base}=await localServer(t,async()=>{
    started();
    await hold;
    return {choices:[{message:{content:'本地答复'}}]};
  });
  const config={adminPort:0,adminMaintenance:true,adminSettings:true,
    model:{name:'local',endpoint:base+'/v1/chat/completions'}};
  const file=path.join(home,'config.json');
  fs.writeFileSync(file,JSON.stringify(config));
  const app=spawn(process.execPath,['main.mjs','--serve'],{env:{PATH:process.env.PATH,HOME:home,DENIA_HOME:home,
    DENIA_ADMIN_TOKEN:token},stdio:['ignore','ignore','pipe']});
  const exited=once(app,'exit');
  t.after(()=>{if (app.exitCode===null&&!app.signalCode) app.kill('SIGKILL');});
  const lines=createInterface({input:app.stderr})[Symbol.asyncIterator]();
  async function ready() {
    let port;
    for (;;) {
      const {value,done}=await lines.next();
      assert.equal(done,false);
      if (value.startsWith('DENIA_ENDPOINTS ')) port=JSON.parse(value.slice(16)).admin;
      if (value==='DENIA_READY') {assert.ok(port);return port;}
    }
  }
  const port=await ready();
  async function call(url,data) {
    const response=await fetch('http://127.0.0.1:'+port+url,{method:data?'POST':'GET',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(data)});
    return {...await response.json(),status:response.status};
  }
  const post=(path,code)=>call(path,{confirm:true,code});
  const reboot='/api/restart',reset='/api/workspace/reset';
  const request=async path=>(await call(path,{})).data.code;
  const view=async(name,params)=>(await call('/manage/view',{name,params})).data;
  const say=()=>call('/manage/chat',{text:'你好',requestId:'unique'});
  const pending=say();
  await invoked;
  try {assert.equal((await call(reset,{})).status,409);} finally {release();}
  assert.equal((await pending).status,200);
  assert.equal((await post(reboot,'bad')).status,428);
  assert.equal((await call(reset,{force:true})).status,400);
  assert.equal((await post(reset,await request(reboot))).status,428);
  const first=await request(reboot);
  const settings=(await call('/manage/settings')).data;
  assert.equal(settings.maintenance,true);
  const update=await call('/manage/configure',{revision:settings.revision,confirm:true,changes:[{key:'pluginControl',value:true}]});
  assert.equal(update.status,200);
  assert.equal((await post(reboot,first)).status,428);
  const second=await request(reboot);
  assert.equal((await post(reboot,second)).status,202);
  assert.equal(await ready(),port);
  assert.equal((await call('/manage/settings')).data.changed,false);
  assert.equal((await post(reboot,second)).status,428);
  assert.equal((await view('timeline')).length,1);
  assert.equal((await say()).status,409);
  const third=await request(reset);
  assert.equal((await post(reset,third)).status,202);
  assert.equal(await ready(),port);
  assert.equal((await post(reset,third)).status,428);
  assert.deepEqual(await view('timeline'),[]);
  assert.equal((await view('timeline',{name:'main'}))[0].question,'你好');
  assert.equal((await view('sessions')).items.find(t=>t.name==='main').archived,1);
  assert.equal((await say()).status,409);
  const code=await request(reset);
  fs.writeFileSync(file,JSON.stringify({...config,life:true}));
  assert.equal((await post(reset,code)).status,409);
  app.kill('SIGTERM');
  assert.deepEqual(await exited,[0,null]);
});

test('workspace rotation leaves historical data accessible and starts clean owner and room contexts',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const logs=[],sent=[];
  const identity={provider:'reload',owner:'owner',self:'local',groups:['club'],peers:['peer']};
  const open=newWorkspace=>createDenia({pluginCommands:true,plugins:{social:{enabled:true,targets:['group:club']}}},
    (key,s)=>sent.push([key,s]),undefined,{newWorkspace,identity,chat:async messages=>{logs.push(messages);return '收到';}});
  const meta={userId:'7654321',sender:{nickname:'甲'},addressed:true};
  let app=await open(false);
  t.after(()=>app.close());
  const ask=(s,event)=>app.receive(s,event,'group:club',[],meta);
  await app.receive('/remember 书柜留在这里');
  await app.respond('窗台有一盆含羞草');
  await ask('蓝色大象','1');
  await app.receive('橙色长颈鹿','2','private:peer');
  await app.close();app=await open(true);
  assert.deepEqual(app.owner.view('timeline'),[]);
  assert.equal(app.owner.view('rooms')[0].unread,0);
  const count=logs.length;
  await ask('蓝色大象','1');
  assert.equal(logs.length,count);
  await ask('新的问题','3');
  assert.doesNotMatch(JSON.stringify(logs.at(-1)),/蓝色大象/);
  assert.match(JSON.stringify(app.owner.view('room-history',{key:'group:club'})),/蓝色大象/);
  await app.receive('新开局','4','private:peer');
  assert.doesNotMatch(JSON.stringify(logs.at(-1)),/橙色长颈鹿/);
  await app.respond('你好');
  assert.doesNotMatch(JSON.stringify(logs.at(-1)),/含羞草/);
  assert.match(JSON.stringify(logs.at(-1)),/书柜留在这里/);
  await app.receive('/session switch main');
  assert.equal(app.owner.view('timeline')[0].question,'窗台有一盆含羞草');
  await app.close();app=await open(false);
  await ask('见过吗','5');
  assert.match(JSON.stringify(logs.at(-1)),/新的问题/);
  assert.doesNotMatch(JSON.stringify(logs.at(-1)),/蓝色大象/);
});
