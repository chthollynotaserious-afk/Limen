import test from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome,silentWav,localServer} from './fixture.mjs';

test('trusted pack import, switch, persistent quota, cancellation, preview and actual synthesis',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {base,calls}=await localServer(t,({url})=>url==='/service'?{ok:true}:silentWav());
  const sent=[],audio=[];
  const provider={endpoint:base+'/tts',voice:'shy'};
  const packs=[{id:'first',name:'本地',provider,dailyChars:20},
    {id:'second',name:'备选',provider:{...provider,voice:'loud'},control:{endpoint:base+'/service'}}];
  const config={pluginCommands:true,plugins:{voice:{enabled:true,voiceDelivery:true,packs}}};
  const open=()=>createDenia(config,(_,s)=>sent.push(s),undefined,{sendMedia:(key,item)=>audio.push(item)});
  let app=await open();
  t.after(()=>app.close());
  async function route(action,body,auth=true) {
    let reply;
    await app.host.handleHttpRoute({req:{method:body?'POST':'GET',headers:{}},
      url:new URL('http://127.0.0.1/api/voice/packs'+(action?'/'+action:'')),readBody:async()=>body,
      sendJson:(v,status=200)=>{reply={status,...v};}},auth?{consoleRouteAuth:()=>({ok:true})}:{});
    return reply;
  }
  assert.equal((await route('')).managementAvailable,true);
  assert.equal((await route('install',{id:'unlisted'})).ok,false);
  assert.equal((await route('install',{id:'first'},false)).status,403);
  const inspect=await route('import-inspect',{id:'first'});
  assert.equal((await route('import',{id:'first',code:'wrong'})).ok,false);
  assert.ok((await route('import',{id:'first',code:inspect.code})).ok);
  assert.equal((await route('activate',{id:'first'})).active,'first');
  await app.receive('/tts say hello');
  assert.equal(audio.length,1);
  assert.equal(calls.at(-1).data.voice,'shy');
  assert.equal((await route('sample')).status,405);
  assert.equal((await route('sample',{text:'hey'})).audio,silentWav().toString('base64'));
  assert.ok((await route('cloud-config',{id:'first',dailyChars:8})).ok);
  await app.close();app=await open();
  assert.equal((await route('test',{text:'x'})).code,'PACK_BUDGET');
  assert.equal((await route('cloud-stats')).usage[0].chars,8);
  assert.equal((await route('remove',{id:'first'})).code,'PACK_BUSY');
  await app.receive('/tts off');
  await app.receive('/tts install second');
  await app.receive('/tts activate second');
  await app.receive('/tts on');
  assert.equal(calls.at(-1).data.action,'start');
  await app.receive('/tts say 我来了');
  assert.equal(audio.length,2);
  assert.equal(calls.at(-1).data.voice,'loud');
  await app.receive('/tts off');
  assert.equal(calls.at(-1).data.action,'stop');
  assert.ok((await route('remove',{id:'second'})).ok);
  assert.doesNotMatch(JSON.stringify(await route('')),/127\.0\.0\.1|shy/);
});
