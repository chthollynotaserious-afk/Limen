import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {temporaryHome} from './fixture.mjs';
import {wav} from '../src/io/pcm.mjs';

test('wake schedule uses the active voice plugin and serves independently decodable MP3, tolerates its removal',async t=>{
  if (spawnSync('ffmpeg',['-version']).status!==0) return t.skip('ffmpeg unavailable');
  temporaryHome(t);
  const token=process.env.DENIA_WAKE_TOKEN=randomUUID();
  const {createDenia}=await import('../src/core.mjs');
  const values=[],pcm=Buffer.alloc(32000);
  for (let i=0;i<pcm.length;i+=2) pcm.writeInt16LE(Math.round(5120*Math.sin(i/19)),i);
  const app=await createDenia({pluginCommands:true,plugins:{'wake-call':{enabled:true,wakePort:0,
    generation:{protocol:'voice'}},voice:{enabled:true}}},()=>{},()=>{},{
    adapters:{voice:{synthesize:async({text})=>{values.push(text);return wav(pcm);}}}});
  t.after(async()=>{await app.close();delete process.env.DENIA_WAKE_TOKEN;});
  const url='http://127.0.0.1:'+app.host.listeners()['wake-call']+'/wake/';
  const get=path=>fetch(url+path,{headers:{authorization:'Bearer '+token}});
  const current=async()=>(await (await get('schedule')).json()).alarms[0];
  await app.receive('/wake 08:35 每天');
  assert.equal(values.length,1);
  assert.match(values[0],/08:35/);
  const {key,ready}=await current();
  assert.equal(ready,true);
  const response=await get('clips/'+key);
  assert.equal(response.status,200);
  const decoded=spawnSync('ffmpeg',['-v','error','-i','pipe:0','-ar','16000','-ac','1','-f','s16le','pipe:1'],
    {input:Buffer.from(await response.arrayBuffer())});
  assert.equal(decoded.status,0);
  assert.ok(decoded.stdout.length>=31000 && decoded.stdout.some(n=>n>0));
  await app.host.disable('voice');
  await app.receive('/wake 09:50 每天');
  assert.equal((await current()).ready,false);
  assert.equal(values.length,1);
  assert.equal((await get('clips/'+key)).status,404);
  await app.host.enable('voice');
  await app.receive('/wake 10:51 每天');
  assert.equal(values.length,2);
  assert.equal((await current()).ready,true);
  await assert.rejects(app.owner.command('/wake cancel typo',{confirm:true}),/UNKNOWN_COMMAND/);
  const change=async s=>(await app.owner.command('/wake '+s,{confirm:true})).reply;
  assert.match(await change('tz Asia/Shanghai'),/Asia\/Shanghai/);
  assert.match(await change('cancel daily'),/已取消/);
  assert.equal(await current(),undefined);
});
