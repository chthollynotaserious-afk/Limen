import test from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';

test('group and private first-choice model shares survive restart, stay scoped and use only authorized guest providers',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  let unavailable=false;
  const primary=await localServer(t,({url},res)=>{
    if (unavailable && url==='/first') {res.writeHead(503);res.end();return;}
    return {choices:[{message:{content:url==='/first'?'甲':'主人'}}]};
  });
  const secondary=await localServer(t,()=>({choices:[{message:{content:'乙'}}]}));
  const routing={providers:[{id:'secret',name:'personal',endpoint:primary.base+'/owner'},
    {id:'a',name:'first',endpoint:primary.base+'/first'},{id:'b',name:'second',endpoint:secondary.base+'/second'}],
    routes:{owner:['secret'],guest:['a','b']},cooldownMs:0};
  const identity={provider:'memorytest',owner:'localuser',self:'bot',groups:['12345','club'],peers:['12345','friend']};
  const replies=[];
  const open=()=>createDenia({routing},(key,text)=>replies.push([key,text]),()=>{},{identity});
  let app=await open();
  t.after(()=>app.close());
  const run=async text=>(await app.owner.command(text,{confirm:true})).reply;
  const status=async()=>(await app.owner.command('/weight')).reply;
  const inspect=()=>app.reads['/api/providers/status']().routing;
  await assert.rejects(app.owner.command('/weight group 60%'),/CONFIRM_REQUIRED/);
  for(const s of ['group 200','group 0:0','group 50 a a','private 50 a secret','owner 70','12346 75',
    'private:localuser 5:5','private:other 25','group 50 b a extra','group -1','private 10 a'])
    assert.doesNotMatch(await run('/weight '+s),/已设置/,s);
  assert.match(await run('/模型权重 全局 100%'),/已设置/);
  assert.match(await run('/weight 12345 3:7'),/a 30%/);
  assert.match(await run('/权重 私聊 12345 关闭'),/b 100%/);
  assert.match(await status(),/private:12345/);
  assert(!JSON.stringify(inspect()).includes('12345'));
  let seq=0;
  const ask=async key=>{
    const n=replies.length;
    await app.receive('请打招呼','sample-'+seq++,key);
    assert.equal(replies.length,n+1);
    assert.equal(replies.at(-1)[0],key);
    return replies.at(-1)[1];
  };
  const samples=[];
  for (let i=0;i<10;i++) {
    if (i===4) {await app.close();app=await open();}
    samples.push(await ask('group:12345'));
  }
  assert.equal(samples.filter(x=>x==='甲').length,3);
  assert.equal(samples.filter(x=>x==='乙').length,7);
  assert.equal(await ask('group:club'),'甲');
  assert.equal(await ask('private:12345'),'乙');
  assert.equal(await ask('private:friend'),'甲');
  assert.equal(await app.respond('本人'),'主人');
  assert.deepEqual(primary.calls.filter(c=>c.url==='/owner').map(c=>c.data.model),['personal']);
  for(const call of [...primary.calls,...secondary.calls]) assert(!JSON.stringify(call.data).includes('12345'));
  await run('/weight group:12345 reset');
  assert.equal(await ask('group:12345'),'甲');
  await run('/weight group:12345 100 b a');
  assert.equal(await ask('group:12345'),'乙');
  unavailable=true;
  const n=secondary.calls.length;
  await assert.rejects(ask('group:club'));
  assert.equal(secondary.calls.length,n,'0 percent means excluded even on fallback');
  assert.match(await run('/比例 group:club 90 a b'),/已设置/);
  assert.equal(await ask('group:club'),'乙');
  unavailable=false;
  await app.close();
  identity.groups=['club'];
  app=await open();
  assert.doesNotMatch(await status(),/group:12345/);
  assert.match(await status(),/private:12345/);
  await app.close();
  routing.providers[1].name='new';
  app=await open();
  assert.match(await status(),/默认顺序/);
  await run('/weight private 50');
  assert.match(await status(),/50%/);
  await run('/forget');
  assert.match(await status(),/默认顺序/);
});
