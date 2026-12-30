import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {once,EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {temporaryHome,silentWav,localServer} from './fixture.mjs';
import {wav,pcm16} from '../src/io/pcm.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const {openEndpoints}=await import('../src/channels/endpoints.mjs');
const audio={mediaType:'audio/wav',data:wav(Buffer.alloc(1600,8)).toString('base64')};
const credentials={};
for (const kind of ['CALL','APP','ADMIN']) credentials[kind]=process.env['DENIA_'+kind+'_TOKEN']=randomUUID();
after(()=>{for(const kind of Object.keys(credentials)) delete process.env['DENIA_'+kind+'_TOKEN'];});

test('spoken turns stay private, reject silence, malformed PCM, commands and duplicates and serve phone, web and call channels',async t=>{
  let heard='测式员你好',ok=true;
  const {base,calls}=await localServer(t,item=>{
    if (item.url==='/speak') return ok?silentWav():{ok:false};
    return {ok:true,event:{speech:{text:heard},emotion:{label:'欣喜'}}};
  });
  const cfg={appPort:0,adminPort:0,plugins:{
    voice:{enabled:true,callPort:0,audioCalls:true,synthesis:{endpoint:base+'/speak'}},
    perception:{enabled:true,speech:{endpoint:base+'/listen',protocol:'denia',corrections:[{from:'测式员',to:'测试员'}]}},
  }};
  let n=0;
  const app=await createDenia(cfg,()=>assert.fail('unexpected delivery'),()=>{},{chat:async messages=>{
    assert.match(messages.at(-1).content,/\[语气 欣喜\] 测试员你好/);n++;
    return '你好，听见了';
  }});
  const endpoints=await openEndpoints(app,cfg);
  t.after(async()=>{await endpoints.close();await app.close();});
  const port=app.host.getStatusHook('voice').calls.port;
  const urls={CALL:[port,'/internal/audio'],APP:[endpoints.ports.app,'/v1/app/voice'],ADMIN:[endpoints.ports.admin,'/manage/voice']};
  const request=async(kind,data,token=credentials[kind])=>{
    const [p,path]=urls[kind];
    const response=await fetch('http://127.0.0.1:'+p+path,{method:'POST',headers:{
      'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify(data)});
    const json=await response.json();
    return {status:response.status,...json.data??json};
  };
  assert.equal((await request('CALL',{audio},credentials.APP)).status,403);
  assert.equal((await request('CALL',{audio:{...audio,data:silentWav().toString('base64')}})).code,'NO_SPEECH');
  for (const invalid of [{audio:{...audio,data:'AAAA'}},{audio,command:'/forget'},{audio:{...audio,mediaType:'audio/mp3'}}])
    assert.equal((await request('CALL',invalid)).code,'BAD_AUDIO');
  assert.equal(calls.length,0);
  for (const kind of ['CALL','APP','ADMIN']) {
    const value=await request(kind,{audio,requestId:'example'});
    assert.equal(value.reply,'你好，听见了');
    assert.equal(value.transcript,'测试员你好');
    assert.equal(value.audio.data,silentWav().toString('base64'));
    assert.equal((await request(kind,{audio,requestId:'example'})).status,409);
  }
  assert.equal(n,3);assert.equal(calls.length,6);
  assert.equal(app.reads['/api/socialV2/history']().length,6);
  heard='/forget';
  assert.equal((await request('CALL',{audio})).code,'NO_SPEECH');
  assert.equal(n,3);assert.equal(app.reads['/api/socialV2/history']().length,6);
  heard='测式员你好';ok=false;
  const fallback=await request('APP',{audio});
  assert.equal(fallback.fallback,'text');assert.equal(fallback.audio,null);
  assert.equal(fallback.reply,'你好，听见了');
  await app.host.disable('perception');
  assert.equal((await request('APP',{audio})).status,404);
});

test('interrupt during speech synthesis aborts the provider, suppresses history and keeps the reservation',async t=>{
  const events=new EventEmitter();
  let turn=0,aborted=false;
  const ctx={identity:{provider:'turn',self:'bot',owner:'me'},chat:async()=>'一次回答',adapters:{
    perception:{transcribe:()=>++turn===1?'被打断的问题':'完整的问题'},
    voice:{synthesize:({signal})=>{
      if (turn>1) return silentWav();
      events.emit('synth');
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>{aborted=true;reject(Error('ABORTED'));},{once:true}));
    }},
  }};
  const config={plugins:{perception:{enabled:true},voice:{enabled:true,audioCalls:true,callTimeoutMs:1500}}};
  const app=await createDenia(config,()=>{},()=>{},ctx);
  t.after(()=>app.close());
  const ask=requestId=>app.audio({audio,requestId,callId:'same-room'});
  const started=once(events,'synth');
  const a=assert.rejects(ask('old'),/CANCELLED/);
  await started;
  const b=await ask('new');
  await a;
  assert.equal(aborted,true);
  assert.equal(b.reply,'一次回答');
  await assert.rejects(ask('old'),/DUPLICATE/);
  assert.equal(turn,2);
  assert.doesNotMatch(JSON.stringify(app.owner.view('timeline')),/被打断/);
  assert.equal(app.owner.view('timeline').length,1);
});

test('local speech provider requires explicit valid settings and PCM headers',async()=>{
  const {speechProvider}=await import('../src/plugins/voice/speech.mjs');
  const {offlineTranscriber,wordBook}=await import('../src/addons/perception/offline.mjs');
  assert.throws(()=>pcm16(wav(Buffer.alloc(800),22050)),/BAD_AUDIO/);
  assert.throws(()=>speechProvider({protocol:'espeak',voice:'-x'}),/VOICE_LOCAL_CONFIG/);
  assert.throws(()=>offlineTranscriber({model:'../test.bin'}),/INVALID_WHISPER/);
  assert.throws(()=>offlineTranscriber({model:'absent.bin'}),/UNAVAILABLE/);
  assert.throws(()=>wordBook({hotwords:['/forget']}),/SPEECH_WORD/);
});
