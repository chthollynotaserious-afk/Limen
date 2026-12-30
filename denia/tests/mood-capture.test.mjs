import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {temporaryHome} from './fixture.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const {openEndpoints}=await import('../src/channels/endpoints.mjs');

test('synthetic prompt capture requires admin confirmation and never addresses a real conversation',async t=>{
  const cfg={adminPort:0,pluginCommands:true,evolution:true,plugins:{affect:{enabled:true,capture:true}}};
  const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  t.after(()=>delete process.env.DENIA_ADMIN_TOKEN);
  const sends=[],messages=[];
  const core=await createDenia(cfg,(_,text)=>sends.push(text),()=>{},{chat:async input=>{messages.push(input);return '嗯';}});
  t.after(()=>core.close());
  const api=await openEndpoints(core,cfg);
  t.after(()=>api.close());
  const origin='http://127.0.0.1:'+api.ports.admin;
  async function ask(params,auth=token) {
    const res=await fetch(origin+'/api/socialV2/capture/'+(params?'inbound':'prompt'),{
      method:params?'POST':'GET',headers:{authorization:'Bearer '+auth,origin,'content-type':'application/json'},body:JSON.stringify(params)});
    return {status:res.status,...await res.json()};
  }
  const send=(text,round,other)=>ask({text,round,confirm:true,...other});
  assert.equal((await ask(undefined,'wrong')).status,403);
  assert.equal((await ask({text:'问候'})).status,428);
  assert.equal((await ask()).data.round,undefined);
  const initial=core.owner.view('affect').events;
  for(const [text,n,other] of [['/forget',1],['密码是12345',2],['问候',-1],['问候',0,{key:'private:me'}]]) {
    assert.equal((await send(text,n,other)).status,400);
  }
  for(let i=0;i<8;i++) {
    const {data,code}=await send('抱抱这颗星星'+i,i);
    assert.equal(data?.round,i,code);
    assert.equal(data.key,'fixture:emotion');
    assert.equal(data.hash,createHash('sha256').update(data.text).digest('hex'));
    assert.equal(data.text.length,data.chars);
    assert.equal(data.reply,'');
    if (i===0) assert.equal(data.tone,'');
  }
  const last=(await ask()).data;
  assert.match(last.tone,/亲近/);
  assert.match(last.text,/星星2/);
  assert.doesNotMatch(last.text,/星星1/);
  assert.equal((await send('重复',7)).status,409);
  assert.equal((await ask()).data.hash,last.hash);
  assert.equal(messages.length+sends.length,0);
  assert.deepEqual(core.owner.view('affect').events,initial);
  assert.equal((await ask({confirm:true,params:{reset:true}})).data.round,undefined);
  await send('无记录模拟来信',1);
  await core.receive('测试正常消息');
  assert.doesNotMatch(JSON.stringify(messages),/星星|无记录模拟来信/);
  await core.receive('/forget');
  assert.equal((await ask()).data.round,undefined);
  await send('无记录模拟来信',1);
  await core.host.disable('affect');
  assert.equal((await ask()).status,404);
  await core.host.enable('affect');
  assert.equal((await ask()).data.round,undefined);
});

test('model replies opt in independently, exclude real owner history and discard aborted rounds',async t=>{
  const calls=[],controller=new AbortController();
  const app=await createDenia({pluginCommands:true,persona:'主人隐藏资料',plugins:{affect:{enabled:true,capture:true,captureReplies:true}}},
    ()=>{},()=>{},{chat:async(input,opts)=>{
      calls.push({input,opts});
      if (input[1].content.includes('取消模拟')) controller.abort();
      return '模拟回答';
    }});
  t.after(()=>app.close());
  await app.receive('主人正在看一本书');
  const submit=(text,signal)=>app.owner.change('capture',{text},signal);
  const value=await submit('想你了');
  assert.equal(value.reply,'模拟回答');
  assert.equal(calls.at(-1).opts.purpose,'background');
  assert.equal(calls.at(-1).input.map(r=>r.content).join('\n'),value.text);
  assert.doesNotMatch(value.text,/主人隐藏资料|主人正在看一本书/);
  await assert.rejects(submit('取消模拟',controller.signal));
  assert.deepEqual(app.owner.view('capture'),value);
  assert.doesNotMatch((await submit('再见')).text,/取消模拟/);
});

test('reply setting alone does not enable synthetic input',async t=>{
  const app=await createDenia({pluginCommands:true,plugins:{affect:{enabled:true,captureReplies:true}}},()=>{});
  t.after(()=>app.close());
  assert.throws(()=>app.owner.view('capture'),/UNKNOWN_VIEW/);
  await assert.rejects(app.owner.change('capture',{text:'样本'}),/UNKNOWN_VIEW/);
});
