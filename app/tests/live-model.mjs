// Opt-in acceptance against an already running, trusted local chat provider.
// Both the home and all test data are disposable. No API keys are inherited.
import assert from 'node:assert/strict';
import {randomInt,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {parseArgs} from 'node:util';
import {modelSpec} from '../../denia/src/preview/protocol.mjs';
import {start,temporaryHome} from './preview-client.mjs';

const {values}=parseArgs({options:{endpoint:{type:'string'},name:{type:'string'}}});
if (!values.endpoint || !values.name) throw Error('Expected --endpoint <local chat URL> --name <model>');
const provider=modelSpec(values);
const {home,remove}=temporaryHome();
const role='微澜'+randomUUID().slice(0,6),other='远星'+randomUUID().slice(0,6);
const persona='你是天文助手。依据笔记回答问题，没有记录就说不知道，不猜测。';
const question='我的望远镜编号是多少？只回答六位数字。没有记录请回答不知道。';
const first=String(randomInt(100000,500000)),second=String(randomInt(500000,1000000));
const fact=number=>'我的望远镜编号是'+number+'。';
const route='/'+randomUUID();
const evidence=[];
// Observe the exact wire messages, forwarding them unchanged. Never manufacture
// a model response. Reject redirection and never copy headers to the provider.
const observer=createServer(async(req,res)=>{
  if (req.method!=='POST' || req.url!==route) return res.writeHead(404).end();
  try {
    let body='';
    for await (const chunk of req) {
      body+=chunk;
      if (body.length>65536) return res.writeHead(413).end();
    }
    const {messages,model}=JSON.parse(body);
    assert.equal(model,provider.name);
    const response=await fetch(provider.endpoint,{
      method:'POST',headers:{'content-type':'application/json'},body,redirect:'error',
      signal:AbortSignal.timeout(90000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return res.writeHead(response.status).end();
    }
    const data=await response.json();
    evidence.push({messages,answer:data.choices?.[0]?.message?.content?.trim()});
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(data));
  } catch {res.writeHead(502).end();}
});

const open=()=>start(home,{LIMEN_MODEL_TIMEOUT_MS:'95000'});
const key=({id,revision})=>({role,id,revision});
let api,id;
const results=[];
async function verify(stage,active,expected) {
  const state=await api.ok('session',{role:active});
  const before=evidence.length;
  const {reply}=await api.ok('chat',{role:active,session:state.session,requestId:randomUUID(),text:question});
  assert.equal(evidence.length,before+1);
  const {messages,answer}=evidence.at(-1);
  assert.equal(reply,answer);
  const context=messages.filter(m=>m.role==='system').map(m=>{
    try {return JSON.parse(m.content);} catch {return null;}
  }).find(item=>item?.noteIds);
  assert.deepEqual(context.notes,expected?[fact(expected)]:[]);
  assert.deepEqual(context.noteIds,expected?[id]:[]);
  assert.deepEqual(messages.filter(m=>m.role!=='system'),[{role:'user',content:question}]);
  for (const code of [first,second].filter(value=>value!==expected)) {
    assert(!JSON.stringify(messages).includes(code));
    assert(!reply.includes(code));
  }
  const correct=expected ? reply===expected : /^不知道[。.!！]?$/.test(reply);
  results.push({stage,correct});
  console.log(JSON.stringify({stage,inputMatched:true,role:active,noteIds:context.noteIds,expected,reply,correct}));
}
try {
  observer.listen(0,'127.0.0.1');
  await once(observer,'listening');
  const model={endpoint:'http://127.0.0.1:'+observer.address().port+route,name:provider.name};
  api=await open();
  await api.ok('probe',model);
  const initial=await api.ok('create',{role,model,persona});
  assert.deepEqual(initial.memories,[]);
  const [note]=(await api.ok('remember',{role,text:fact(first),requestId:randomUUID()})).memories;
  id=note.id;
  await api.stop();
  api=await open();
  const reopened=await api.ok('state');
  assert.equal(reopened.role,role);
  assert.deepEqual(reopened.memories,[note]);
  await verify('restart',role,first);
  await api.ok('settings',{role,recall:false});
  await verify('recall-off',role,null);
  await api.ok('settings',{role,recall:true});
  const [changed]=(await api.ok('edit',{...key(note),text:fact(second)})).memories;
  assert.equal(changed.id,id);
  await verify('corrected',role,second);
  await api.ok('probe',model);
  const blank=await api.ok('create',{role:other,model,persona});
  assert.deepEqual(blank.memories,[]);
  await verify('other-role',other,null);
  await api.ok('switch',{role});
  const {removed}=await api.ok('remove',key(changed));
  // Undo promptly, even on slower hardware. Delete again for the final control.
  const [restored]=(await api.ok('undo',key(removed))).memories;
  assert.equal(restored.id,id);
  await verify('restored',role,second);
  await api.ok('remove',key(restored));
  await verify('deleted',role,null);
  assert(results.every(x=>x.correct),'The model did not answer every control correctly');
  console.log('PASS: live provider, new sessions, restart and six controls');
} finally {
  try {await api?.stop();}
  finally {
    observer.close();
    observer.closeAllConnections();
    remove();
  }
}
