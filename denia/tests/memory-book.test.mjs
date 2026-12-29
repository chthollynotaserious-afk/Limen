import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';
import {rank} from '../src/addons/memory-book/search.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const id=s=>s.split(' ').at(-1);
test('private citations require review, never become system instructions and reconsolidate only after confirmed delivery',async t=>{
  const prompts=[];
  let fail=false;
  const app=await createDenia({pluginCommands:true,evolution:true,life:false,
    plugins:{'memory-book':{enabled:true,collect:true}}},()=>{if(fail)throw Error('UNCONFIRMED');},()=>{},
    {identity:{provider:'demo',self:'book',owner:'writer',groups:['public']},chat:async messages=>{
      prompts.push(messages);return '正常回复';
    }});
  t.after(()=>app.close());
  const cmd=async s=>(await app.owner.command('/book '+s,{confirm:true})).reply;
  const topic='海洋技术';
  const candidate=id(await cmd('propose tech 海洋技术内部代号月桂'));
  await app.receive(topic);
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)),/月桂/);
  assert.match(await cmd('pending'),/月桂/);
  await cmd('approve '+candidate);
  fail=true;
  await assert.rejects(app.receive(topic),/UNCONFIRMED/);
  fail=false;
  assert.equal(JSON.parse(await cmd('show '+candidate)).recallCount,undefined);
  await app.receive(topic);
  const last=prompts.at(-1);
  assert.doesNotMatch(JSON.stringify(last.filter(m=>m.role==='system')),/月桂/);
  assert.match(JSON.stringify(last.filter(m=>m.role==='user')),/月桂/);
  const record=JSON.parse(await cmd('show '+candidate));
  assert.equal(record.recallCount,1);
  assert.equal(record.text,'海洋技术内部代号月桂');
  assert.match(await cmd('why'),/lexical/);
  assert.match(await cmd('tech 海洋'),/月桂/);
  await app.receive(topic,'public-a','group:public');
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)),/月桂/);
  await cmd('tags '+candidate+' 海洋 技术');
  await cmd('pin '+candidate);
  assert.equal(app.owner.view('book').core[0].id,candidate);
  assert.match(await cmd('chapters'),/技术/);
  await cmd('edit '+candidate+' 星月');
  assert.doesNotMatch(await cmd('list'),/月桂/);
  await app.receive('请记住 会议资料在茶几旁');
  assert.match(await cmd('pending'),/会议资料/);
  await cmd('remove '+candidate);
  assert.equal(app.owner.view('book').total,0);
  await app.receive('/forget');
  assert.deepEqual(app.owner.view('book').pending,[]);
});
test('optional local embeddings match synonyms, honor indexes, fall back on timeout and invalidate on edit and erasure',async t=>{
  let mode;
  const api=await localServer(t,({data},res)=>{
    if(mode==='timeout') return;
    return {data:data.input.map((s,i)=>({index:mode==='invalid'?1:i,embedding:/海风|滨海/.test(s)?[1,0]:[0,1]})).reverse()};
  });
  const cfg={pluginCommands:true,plugins:{'memory-book':{enabled:true,
    embedding:{endpoint:api.base+'/v1/embeddings',model:'private',timeoutMs:180}}}};
  const app=await createDenia(cfg,()=>{},()=>{},{identity:{provider:'demo',owner:'writer',self:'book'}});
  t.after(()=>app.close());
  const cmd=async s=>(await app.owner.command('/book '+s,{confirm:true})).reply;
  const a=id(await cmd('add fact 喜欢清晨的海风'));
  await cmd('add fact 喜欢樱桃');
  await cmd('propose fact 待审核的苹果');
  assert.equal(api.calls.length,0);
  mode='invalid';assert.match(await cmd('index'),/未完成/);
  mode='ok';assert.match(await cmd('index'),/更新 2 条/);
  assert.doesNotMatch(JSON.stringify(api.calls.map(c=>c.data)),/待审核/);
  const found=await cmd('search 滨海');
  assert.match(found,/海风/);assert.doesNotMatch(found,/樱桃/);
  mode='timeout';
  assert.match(await cmd('search 海风'),/关键词检索[\s\S]+海风/);
  mode='ok';await cmd('edit '+a+' 独立测试');
  assert.doesNotMatch(await cmd('search 滨海'),/海风|独立测试/);
  assert.match(await cmd('clear wrong'),/无效/);
  await cmd('clear '+id(await cmd('clear')));
  assert.equal(app.owner.view('book').total,0);
});
test('mood or a pinned memory never creates a standalone search hit',()=>{
  assert.deepEqual(rank([{id:'x',pinned:true,createdAt:'2021',text:'舒服',tags:['温暖']}],
    '航班',{now:Date.now(),mood:{valence:1,arousal:0}}),[]);
});
