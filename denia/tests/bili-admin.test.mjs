import {test,after} from 'node:test';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';

const root=temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const {openEndpoints}=await import('../src/channels/endpoints.mjs');

test('private Bili operations obey consent, public account, approved groups, baseline and no replay on uncertain sends',async t=>{
  const token=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  t.after(()=>delete process.env.DENIA_ADMIN_TOKEN);
  const entry=(id,text,mid=188)=>({id_str:String(id),modules:{module_author:{mid},module_dynamic:{desc:{text}}}});
  let items=[entry(1,'白桦树叶落在远处的山麓草地上')],fail=false;
  const {base,calls}=await localServer(t,({url})=>{
    if (url.startsWith('/x/web-interface/view?')) return {code:0,data:{title:'远山的植被',bvid:'BV0123456789'}};
    if (!url.endsWith('space?host_mid=188')) return {code:-1};
    return {code:0,data:{items}};
  });
  const identity={provider:'fixture',self:'bot',owner:'user',groups:['33445']};
  const sent=[];
  const creator={mid:'188',gateway:{endpoint:base}};
  const cfg={adminPort:0,background:true,pluginCommands:true,plugins:{bili:{enabled:true,creator,
    memory:{enabled:true},dynamics:{groups:['33445','77777','33445']},
    autoShare:true,share:{times:[new Date(Date.now()+3600000).toTimeString().slice(0,5)],groups:['33445','77777'],gapMs:0}}}};
  const open=async()=>{
    const core=await createDenia(cfg,(key,text)=>{sent.push({key,text});if (fail) throw Error('unknown');},()=>{},{identity});
    const admin=await openEndpoints(core,cfg);
    const origin='http://127.0.0.1:'+admin.ports.admin;
    async function call(route,confirm=true) {
      const hit=route.startsWith('prompt')||route==='status';
      const r=await fetch(origin+'/api/bili/'+route,{method:hit?'GET':'POST',
        headers:{authorization:'Bearer '+token,origin,'content-type':'application/json'},
        body:hit?undefined:JSON.stringify({confirm})});
      return {http:r.status,...await r.json()};
    }
    return {core,call,close:async()=>{await admin.close();await core.close();}};
  };
  let app=await open();
  t.after(()=>app.close());
  assert.equal((await app.call('memory/refresh',false)).http,428);
  assert.equal((await app.call('memory/refresh')).http,403);
  assert.equal((await app.call('dynamics/poll')).http,400);
  assert.equal((await app.call('share-now')).http,400);
  assert.equal(calls.length,0);
  await app.close();
  fs.mkdirSync(path.join(root,'bili'),{recursive:true});
  fs.writeFileSync(path.join(root,'bili','favorites.json'),JSON.stringify({items:[
    {bv:'BV0123456789',reason:'这些树木的叶子长得像星星一样，等到秋天再来一次肯定很有意思。',at:new Date().toISOString()}]}));
  creator.readPublic=true;
  app=await open();
  const refresh=await app.call('memory/refresh');
  assert.equal(refresh.stats?.stale,false,JSON.stringify(refresh));
  assert.equal(refresh.stats.dynamics,1);
  assert.ok(refresh.stats.shareable>0);
  const preview=await app.call('prompt-preview?text='+encodeURIComponent('白桦树'));
  assert.equal(preview.text,'白桦树');
  assert.ok(preview.briefChars>0);
  assert.equal((await app.call('dynamics/poll')).result.baseline,true);
  assert.equal(sent.length,0);
  items.unshift(entry(2,'公开的水杉林'),entry(2,'公开的水杉林'),entry(3,'外人发的',177),entry(4,'[CQ:at,qq=all]'));
  const result=await app.call('dynamics/poll');
  assert.equal(result.result?.sent,1,JSON.stringify(result));
  assert.match(sent[0].text,/公开的水杉林/);
  assert.equal((await app.call('share-now')).result.sent,1);
  assert.equal(sent.length,2);
  assert.match(sent[1].text,/远山的植被/);
  assert.doesNotMatch(sent[1].text,/星星|秋天/);
  assert.equal((await app.call('share-now')).ok,false);
  fail=true;
  items.unshift(entry(5,'不明回执'));
  const partial=(await app.call('dynamics/poll')).result;
  assert.equal(partial.sent,0);
  assert.equal(partial.unknown,1);
  assert.equal(sent.length,3);
  assert.ok(sent.every(s=>s.key==='group:33445'));
  await app.close();
  fail=false;
  app=await open();
  assert.equal((await app.call('dynamics/poll')).result.sent,0);
  assert.equal(sent.length,3);
  assert.ok(calls.every(c=>!c.headers.cookie&&!c.headers.authorization));
  await app.core.host.disable('bili');
  assert.equal((await app.call('dynamics/poll')).http,404);
});
