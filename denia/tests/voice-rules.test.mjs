import {test,after} from 'node:test';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {temporaryHome,silentWav} from './fixture.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const {openEndpoints}=await import('../src/channels/endpoints.mjs');

test('voice policy uses the effective synthesizer, isolates previews and persists a hard hourly cap on ambiguous attempts',async t=>{
  const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  t.after(()=>delete process.env.DENIA_ADMIN_TOKEN);
  const config={pluginCommands:true,adminPort:0,plugins:{voice:{enabled:true,voiceDelivery:true,replyMode:'rules'}}};
  const sent=[],spoken=[],attempted=[];
  let synthError=false;
  const app=await createDenia(config,(_,text)=>sent.push(text),()=>{},{
    adapters:{voice:{synthesize:async({text})=>{
      attempted.push(text);
      if (synthError) throw Error('SYNTH_FAILED');
      return silentWav();
    }}},
    chat:async()=> '想听你的声音',
    sendMedia:(_,item)=>{spoken.push(item);throw Error('uncertain');},
  });
  t.after(()=>app.close());
  const api=await openEndpoints(app,config);
  t.after(()=>api.close());
  const origin='http://127.0.0.1:'+api.ports.admin;
  async function call(path,params) {
    const r=await fetch(origin+'/api/'+path,{method:params?'POST':'GET',headers:{origin,authorization:'Bearer '+token,'content-type':'application/json'},
      body:params?JSON.stringify({confirm:true,params}):undefined});
    return {status:r.status,...await r.json()};
  }
  const rules=params=>call('voice/rules',params);
  assert.equal((await rules()).voiceDelivery,true);
  assert.equal((await rules({limits:{unknown:1}})).status,400);
  assert.equal((await rules({limits:{maxPerHour:-1}})).status,400);
  assert.equal((await rules({tts:{enabled:true}})).status,400);
  assert.equal((await rules({dnd:{start:'27:01'}})).status,400);
  await rules({limits:{maxPerHour:1},voiceRatio:{reply:0},dnd:{enabled:false}});
  await rules({limits:{minGapMs:5000}});
  assert.equal((await rules()).rules.limits.maxPerHour,1);
  const preview={text:'测试声音',explicitVoice:true};
  assert.equal((await call('communication/dispatch',{...preview,real:true})).status,403);
  const plan=await call('communication/dispatch',{...preview,dryRun:true});
  assert.equal(plan.decision?.modality,'QQ_VOICE',JSON.stringify(plan));
  assert.equal(plan.delivery.delivered,false);
  assert.equal((await call('communication/decide',{...preview,dnd:{active:true}})).decision.modality,'TEXT');
  assert.equal((await rules()).attempts,0);
  await app.receive('今天怎么样');
  await app.receive('不用发语音');
  await rules({explicitRequest:false});
  await app.receive('给我发语音');
  assert.equal(attempted.length,0);
  await rules({explicitRequest:true});
  synthError=true;
  await app.receive('想听你的声音');
  assert.equal((await rules()).attempts,0);
  synthError=false;
  await assert.rejects(app.receive('用语音回复','ambiguous'),/uncertain/);
  await app.receive('用语音回复','ambiguous');
  assert.equal((await rules()).attempts,1);
  assert.equal((await app.host.restart('voice')).ok,true);
  await app.receive('用语音回复');
  assert.equal((await call('communication/decide',preview)).decision.frequency.hourCount,1);
  assert.equal(spoken.length,1);
  assert.equal(attempted.length,2);
  assert.equal(sent.length,5);
});
