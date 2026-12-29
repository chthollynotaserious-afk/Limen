import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('private diary, two-stage dream, scoped preview, shadow isolation and restart',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'denia-routines-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  process.env.DENIA_HOME=root;
  const file=(...p)=>path.join(root,...p);
  fs.mkdirSync(file('state'));
  const {nightTasks}=await import('../src/plugins/diary-dream/night.mjs');
  const jobs=nightTasks();
  const {openRoutines}=await import('../src/routines.mjs');
  const {listEntries}=await import('../src/diary-store.js');
  let at=Date.parse('2026-12-03T14:30Z'), quiet=true, interrupt=false, busy=false, bad=false;
  const previews=[],requests=[];
  const opts={getJob:k=>jobs.get(k),owner:'10001',flags:{diary:true,dream:true,social:true,shadow:true},
    now:()=>at, blocked:()=>busy,vetoed:()=>false,judgeName:'fixture',
    history:()=>[{conversationKey:'group:99',text:'GROUP_SENTINEL',ts:at-4000000},
      {conversationKey:'private:10001',peerId:'10001',kind:'private',isOwner:true,ts:at-4000000,
        messageId:'x',text:quiet?'不要打扰我':'今天在家画了一朵小花'}],
    snapshot:()=>({activity:'rest'}),preview:(...args)=>previews.push(args),
    judge:async()=>bad?'{}':'{"touched":true,"feeling":"SHADOW_ONLY","reason":"温暖","mood":"keep","carry":false}',
    generate:async messages=>{
      requests.push(JSON.stringify(messages));
      if (interrupt) busy=true;
      return ['今天在画什么呢？','{"notes":["主人今天在家画了一朵小花。"]}','梦见了花。','{"candidates":[]}','这句话不会投递。'][requests.length-1];
    }};
  let engine=openRoutines(opts);
  try {
    assert.equal(await engine.tick(),undefined);
    assert.equal(requests.length,0);
    quiet=false;
    assert.ok((await engine.observe('今天你真棒')).ran);
    assert.equal((await engine.observe('再试')).skipped,'conv-gap');
    fs.writeFileSync(file('state','emotion-a-shadow.off'),'');
    assert.equal((await engine.observe('再试')).skipped,'kill-switch');
    fs.unlinkSync(file('state','emotion-a-shadow.off'));
    await Promise.all([engine.tick(),engine.tick()]);
    assert.deepEqual(previews,[['private:10001','今天在画什么呢？']]);
    assert.equal(engine.drafts().length,1);
    assert.equal(engine.enable(true),false);
    assert.doesNotMatch(requests[0],/小花/);
    at=Date.parse('2026-12-03T22:40Z');
    assert.equal(await engine.tick(),'diary');
    assert.equal(listEntries(file('diary')).count,1);
    assert.equal(listEntries(file('diary')).entries[0].date,'2026-12-03');
    await engine.close();
    engine=openRoutines(opts);
    await engine.tick();
    assert.equal(requests.length,2);
    at=Date.parse('2026-12-04T04:45Z');
    assert.equal(await engine.tick(),'dream');
    assert.equal(requests.length,4);
    assert.match(requests[2],/小花/);
    assert.doesNotMatch(requests[3],/"x"|\[id:x\]/);
    assert.doesNotMatch(requests.join(''),/GROUP_SENTINEL|SHADOW_ONLY/);
    assert.ok(fs.existsSync(file('workspace','notes','dream','2026-12-04.md')));
    assert.ok(fs.existsSync(file('state','dream','candidates-2026-12-04.json')));
    at=Date.parse('2026-12-04T15:00Z');
    interrupt=true;
    await engine.tick();
    assert.equal(previews.length,1);
    assert.ok(engine.status().some(row=>row.state==='cancelled'));
    bad=true;
    assert.equal((await engine.observe('再试')).error,'model-failed');
    assert.ok(!fs.existsSync(file('state','emotion-state.json')));
    await engine.close();
    interrupt=busy=false;
    const deliveries=[];
    const enabled={...opts,flags:{social:true,ownerDelivery:true},generate:async()=> '一起画画吗？',
      deliver:async(key,body)=>{ deliveries.push(key); throw new Error('unknown confirmation'); }};
    engine=openRoutines(enabled);
    at+=86400000;
    assert.equal(engine.enable(true),true);
    await engine.tick();
    assert.ok(engine.status().some(row=>row.state==='unknown'));
    await engine.close();
    engine=openRoutines(enabled);
    await engine.tick();
    assert.deepEqual(deliveries,['private:10001']);
    at+=86400000;
    await engine.tick();
    assert.equal(deliveries.length,1);
    assert.equal(engine.drafts().length,2);
    await engine.close();
    let calls=0;
    const server=createServer(async(req,res)=>{
      let body='';
      for await(const part of req) body+=part;
      const msg=JSON.parse(body);
      assert.equal(msg.model,'offline-judge');
      assert.equal(msg.max_tokens,300);
      assert.deepEqual(msg.response_format,{type:'json_object'});
      assert.equal(msg.messages.length,1);
      calls++;
      res.end(JSON.stringify({choices:[{message:{content:'{"touched":false}'}}]}));
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    try {
      const { localModel }=await import('../src/model.mjs');
      const judge=localModel({endpoint:'http://127.0.0.1:'+server.address().port+'/v1/chat/completions',name:'offline-judge'});
      engine=openRoutines({...opts,judge,judgeName:'offline-judge'});
      assert.ok((await engine.observe('我回来了')).ran);
      assert.equal(calls,1);
    } finally { server.closeAllConnections(); server.close(); }
  } finally { await engine.close(); }
});
