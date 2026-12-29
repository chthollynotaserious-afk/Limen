import assert from 'node:assert/strict';
import test,{after} from 'node:test';
import {temporaryHome,localServer} from './fixture.mjs';
temporaryHome({after});
const {sharePublic}=await import("../src/plugins/bili/author.mjs");

test('scheduled group shares use one public video link, no owner prompt and no duplicate slot',async()=>{
  let saved;
  const sent=[];
  const send=sharePublic({sendToQQ:(key,s)=>sent.push(s),isBgWatchDisabled:()=>false},{
    config:{autoShare:true,network:true,share:{groups:['12345']}},
    now:Date.now,state:{readJson:()=>saved,writeJsonAtomic:(_,v)=>{saved=v;}},
  });
  const args=['group:12345','hidden_prompt',{slotKey:'day',card:{title:'测试视频',bvid:'BV0123456789'}}];
  await send(...args);
  await assert.rejects(send(...args),/RESERVED/);
  assert.equal(sent.length,1);
  assert.doesNotMatch(sent[0],/hidden_prompt/);
  assert.match(sent[0],/bilibili.com\/video\/BV0123456789/);
});

test('creator verifies account, scopes comments to own videos and confirms content once',async t=>{
  const {createDenia}=await import('../src/core.mjs');
  let me=17,text='好喜欢这个视频';
  const {base,calls}=await localServer(t,({url})=>{
    const route=url.split('?')[0];
    const data={
      '/x/web-interface/nav':{mid:me,isLogin:true},
      '/x/space/arc/search':{list:{vlist:[{aid:24,mid:17,title:'雨天'}]}},
      '/x/v2/reply':{replies:[{mid:8,rpid:91,content:{message:text}},{mid:9,rpid:92,content:{message:'天气不错'}}]},
      '/x/space/article':{articles:[{id:32,author:{mid:17},title:'专栏随笔'},{id:33,author:{mid:19},title:'外来稿件'}]},
      '/x/v2/reply/action':null,
      '/x/v2/reply/add':{rpid:94},
      '/x/dynamic/feed/create/dyn':{dyn_id_str:'445'},
    }[route];
    return {code:0,data};
  });
  const creator={mid:'17',gateway:{endpoint:base},publish:true,comments:true,likes:true};
  const sent=[];
  const app=await createDenia({pluginCommands:true,plugins:{bili:{enabled:true,creator}}},
    (_,s)=>sent.push(s),undefined,{chat:async()=> '谢谢你！'});
  t.after(()=>app.close());
  const ask=async s=>{await app.receive('/bili '+s);return sent.at(-1);};
  const code=s=>s.match(/confirm ([a-f0-9]{12})/)[1];
  assert.match(await ask('videos'),/雨天/);
  assert.match(await ask('reply 24 91 喜欢就好'),/请先查询/);
  assert.match(await ask('comments 99'),/未能/);
  assert.match(await ask('comments 24'),/好喜欢/);
  assert.equal(await ask('articles'),'32 专栏随笔');
  const pending=await ask('suggest 24 91');
  assert.match(pending,/谢谢你/);
  assert.equal(calls.filter(c=>c.method==='POST').length,0);
  const confirm='confirm '+code(pending);
  assert.match(await ask(confirm),/已受理/);
  assert.match(calls.at(-1).headers['content-type'],/x-www-form-urlencoded/);
  assert.equal(new URLSearchParams(calls.at(-1).raw.toString()).get('parent'),'91');
  assert.match(await ask(confirm),/无效/);
  const post=await ask('post 今天晴朗');
  assert.match(await ask('confirm '+code(post)),/已受理/);
  assert.equal(calls.at(-1).data.dyn_req.content.contents[0].raw_text,'今天晴朗');
  const like=await ask('like 24 91');
  assert.match(like,/好喜欢/);
  assert.match(await ask('confirm '+code(like)),/已受理/);
  assert.equal(new URLSearchParams(calls.at(-1).raw.toString()).get('rpid'),'91');
  assert.match(await ask('like 24 91'),/已经尝试/);
  me=99;
  assert.match(await ask('confirm '+code(await ask('post 不应发送'))),/结果未知/);
  assert.equal(calls.filter(c=>c.method==='POST').length,3);
  const records=app.owner.view('cross-events');
  assert.deepEqual(records.map(r=>r.kind),['like','publish','reply']);
  assert.doesNotMatch(JSON.stringify(records),/不应发送|今天晴朗|谢谢你/);
});
