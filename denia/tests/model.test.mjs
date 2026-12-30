import test from 'node:test';
import assert from 'node:assert/strict';
import {localModel} from '../src/model.mjs';

const config={name:'fixture',endpoint:'http://127.0.0.1:1/v1/chat/completions'};

test('local model validates deadlines and preserves cancellation', async t=>{
  for (const timeoutMs of [999, 300001, 1000.5, '30000']) {
    assert.throws(()=>localModel({...config,timeoutMs}), /MODEL_TIMEOUT_CONFIG/);
  }
  const deadlines=[];
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>{ deadlines.push(ms); return timeout(ms); });
  t.mock.method(globalThis,'fetch',async (_, {signal})=>{
    signal.throwIfAborted();
    return {ok:true,json:async()=>({choices:[{message:{content:'ok'}}]})};
  });
  const ac=new AbortController();
  ac.abort(new Error('cancelled'));
  await assert.rejects(localModel(config)([],{signal:ac.signal}), /cancelled/);
  assert.equal(await localModel({...config,timeoutMs:300000})([]),'ok');
  assert.deepEqual(deadlines,[60000,300000]);
});

test('JSON is opt-in and a truncated response never becomes a result', async t=>{
  const requests=[];
  t.mock.method(globalThis,'fetch',async (_, {body})=>{
    requests.push(JSON.parse(body));
    return {ok:true,json:async()=>({choices:[{
      finish_reason:requests.length===1?'stop':'length',message:{content:'{}'}
    }]})};
  });
  const model=localModel(config);
  assert.equal(await model([]),'{}');
  assert.equal(requests[0].response_format,undefined);
  await assert.rejects(model([],{json:true}),/MODEL_TRUNCATED/);
  assert.deepEqual(requests[1].response_format,{type:'json_object'});
});

test('a fresh private reply cannot inherit the last feeling as prompt evidence',async()=>{
  const {buildShadowPrompt}=await import('../src/emotion-a-shadow.js');
  const prompt=buildShadowPrompt({convKind:'private',trigger:'reply',experience:'请帮忙查字典',
    prevConv:{feeling:'OLD_FEELING'},prevMood:{text:'OLD_MOOD'},now:1000});
  assert.match(prompt,/请帮忙查字典/);
  assert.doesNotMatch(prompt,/OLD_FEELING|OLD_MOOD/);
});
