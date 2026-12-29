import fs from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {temporaryHome,localServer} from './fixture.mjs';
import {fullProfile} from './full-profile.mjs';

const map=JSON.parse(fs.readFileSync(new URL('./contracts/route-map.json',import.meta.url),'utf8'));
test('historical management paths match reachable read routes, permission gates and refused legacy entry points',
  {timeout:45000},async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {openEndpoints}=await import('../src/channels/endpoints.mjs');
  const {base,calls}=await localServer(t,()=>({ok:true}));
  const config=fullProfile(base);
  config.adminPort=0;
  config.plugins.affect.capture=true;
  config.plugins.voice.packs=[{id:'fixture',name:'本机模拟',provider:{endpoint:base+'/tts'}}];
  const auth=process.env.DENIA_ADMIN_TOKEN=randomUUID();
  t.after(()=>delete process.env.DENIA_ADMIN_TOKEN);
  const app=await createDenia(config,()=>assert.fail('unexpected delivery'),undefined,{chat:async()=>'本地模型',
    channel:()=>({status:()=>({connected:false})})});
  const api=await openEndpoints(app,config);
  t.after(async()=>{await api.close();await app.close();});
  const origin='http://127.0.0.1:'+api.ports.admin;
  const errors=[];
  async function probe(path,expected,method='GET',token=auth,body={}) {
    const response=await fetch(origin+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:method==='POST'?JSON.stringify(body):undefined});
    const text=await response.text();
    assert.ok(!text.includes(auth));
    if (response.status!==expected) errors.push([path,method,response.status,expected,text.slice(0,95)]);
    if (expected===200&&response.status===200) {
      const result=JSON.parse(text);
      assert.notEqual(result?.ok,false,path);
      return result;
    }
  }
  const packs='/api/voice/packs/';
  const install={confirm:true,params:{id:'fixture'}};
  await probe(packs+'install',200,'POST',auth,install);
  await probe(packs+'cloud-config?id=fixture&id=other',400);
  await probe(packs+'cloud-config?id=fixture&extra=true',400);
  await probe(packs+'cloud-config',200,'POST',auth,{confirm:true,params:{id:'fixture',dailyChars:16}});
  assert.equal((await probe(packs+'cloud-config?id=fixture',200))?.dailyChars,16);
  await probe(packs+'activate',200,'POST',auth,install);
  assert.equal((await probe(packs+'cloud-config',200))?.id,'fixture');
  const denied=randomUUID();
  for (const [path,kind,entry] of map) {
    await probe(path,403,'GET',denied);
    await probe(path,kind==='TWO-STEP'?403:kind.includes('GET')?200:404);
    if (kind.includes('POST')) {
      await probe(path,403,'POST',denied);
      await probe(path,428,'POST');
    } else if (kind==='TWO-STEP') await probe(path,403,'POST');
    else await probe(path,404,'POST',auth,{confirm:true});
    if (kind==='VIEW') assert.notEqual(app.owner.view(entry),undefined,entry);
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(calls,[]);
  t.diagnostic(map.length+' historical paths tested on the private listener, with no delivery or provider requests');
});
