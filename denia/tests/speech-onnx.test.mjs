import {after,test} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';

const home=temporaryHome({after});
const {onnxWorker}=await import('../src/io/speech-onnx.mjs');
const spec={protocol:'sensevoice',model:'local-asr',language:'auto'};
const dir=path.join(home,'models',spec.model);

test('offline model names are local identifiers and never accept URLs, model paths, credentials or linked weights',async()=>{
  for (const extra of [{model:'../x'},{model:'/tmp/secret'},{model:'foo/tts'},{endpoint:'http://127.0.0.1:1'},
    {tokenEnv:'DENIA_SERVICE_EXAMPLE'},{language:'fr'},{protocol:'tts'},{hotwords:['example']}])
    assert.throws(()=>onnxWorker({...spec,...extra}),/INVALID_SPEECH_CONFIG/);
  assert.throws(()=>onnxWorker(spec),/SPEECH_MODEL_UNAVAILABLE/);
  fs.mkdirSync(dir,{recursive:true});
  const tokens=path.join(dir,'tokens.txt'),weights=path.join(dir,'model.int8.onnx');
  fs.writeFileSync(tokens,'synthetic tokens');
  fs.writeFileSync(weights,'fake weights');
  const run=onnxWorker(spec);
  const input=Buffer.alloc(200);
  const cancel=new AbortController();
  cancel.abort();
  await assert.rejects(run(input,cancel.signal),{name:'AbortError'});
  fs.unlinkSync(weights);
  fs.symlinkSync(tokens,weights);
  await assert.rejects(run(input,new AbortController().signal),/SPEECH_MODEL_UNAVAILABLE/);
  fs.unlinkSync(weights);
  fs.linkSync(tokens,weights);
  assert.throws(()=>onnxWorker(spec),/SPEECH_MODEL_UNAVAILABLE/);
});

test('synthesis checks the complete voice pack before starting a worker',async()=>{
  const {speechProvider}=await import('../src/plugins/voice/speech.mjs');
  const params={protocol:'melo',model:'melo'};
  assert.throws(()=>speechProvider({...params,refAudio:'untrusted.wav'}),/INVALID_SPEECH_CONFIG/);
  assert.throws(()=>speechProvider(params),/SPEECH_MODEL_UNAVAILABLE/);
  const target=path.join(home,'models','melo');
  fs.mkdirSync(target);
  for (const name of ['model.onnx','tokens.txt','lexicon.txt','phone.fst','date.fst','number.fst','new_heteronym.fst'])
    fs.writeFileSync(path.join(target,name),'fixture');
  const speak=speechProvider(params);
  for (const text of ['','<audio>','token: testing']) await assert.rejects(speak({text}),/INVALID_SPEECH/);
});
