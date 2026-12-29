import {test} from 'node:test';
import assert from 'node:assert/strict';
import {localServer,temporaryHome,silentWav} from './fixture.mjs';

test('voice provider protocols, opt-in reply, decline, pre-send fallback and ambiguous audio receipt',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {base,calls}=await localServer(t,({url})=>url==='/bad'?{error:true}:silentWav());
  const speech=[],outputs=[];
  const synthesis={protocol:'openai',endpoint:base+'/speech',voice:'test'};
  const app=await createDenia({pluginCommands:true,plugins:{
    voice:{enabled:true,voiceDelivery:true,replyMode:'voice',synthesis}
  }},(_,s)=>outputs.push(s),undefined,{chat:async()=>'早上好',
    sendMedia:(k,item)=>{speech.push(item);if(speech.length===3) throw Error('unknown');}});
  t.after(()=>app.close());
  await app.receive('请发语音','a');
  assert.deepEqual(calls[0].data,{model:'local',voice:'test',input:'早上好',response_format:'wav'});
  assert.equal(speech.length,1);assert.deepEqual(speech[0],{kind:'record',buffer:silentWav()});
  assert.equal(outputs.length,0);
  assert.equal(await app.respond('正在打电话'),'早上好');
  assert.equal(speech.length,1);
  await app.receive('不要发语音','b');
  assert.deepEqual(outputs,['早上好']);
  const change=async synthesis=>assert.ok((await app.host.restart('voice',{synthesis})).ok);
  await change({protocol:'sovits',endpoint:base+'/tts',refAudio:'ref.wav',promptText:'你好'});
  await app.receive('/tts say 早安','c');
  assert.equal(calls.at(-1).data.ref_audio_path,'ref.wav');
  assert.equal(calls.at(-1).data.text,'早安');
  const before=outputs.length;
  await assert.rejects(app.receive('其他的话','d'),/unknown/);
  await app.receive('其他的话','d');
  assert.equal(speech.length,3);
  assert.equal(outputs.length,before);
  await change({endpoint:base+'/bad'});
  await app.receive('合成失败','e');
  assert.equal(outputs.length,before+1);
  assert.equal(speech.length,3);
  assert.equal((await app.host.restart('voice',{synthesis:{endpoint:'https://example.invalid'}})).recovered,true);
});
