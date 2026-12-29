import assert from 'node:assert/strict';
import test,{after} from 'node:test';
import {temporaryHome,localServer} from './fixture.mjs';
temporaryHome({after});
const {createNLR}=await import('../src/plugins/nlr/src/index.mjs');
const {createDenia}=await import('../src/core.mjs');
const answer='明天下午三点我们在河边见。';
const service='根据你提供的信息，'+answer;
const summary='综上所述，'+answer;
const options={mode:'active',log:{enabled:false}};

test('packaged rules and prompts work without a mutable installation or implicit model',async()=>{
  let calls=0;
  const unexpected=async()=>{calls++;throw Error('no fetch');};
  const nlr=createNLR({overrides:options,env:{},fetchImpl:unexpected});
  assert.equal((await nlr.refine(summary)).text,answer);
  assert.equal((await nlr.refine(service)).text,service);
  const shadow=createNLR({overrides:{...options,mode:'shadow'},env:{},generate:async()=>answer});
  const observed=await shadow.refine(service);
  assert.equal(observed.text,service);
  assert.equal(observed.candidateFinal,answer);
  const active=createNLR({overrides:options,env:{},generate:unexpected});
  for (const text of [service+' `const x = 3`',service+' https://example.invalid/',summary+'「原话」',service+' [CQ:at,qq=12]']) {
    const r=await active.refine(text);
    assert.equal(r.text,text);
    assert.equal(r.decision,'protected');
  }
  assert.equal(calls,0);
  assert.equal((await active.refine(service)).text,service);
  assert.equal(calls,1);
  const change=createNLR({overrides:options,env:{},generate:async()=>answer.replace('三点','四点')});
  const r=await change.refine(service);
  assert.ok(r.guard?.failures.some(x=>x.code==='lost_fact'));
  assert.equal(r.text,service);
});

test('host routes a bounded polish call separately and falls back if inference fails',async t=>{
  const events=[],sent=[];
  let fail=false;
  const app=await createDenia({plugins:{nlr:{enabled:true,useRouter:true,mode:'active'}}},
    (_,s)=>sent.push(s),undefined,{chat:async(messages,options)=>{
      events.push({messages,purpose:options.purpose});
      if (options.purpose!=='polish') return service;
      if (fail) throw Error('model unavailable');
      return answer;
    }});
  t.after(()=>app.close());
  await app.receive('我们几点见');
  assert.deepEqual(events.map(x=>x.purpose),['owner','polish']);
  assert.equal(events[1].messages.length,2);
  assert.match(events[1].messages[1].content,/待润色原文/);
  assert.equal(sent.at(-1),answer);
  fail=true;
  await app.receive('再说一次');
  assert.equal(sent.at(-1),service);
});

test('rerank can only select a guarded candidate, rejects weak margins, tampering and redirects',async t=>{
  let selected=answer,margin=1,redirect=false;
  const local=await localServer(t,({data},res)=>{
    if(redirect){res.writeHead(307,{location:local.base+'/denied'});res.end();return;}
    return {ok:true,selected_id:'c1',selected_text:selected,decision:'flipped',margin_over_c0:margin};
  });
  const sent=[];
  const app=await createDenia({background:true,plugins:{nlr:{...options,enabled:true,ranker:{endpoint:local.base+'/compare'}}}},
    (_,s)=>sent.push(s),undefined,{chat:async()=>summary});
  t.after(()=>app.close());
  const ask=async(text,expected)=>{await app.receive(text);assert.equal(sent.at(-1),expected);};
  await ask('请告诉我约定',answer);
  assert.deepEqual(local.calls[0].data.candidates,[{id:'c0',text:summary},{id:'c1',text:answer}]);
  assert.deepEqual(local.calls[0].data.messages,[{role:'user',content:'请告诉我约定'}]);
  selected='篡改';
  await ask('再次确认',summary);
  margin=.01;selected=answer;
  await ask('还有吗',summary);
  redirect=true;
  await ask('再想想',summary);
  assert.equal(local.calls.length,4);
  assert.equal(app.host.getStatusHook('nlr').ranker.flipped,1);
});
