import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {temporaryHome,silentWav} from './fixture.mjs';

test('phone API authenticates separately, captures owner commands and supports transient images, avatar caching and ASR',async t=>{
  const root=temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {openEndpoints}=await import('../src/channels/endpoints.mjs');
  const token=process.env.DENIA_APP_TOKEN=randomUUID();
  process.env.DENIA_TOOLS_TOKEN=token;
  t.after(()=>{delete process.env.DENIA_APP_TOKEN;delete process.env.DENIA_TOOLS_TOKEN;});
  const image={mediaType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII='};
  fs.mkdirSync(path.join(root,'private'));
  fs.writeFileSync(path.join(root,'private','avatar.png'),Buffer.from(image.data,'base64'));
  const outputs=[],prompts=[];
  const cfg={appPort:0,pluginCommands:true,plugins:{perception:{enabled:true},personality:{enabled:true}}};
  const app=await createDenia(cfg,(_,s)=>outputs.push(s),undefined,{
    adapters:{perception:{vision:()=> '蓝色画布',transcribe:()=> '[语气 开心] 有声音'}},
    chat:async(messages,options)=>{prompts.push({messages,purpose:options.purpose});return '是我';},
  });
  t.after(()=>app.close());
  await assert.rejects(openEndpoints(app,cfg),/APP_CONFIG/);
  process.env.DENIA_TOOLS_TOKEN=randomUUID();
  const listener=await openEndpoints(app,cfg);
  t.after(()=>listener.close());
  async function call(route,body,secret=token,extra={}) {
    const res=await fetch('http://127.0.0.1:'+listener.ports.app+'/v1/app/'+route,{
      headers:{authorization:'Bearer '+secret,'content-type':'application/json',...extra},
      method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
    return {status:res.status,...await res.json()};
  }
  assert.equal((await call('ping',null,process.env.DENIA_TOOLS_TOKEN)).status,401);
  assert.equal((await call('ping',null,token,{origin:'https://other.invalid'})).status,403);
  assert.deepEqual((await call('ping')).features,['chat','command','voice','image','avatar']);
  const avatar=await call('avatar');
  assert.equal(avatar.data,image.data);
  assert.equal((await call('avatar?sha='+avatar.sha256)).unchanged,true);
  assert.ok((await call('commands')).groups.length);
  assert.equal((await call('command',{text:'/充值 千问 10',confirm:true})).status,404);
  const set={text:'/remember 记住墨水',requestId:'same'};
  assert.equal((await call('command',set)).status,428);
  assert.match((await call('command',{...set,confirm:true})).reply,/记下/);
  assert.equal((await call('command',{...set,confirm:true})).status,409);
  assert.match((await call('command',{text:'/memory'})).reply,/记住墨水/);
  assert.ok((await call('command',{text:'/persona show'})).ok);
  assert.equal((await call('chat',{text:'/forget'})).status,400);
  assert.equal((await call('chat',{image:{...image,data:'abc'}})).status,400);
  assert.equal((await call('chat',{image})).reply,'是我');
  assert.match(prompts[0].messages.at(-1).content,/蓝色画布/);
  assert.equal((await call('chat',{text:'晚安'})).reply,'是我');
  assert.equal(prompts[1].purpose,'phone');
  assert.doesNotMatch(JSON.stringify(prompts[1]),/蓝色画布/);
  assert.equal((await call('transcribe',{audio:{mediaType:'audio/wav',data:'YWJj'}})).status,400);
  const audio={data:silentWav().toString('base64'),mediaType:'audio/wav'};
  assert.equal((await call('transcribe',{audio})).text,'有声音');
  assert.deepEqual(app.owner.view('timeline').map(t=>t.surface),['phone']);
  assert.deepEqual(outputs,[]);
});
