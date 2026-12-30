import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {cleanEnv,launch,start,temporaryHome} from './preview-client.mjs';

const roleName=()=>'山岚'+randomUUID().slice(0,8);
const character=(role,model=null)=>({role,persona:'',model});
const turn=({role,session},text)=>({role,session,requestId:randomUUID(),text});
const key=({role,id,revision})=>({role,id,revision});
async function problem(request,code,status=409) {
  const result=await request;
  assert.equal(result.status,status);
  assert.equal(result.data.error,code);
  assert.equal(typeof result.data.message,'string');
  assert.deepEqual(Object.keys(result.data).sort(),['error','message']);
}
async function failStart(home,env,args,reason) {
  const sub=launch(home,env,args);
  assert.deepEqual(await sub.exit(),[1,null]);
  const output=sub.logs().replaceAll('\r\n','\n');
  // Node 22 emits this two-line diagnostic when node:sqlite is first imported.
  // Require the exact startup failure, rejecting any other output.
  const warning=/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\(Use \x60node --trace-warnings \.\.\.\x60 to show where the warning was created\)\n/m;
  const clean=process.versions.node.startsWith('22.') ? output.replace(warning,'') : output;
  assert.equal(clean.trim(),reason);
}

async function fixture(t, answer = text => '收到 '+text) {
  const {home,remove}=temporaryHome();
  const calls=[],previews=[];
  const delayed=Promise.withResolvers(),resume=Promise.withResolvers();
  const secret=randomUUID();
  const server=createServer(async(req,res)=>{
    let raw='';
    for await (const chunk of req) raw+=chunk;
    const {model,messages}=JSON.parse(raw);
    const authorized=req.headers.authorization==='Bearer '+secret;
    calls.push({url:req.url,model,messages,authorized});
    const content=messages.at(-1).content;
    const reply=(text,reason='stop')=>res.end(JSON.stringify({
      choices:[{message:{role:'assistant',content:text},finish_reason:reason}],
    }));
    switch (model) {
      case 'delay':return;
      case 'invalid':return res.end('{}');
      case 'truncated':return reply('partial','length');
      case 'error':return res.writeHead(503).end(secret);
      case 'blank':return reply('  ');
      case 'echo-header':return reply(secret);
      default:
        if (content==='hold') return;
        if (content==='slow') {
          delayed.resolve();
          await resume.promise;
        }
        if (content==='quiet' && calls.filter(c=>c.messages.at(-1).content==='quiet').length===1)
          return reply('[SILENT]');
        if (content==='retry' && calls.filter(c=>c.messages.at(-1).content==='retry').length===1)
          return res.writeHead(503).end();
        return reply(answer(content));
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const endpoint='http://127.0.0.1:'+server.address().port+'/v1/chat/completions';
  const model={endpoint,name:'local-'+randomUUID().slice(0,8)};
  const env={LIMEN_MODEL_TIMEOUT_MS:'1500',LIMEN_MODEL_ENDPOINT:endpoint,LIMEN_MODEL_TOKEN:secret};
  t.after(async()=>{
    try {
      await Promise.all(previews.map(p=>p.stop()));
      for (const p of previews) assert(!p.logs().includes(secret));
      for (const file of fs.readdirSync(home,{recursive:true})) {
        const item=path.join(home,file);
        if (fs.lstatSync(item).isFile()) assert(!fs.readFileSync(item).includes(secret));
      }
    } finally {
      server.close();
      server.closeAllConnections();
      remove();
    }
  });
  async function open(directory=home) {
    const api=await start(directory,env);
    previews.push(api);
    return api;
  }
  return {home,model,calls,open,server,delayed,resume};
}

test('built preview, origin, schema, exclusive home and occupied port',async t=>{
  const {open,home}=await fixture(t);
  const api=await open();
  assert.deepEqual((await api.ok('state')).roles,[]);
  for (const headers of [{origin:'null'},{'x-limen':'0'},{cookie:''}]) {
    await problem(api.post('state',{},headers),'DENIED',403);
  }
  await problem(api.post('state',{extra:true}),'BAD_REQUEST',400);
  await problem(api.post('state',{}, {'content-type':'text/plain'}),'BAD_REQUEST',400);
  await problem(api.post('state',{text:'a'.repeat(33000)}),'BAD_REQUEST',400);
  await failStart(home,{},[],'LIMEN_HOME_BUSY');
  await failStart(home,{LIMEN_HOME:path.join(home,'separate')},['--port',new URL(api.origin).port],'LIMEN_PORT_BUSY');
  await failStart(home,{DENIA_HOME:path.join(home,'data','legacy')},[],'LIMEN_HOME_CONFLICT');
  await failStart(home,{DENIA_WORKBENCH_HOME:home},[],'LIMEN_HOME_CONFLICT');
  await failStart(home,{LIMEN_MODEL_TOKEN:randomUUID()},[],'LIMEN_TOKEN_TARGET_REQUIRED');
  assert.equal((await api.ok('state')).role,null);
});

test('blank and unconfigured profiles stay useful, require a verified model and isolate temporary authentication',async t=>{
  const {open,model,calls}=await fixture(t);
  const api=await open(),role=roleName();
  for (const name of ['default','con','bad role','']) {
    await problem(api.post('create',character(name)),'LIMEN_ROLE_INVALID',400);
  }
  await problem(api.post('create',character(role,model)),'MODEL_UNTESTED');
  const state=await api.ok('create',character(role));
  assert.equal(state.model,null);
  assert.equal(state.persona,'');
  assert.deepEqual(state.memories,[]);
  await problem(api.post('create',character(role)),'ROLE_EXISTS');
  await problem(api.post('chat',turn(state,'当前版本')),'MODEL_UNCONFIGURED');
  await problem(api.post('chat',turn(state,'/profile')),'COMMAND_DENIED',400);
  const saved=await api.ok('remember',{role,text:randomUUID(),requestId:randomUUID()});
  assert.equal(saved.memories.length,1);
  for (const endpoint of ['http://example.invalid:9000/chat','http://127.0.0.1/chat','http://127.0.0.1:0/chat',model.endpoint+'?key=ignored']) {
    await problem(api.post('probe',{...model,endpoint}),'MODEL_INVALID',400);
  }
  assert.equal(calls.length,0);
  const different={...model,endpoint:model.endpoint+'/other'};
  await api.ok('probe',different);
  assert(!calls[0].authorized);
  await problem(api.post('model',{role,model}),'MODEL_UNTESTED');
  await api.ok('probe',model);
  assert(calls.at(-1).authorized);
  assert.equal(calls.at(-1).messages.length,1);
  assert.equal(calls.at(-1).messages[0].role,'user');
  assert(!JSON.stringify(calls.at(-1)).includes(saved.memories[0].text));
  assert.deepEqual((await api.ok('model',{role,model})).model,model);
  const version=turn(state,'当前版本');
  assert.equal((await api.ok('chat',version)).reply,'收到 当前版本');
  assert(calls.at(-1).authorized);
  await api.ok('model',{role,model:null});
  await problem(api.post('chat',turn(state,'你好')),'MODEL_UNCONFIGURED');
  assert.equal((await api.ok('chat',version)).reply,'收到 当前版本');
});

test('probe rejects empty, partial, HTTP, unavailable, timeout and echoed credential responses',async t=>{
  const {open,model,server}=await fixture(t);
  const api=await open();
  await api.ok('probe',model);
  for (const [name,code,status] of [
    ['invalid','MODEL_EMPTY'],['blank','MODEL_EMPTY'],['truncated','MODEL_TRUNCATED'],
    ['error','MODEL_HTTP_503'],['echo-header','MODEL_RESPONSE'],['delay','MODEL_TIMEOUT',504],
  ]) {
    await problem(api.post('probe',{...model,name}),code,status??502);
  }
  await problem(api.post('create',character(roleName(),model)),'MODEL_UNTESTED');
  server.close();
  server.closeAllConnections();
  await problem(api.post('probe',model),'MODEL_NETWORK',502);
});

test('concurrent and manual retries return a single durable receipt, even across restarts',async t=>{
  const {open,model,calls}=await fixture(t);
  const api=await open();
  await api.ok('probe',model);
  const state=await api.ok('create',character(roleName(),model));
  const request=turn(state,randomUUID());
  const [a,b]=await Promise.all([api.ok('chat',request),api.ok('chat',request)]);
  assert.deepEqual(a,b);
  assert.equal(a.reply,'收到 '+request.text);
  assert.equal(calls.length,2); // one probe, one inference
  await problem(api.post('chat',{...request,text:randomUUID()}),'DUPLICATE_EVENT');
  const failed=turn(state,'retry');
  await problem(api.post('chat',failed),'MODEL_HTTP_503',502);
  assert.equal(calls.length,3);
  await api.stop();
  const next=await open();
  assert.deepEqual(await next.ok('chat',request),a);
  assert.equal(calls.length,3);
  assert.equal((await next.ok('chat',failed)).reply,'收到 retry');
  assert.equal(calls.length,4);
  const {role}=state;
  await next.ok('settings',{role,rest:true});
  await problem(next.post('chat',turn(state,'hi')),'ROLE_RESTING');
  await next.ok('settings',{role,rest:false});
  const session=await next.ok('session',{role});
  assert.notEqual(session.session,state.session);
  await problem(next.post('chat',request),'SESSION_CHANGED');
  assert.equal(calls.length,4);
  await next.ok('chat',turn(session,'hi'));
  assert.deepEqual(calls.at(-1).messages.filter(x=>x.role!=='system'),[{role:'user',content:'hi'}]);
});

test('new, corrected, inactive and restored notes control the input to the next turn',async t=>{
  const {open,model,calls}=await fixture(t);
  const api=await open(),role=roleName();
  await api.ok('probe',model);
  const state=await api.ok('create',character(role,model));
  const original={role,text:randomUUID(),requestId:randomUUID()};
  const {memories}=await api.ok('remember',original);
  const [note]=memories;
  assert.equal(note.text,original.text);
  assert.deepEqual((await api.ok('remember',original)).memories,memories);
  await problem(api.post('remember',{...original,text:randomUUID()}),'MEMORY_REQUEST_CONFLICT');
  const check=async (value,forbidden)=>{
    await api.ok('chat',turn(state,'查阅记录'));
    const messages=calls.at(-1).messages;
    const context=messages.filter(m=>m.role==='system').map(m=>{
      try {return JSON.parse(m.content);}catch{return null;}
    }).find(d=>d?.noteIds);
    assert.deepEqual(context.noteIds,value?[note.id]:[]);
    assert.deepEqual(context.notes,value?[value]:[]);
    if (forbidden) assert(!JSON.stringify(messages).includes(forbidden));
  };
  await check(note.text);
  await api.ok('chat',turn(state,note.text));
  const change={...key(note),text:randomUUID()};
  const [changed]=(await api.ok('edit',change)).memories;
  assert.equal(changed.id,note.id);
  assert.equal(changed.source,note.source);
  await problem(api.post('edit',change),'MEMORY_STALE');
  await check(change.text,note.text);
  await api.ok('settings',{role,recall:false});
  await check(null,change.text);
  await api.ok('settings',{role,recall:true});
  const {removed}=await api.ok('remove',key(changed));
  await problem(api.post('edit',{...key(changed),text:randomUUID()}),'MEMORY_DELETED');
  await problem(api.post('remember',original),'MEMORY_DELETED');
  await check(null,change.text);
  const restored=await api.ok('undo',key(removed));
  assert.equal(restored.memories[0].id,note.id);
  await check(change.text,note.text);
  const revision=restored.personaRevision;
  const updated=await api.ok('persona',{role,revision,persona:randomUUID()});
  await problem(api.post('persona',{role,revision,persona:'old'}),'ROLE_STALE');
  await api.stop();
  const reload=await open();
  const recovered=await reload.ok('state');
  assert.deepEqual(recovered.memories,restored.memories);
  assert.equal(recovered.persona,updated.persona);
});

test('a role switch interrupts outstanding work and rejects stale writes for the old role',async t=>{
  const {open,model,server,calls}=await fixture(t);
  const api=await open(),a=roleName(),b=roleName();
  await api.ok('probe',model);
  const state=await api.ok('create',character(a,model));
  const saved=await api.ok('remember',{role:a,text:randomUUID(),requestId:randomUUID()});
  const started=once(server,'request',{signal:AbortSignal.timeout(5000)});
  const waiting=api.post('chat',turn(state,'hold'));
  await started;
  const other=await api.ok('create',character(b,model));
  await problem(waiting,'ROLE_CHANGED');
  assert.deepEqual(other.memories,[]);
  await problem(api.post('edit',{...key(saved.memories[0]),text:'stale'}),'ROLE_CHANGED');
  await api.ok('chat',turn(other,'hi'));
  assert(!JSON.stringify(calls.at(-1)).includes(saved.memories[0].text));
  const returned=await api.ok('switch',{role:a});
  assert.deepEqual(returned.memories,saved.memories);
  await api.ok('chat',turn(returned,'hi'));
  assert(!JSON.stringify(calls.at(-1)).includes('hold'));
});

test('an existing CLI profile can stay silent and only an explicit retry asks again',async t=>{
  const {home,open,model,calls}=await fixture(t);
  const role=roleName();
  const cli=fileURLToPath(new URL('../../denia/limen.mjs',import.meta.url));
  execFileSync(process.execPath,[cli,'--role',role],{
    env:cleanEnv(home),input:'/mode reserved\n/exit\n',stdio:'pipe',timeout:15000,
  });
  const api=await open();
  const initial=await api.ok('state');
  assert.deepEqual(initial.roles,[role]);
  assert.equal(initial.role,null);
  const state=await api.ok('switch',{role});
  await api.ok('probe',model);
  await api.ok('model',{role,model});
  const message=turn(state,'quiet');
  await problem(api.post('chat',message),'ROLE_SILENT');
  assert.equal(calls.length,2);
  const visible=await api.ok('chat',message);
  assert.equal(visible.reply,'收到 quiet');
  assert.deepEqual(await api.ok('chat',message),visible);
  assert.equal(calls.length,3);
});

// A single profile serializes model calls to preserve its conversation order.
// Two independent homes allow the fixture itself to finish B before A.
test('out-of-order provider answers stay with the originating role and request',async t=>{
  const {home,open,model,delayed,resume,calls}=await fixture(t);
  const other=path.join(home,'separate');
  fs.mkdirSync(other);
  const [a,b]=await Promise.all([open(),open(other)]);
  await Promise.all([a.ok('probe',model),b.ok('probe',model)]);
  const stateA=await a.ok('create',character(roleName(),model));
  const stateB=await b.ok('create',character(roleName(),model));
  const reqA=turn(stateA,'slow'),reqB=turn(stateB,'fast');
  const finished=[];
  const first=a.ok('chat',reqA).then(result=>{finished.push(result.requestId);return result;});
  try {
    await Promise.race([delayed.promise,first.then(()=>{throw Error('A finished before release');})]);
    const fast=await b.ok('chat',reqB);
    finished.push(fast.requestId);
    assert.equal(fast.role,stateB.role);
    assert.equal(fast.reply,'收到 fast');
  } finally {resume.resolve();}
  const slow=await first;
  assert.equal(slow.role,stateA.role);
  assert.equal(slow.reply,'收到 slow');
  assert.deepEqual(finished,[reqB.requestId,reqA.requestId]);
  assert.deepEqual(calls.slice(-2).map(c=>c.messages.at(-1).content),['slow','fast']);
});

test('stopping a pending reply only cancels its own turn and permits an explicit retry', async t => {
  const {open, model, calls, delayed, resume} = await fixture(t);
  const api = await open();
  await api.ok('probe', model);
  const state = await api.ok('create', character(roleName(), model));
  const request = turn(state, 'slow');
  const {role, session, requestId} = request;
  const pending = api.post('chat', request);
  await Promise.race([delayed.promise, pending.then(() => { throw Error('Turn failed before cancellation'); })]);
  const cancel = {role, session, requestId};
  await problem(api.post('cancel', {...cancel, role: roleName()}), 'ROLE_CHANGED');
  assert.deepEqual(await api.ok('cancel', {...cancel, session: 'other'}), {stopping: false});
  assert.deepEqual(await api.ok('cancel', cancel), {stopping: true});
  await problem(pending, 'CHAT_CANCELLED');
  resume.resolve();
  const result = await api.ok('chat', request);
  assert.equal(result.reply, '收到 slow');
  assert.deepEqual(await api.ok('cancel', cancel), {stopping: false});
  assert.deepEqual(await api.ok('chat', request), result);
  assert.equal(calls.length, 3); // Probe, interrupted request and one successful retry.
  assert.deepEqual(calls[2].messages.filter(m => m.role !== 'system'), [{role: 'user', content: 'slow'}]);
});

test('stopping a queued turn is immediate and cannot cancel a committed replay', async t => {
  const {open, model, calls, delayed, resume} = await fixture(t);
  const api = await open();
  await api.ok('probe', model);
  const state = await api.ok('create', character(roleName(), model));
  const saved = turn(state, 'saved');
  const receipt = await api.ok('chat', saved);
  const slow = api.post('chat', turn(state, 'slow'));
  await Promise.race([delayed.promise, slow.then(() => { throw Error('Turn failed before queuing'); })]);
  const replay = api.post('chat', saved);
  const queued = turn(state, 'queued');
  const waiting = api.post('chat', queued);
  const cancel = ({role, session, requestId}) => api.ok('cancel', {role, session, requestId});
  try {
    const committed = await cancel(saved);
    assert.deepEqual(await cancel(queued), {stopping: true});
    // The queued request must finish before the first model call is released,
    // even though the two turns normally share a serial queue.
    await Promise.race([
      problem(waiting, 'CHAT_CANCELLED'),
      slow.then(() => { throw Error('Queued cancellation waited for the running model'); })
    ]);
    assert.deepEqual(committed, {stopping: false});
  } finally {
    resume.resolve();
  }
  assert.equal((await slow).data.reply, '收到 slow');
  assert.deepEqual(await replay, {status: 200, data: receipt});
  await api.ok('state'); // Drain the queue before checking for a late call.
  assert.deepEqual(calls.map(call => call.messages.at(-1).content), ['你好', 'saved', 'slow']);
  const retry = await api.ok('chat', queued);
  assert.equal(retry.reply, '收到 queued');
  assert.equal(calls.length, 4);
});

test('a mistaken date remains a session reply, never a recalled note', async t => {
  const question = '读书会改期之前是哪一天？';
  const mistake = '读书会改期之前是周四。';
  const {open, model, calls} = await fixture(t, text => text === question ? mistake : '已收到。');

  let api = await open();
  const role = roleName();
  await api.ok('probe', model);
  let state = await api.ok('create', character(role, model));
  const [piano] = (await api.ok('remember', {role, text: '周二练琴。', requestId: randomUUID()})).memories;
  const [original] = (await api.ok('remember', {role, text: '读书会在周二。', requestId: randomUUID()})).memories;

  async function ask(text, notes, history = []) {
    const count = calls.length;
    const {reply} = await api.ok('chat', turn(state, text));
    assert.equal(calls.length, count + 1);
    const messages = calls.at(-1).messages;
    const context = messages.filter(m => m.role === 'system').map(m => {
      try { return JSON.parse(m.content); } catch { return null; }
    }).find(data => data?.noteIds);
    assert.ok(context, 'Missing note snapshot');
    assert.deepEqual(context.notes, notes.map(n => n.text));
    assert.deepEqual(context.noteIds, notes.map(n => n.id));
    assert.deepEqual(messages.filter(m => m.role !== 'system'), [...history, {role: 'user', content: text}]);
    return reply;
  }

  await ask('我把日期记下了。', [original, piano]);
  const [current] = (await api.ok('edit', {...key(original), text: '读书会在周四。'})).memories;
  assert.equal(current.id, original.id);
  assert.equal(current.revision, original.revision + 1);
  assert.equal(await ask(question, [current, piano]), mistake);
  const correctedInput = JSON.stringify(calls.at(-1).messages);
  assert(!correctedInput.includes(original.text));
  assert(!correctedInput.includes('我把日期记下了。'));
  assert(!correctedInput.includes('已收到。'));
  assert(!correctedInput.includes(mistake));

  await api.stop();
  api = await open();
  const restored = await api.ok('state');
  assert.equal(restored.session, state.session);
  assert.deepEqual(restored.memories, [current, piano]);
  await ask('刚才你怎么说的？', [current, piano], [
    {role: 'user', content: question},
    {role: 'assistant', content: mistake},
  ]);

  state = await api.ok('session', {role});
  await ask('现在的安排呢？', [current, piano]);
  assert(!JSON.stringify(calls.at(-1).messages).includes(mistake));
  await api.ok('remove', key(current));
  await ask('还记得哪些活动？', [piano]);
  assert(!JSON.stringify(calls.at(-1).messages).includes('读书会'));
});
