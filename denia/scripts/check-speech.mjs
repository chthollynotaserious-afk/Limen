import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createDenia} from '../src/core.mjs';
import {openEndpoints} from '../src/channels/endpoints.mjs';
import {wav} from '../src/io/pcm.mjs';

assert.match(process.env.HOME??'',/^\/tmp\/denia-speech\.[A-Za-z0-9]{8}$/);
assert.equal(process.env.DENIA_HOME,path.join(process.env.HOME,'data'));
assert.deepEqual(fs.readdirSync(process.env.DENIA_HOME),['models']);
const zh=fs.existsSync(path.join(process.env.DENIA_HOME,'models/asr'));
const token=process.env.DENIA_CALL_TOKEN=randomUUID();
const start=Date.now();
const settings=zh?JSON.parse(fs.readFileSync(new URL('../examples/local-voice.json',import.meta.url),'utf8')):{
  plugins:{perception:{enabled:true,speech:{protocol:'whisper',model:'asr.bin',language:'en'}},
    voice:{enabled:true,callPort:0,audioCalls:true,callTimeoutMs:280000,
      synthesis:{protocol:'espeak',language:'en-us',speed:145}}},
};
settings.persona=zh?'请用简短完整的中文句子回答问题。':'Answer the spoken math question in English. Just return the number.';
settings.managedModel={...settings.managedModel,executable:process.argv[2],modelFile:'test.gguf',compatibility:process.argv[3],
  threads:1,context:4096,maxTokens:100,startTimeoutMs:90000,timeoutMs:150000,temperature:0};
for (const kind of ['ADMIN','WAKE','APP']) process.env['DENIA_'+kind+'_TOKEN']=randomUUID();
const core=await createDenia(settings,()=>assert.fail('unexpected delivery'));
let api;
try {
  if (zh) {
    api=await openEndpoints(core,settings);
    const ports={...api.ports,...core.host.listeners()};
    const check=async(port,route,kind)=>{
      const response=await fetch('http://127.0.0.1:'+ports[port]+route,
        {headers:{authorization:'Bearer '+process.env['DENIA_'+kind+'_TOKEN']}});
      assert.equal(response.status,200);
      return response.json();
    };
    assert.ok((await check('app','/v1/app/ping','APP')).features.includes('audio-call'));
    assert.equal((await check('admin','/manage/overview','ADMIN')).data.speech,true);
    assert.ok((await check('wake-call','/wake/schedule','WAKE')).ok);
    console.log(JSON.stringify({profile:'local-voice',listeners:Object.keys(ports)}));
  }
  const speech=core.host.getPluginInstance('voice');
  const question=await speech.render(zh?'你好，请问中国的首都是哪里？':'What is three plus four? Please give me only the number.',AbortSignal.timeout(90000));
  const converted=spawnSync('ffmpeg',['-nostdin','-v','error','-threads','1','-i','pipe:0','-ac','1','-ar','16000','-f','s16le','pipe:1'],
    {input:question,timeout:10000});
  assert.equal(converted.status,0);
  const audio={mediaType:'audio/wav',data:wav(converted.stdout).toString('base64')};
  const url='http://127.0.0.1:'+core.host.getStatusHook('voice').calls.port+'/internal/audio';
  const request=()=>fetch(url,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({audio,requestId:'voice-test',callId:'local'}),signal:AbortSignal.timeout(290000)}).then(r=>r.json());
  const {transcript,reply,audio:answer,code}=await request();
  console.log(JSON.stringify({ms:Date.now()-start,transcript,reply,code,format:answer?.mediaType,
    bytes:answer?.data&&Buffer.byteLength(answer.data,'base64')}));
  assert.match(transcript,zh?/中国的?首都/:/3\s*(\+|plus)\s*4|three plus four/i);
  assert.match(reply,zh?/北京/:/7|seven/i);
  assert.equal(answer.mediaType,'audio/wav');
  const bytes=Buffer.from(answer.data,'base64');
  assert.equal(bytes.toString('ascii',0,4),'RIFF');
  assert.ok(bytes.length>2000&&bytes.subarray(44).some(n=>n>48));
  assert.equal(bytes.readUInt32LE(4),bytes.length-8);
  if (zh) {
    const result=await core.owner.perceive([{kind:'record',buffer:bytes}],AbortSignal.timeout(90000));
    console.log(JSON.stringify({playbackTranscript:result?.items?.[0]?.text}));
    assert.match(result?.items?.[0]?.text,/北京/);
  }
  assert.equal((await request()).code,'DUPLICATE');
  assert.equal(core.reads['/api/socialV2/history']().length,2);
} finally {await api?.close();await core.close();}
