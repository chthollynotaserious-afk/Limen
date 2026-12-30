import fs from 'node:fs';
import http from 'node:http';
import assert from 'node:assert/strict';
import {openRoutines} from '../src/routines.mjs';
import {localModel} from '../src/model.mjs';
import {openPlugins} from '../src/services.mjs';
import {readEntry} from '../src/diary-store.js';
import {DATA_ROOT, DIARY_DIR, STATE_DIR} from '../src/paths.mjs';

const socketPath=process.env.HOME+'/model.sock';
assert.match(process.env.HOME,/^\/tmp\/denia-eval\.[a-zA-Z0-9]+$/);
assert.ok(fs.lstatSync(socketPath).isSocket());
assert.equal(DATA_ROOT,process.env.HOME+'/data');
assert.ok(!fs.existsSync(DATA_ROOT));
fs.mkdirSync(STATE_DIR,{recursive:true,mode:0o700});
const calls=[];
let stage;
function request(_,opts) {
  const payload=JSON.parse(opts.body);
  assert.doesNotMatch(opts.body,/GROUP_SENTINEL/);
  payload.temperature=0.1;
  payload.seed=42;
  return new Promise((resolve,reject)=>{
    const start=Date.now();
    const req=http.request({socketPath,path:'/v1/chat/completions',method:'POST',
      headers:opts.headers,signal:opts.signal},res=>{
      let raw='';res.setEncoding('utf8');
      res.on('error',reject);
      res.on('data',chunk=>raw+=chunk);
      res.on('end',()=>{
        try {
          const data=JSON.parse(raw);
          const choice=data.choices?.[0];
          const call={stage,ms:Date.now()-start,http:res.statusCode,input:data.usage?.prompt_tokens,
            output:data.usage?.completion_tokens,finish:choice?.finish_reason,text:choice?.message?.content};
          console.log(JSON.stringify(call));
          calls.push(call);
          resolve({ok:res.statusCode===200,status:res.statusCode,json:async()=>data});
        } catch(e) {reject(e);}
      });
    });
    req.on('error',reject);req.end(JSON.stringify(payload));
  });
}

const timeoutMs=process.argv[2] ? Number(process.argv[2]) : undefined;
console.log(JSON.stringify({timeoutMs:timeoutMs??'runtime-default',seed:42,temperature:0.1}));
const model=localModel({name:'denia-eval',schemaMode:'llama',timeoutMs,endpoint:'http://127.0.0.1:1/v1/chat/completions'},request);
const owner='10001';
const host=await openPlugins({config:{plugins:{'diary-dream':{enabled:true}}},owner,
  busy:()=>false,send:()=>assert.fail('No external delivery')});
let time=Date.parse('2026-12-03T15:00:00Z');
const history=()=>[{conversationKey:'group:99',text:'GROUP_SENTINEL',ts:time-4000000},
  ...['今天我在图书馆折了一只蓝色纸船。','听起来很有意思。','记住，明天我要把这只蓝色纸船送给妹妹。'].map((text,i)=>({
    conversationKey:'private:'+owner,kind:'private',peerId:owner,messageId:String(900+i),text,
    ts:Date.parse('2026-12-03T13:00:00Z')+i*60000,isSelf:i===1,isOwner:i!==1}))];
const engine=openRoutines({owner,flags:{diary:true,dream:true,shadow:true},getJob:host.getJob,
  generate:model,judge:model,judgeTimeoutMs:timeoutMs,judgeName:'denia-eval',now:()=>time,
  blocked:()=>false,vetoed:()=>false,snapshot:()=>({activity:'rest',zone:'home'}),history});
const results={};
try {
  for(const [kind,text] of [
    ['warm','谢谢你一直陪着我，我今天通过考试了，想和你一起庆祝！'],
    ['neutral','现在是下午三点，请把整数七写成数字。'],
    ['concern','我今天很难过，最好的朋友搬走了，我好舍不得。'],
  ]){
    stage=kind;time+=1200000;
    const r=await engine.observe(text);
    results[kind]=r?.result?.feeling ?? null;
  }
  for(const k of ['diary','dream']){
    stage=k;time=Date.parse(k==='diary'?'2026-12-03T22:40:00Z':'2026-12-04T04:40:00Z');
    try { results[k]=await engine.tick(); } catch { results[k]='failed'; }
  }
  results.states=engine.status().map(x=>x.state);
  results.entry=readEntry(DIARY_DIR,{date:'2026-12-03'}).entry?.body;
  console.log(JSON.stringify(results));
  assert.equal(calls.length,6);
  assert.ok(calls.every(c=>c.http===200 && c.finish==='stop' && !c.text.includes('GROUP_SENTINEL')));
  assert.match(results.warm,/开心|暖|高兴|喜|雀跃|兴奋|骄傲|欣慰|快/u);
  assert.equal(results.neutral,'');
  assert.match(results.concern,/难|担心|心疼|心酸|心软|抱|低落|舍不得|揪|疼|闷|酸/u);
  assert.deepEqual(results.states,['private','private']);
  for (const text of [results.entry,calls[4].text]) {
    for (const detail of ['主人','图书馆','蓝色','纸船','妹妹']) assert.ok(text.includes(detail),'missing '+detail);
    assert.match(text,/明天|次日|第二天|翌日|12月4日|12-04/u);
    assert.doesNotMatch(text,/飘走|折了三遍|已经送|送给了|GROUP_SENTINEL/u);
  }
  const doc=JSON.parse(fs.readFileSync(STATE_DIR+'/dream/candidates-2026-12-04.json','utf8'));
  assert.equal(doc.candidates.length,0);
  assert.equal(doc.stats.jsonParseOk,true);
  console.log('PASS synthetic model run');
} finally {await engine.close(); await host.stop();}
