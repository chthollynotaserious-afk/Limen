import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {crc32,deflateSync} from 'node:zlib';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';
import {processVisualJob} from '../scripts/visual-worker.mjs';

// Solid-colour PNG protocol fixture, no renderer dependency.
function fixture(width=256,height=256) {
  const ihdr=Buffer.alloc(13);
  ihdr.writeUInt32BE(width);ihdr.writeUInt32BE(height,4);ihdr[8]=8;
  const chunk=(type,data=Buffer.alloc(0))=>{
    const encoded=Buffer.alloc(12+data.length);
    encoded.writeUInt32BE(data.length);encoded.write(type,4);
    data.copy(encoded,8);encoded.writeUInt32BE(crc32(encoded.subarray(4,-4)),encoded.length-4);
    return encoded;
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ihdr),
    chunk('IDAT',deflateSync(Buffer.alloc((width+1)*height))),chunk('IEND')]).toString('base64');
}

test('visual worker is separate, sees one approved task, and cannot redeliver expired or cancelled claims',async t=>{
  temporaryHome(t);
  const token=process.env.DENIA_VISUAL_TOKEN=randomUUID();
  const {createDenia}=await import('../src/core.mjs');
  const sent=[];
  const config={pluginCommands:true,plugins:{selfie:{enabled:true,leaseTtlMs:5000,
    generation:{protocol:'worker',workerPort:0,width:256,height:256,dailyLimit:10}}}};
  const open=()=>createDenia(config,(_,s)=>sent.push(s));
  process.env.DENIA_ADMIN_TOKEN=token;
  await assert.rejects(open(),/startup failed/);
  delete process.env.DENIA_ADMIN_TOKEN;
  let app=await open();
  t.after(async()=>{await app.close();delete process.env.DENIA_VISUAL_TOKEN;});
  const port=()=>app.host.listeners().selfie;
  const invoke=async(action,data={},key=token)=>{
    const res=await fetch('http://127.0.0.1:'+port()+'/v1/visual/'+action,{method:'POST',
      headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(data)});
    return {status:res.status,...await res.json()};
  };
  const ask=async q=>{await app.receive(q);return sent.at(-1);};
  const preview=async()=> (await ask('/selfie 窗外下着雨')).match(/confirm ([a-f0-9]{12})/)[1];
  const submit=async(id)=>{assert.match(await ask('/selfie confirm '+id),/已提交/);return id;};
  const connect=async()=> (await invoke('connect',{worker:'studio'})).lease;
  const id=await preview();
  assert.equal((await invoke('connect',{worker:'studio'},'wrong')).ok,false);
  assert.equal((await invoke('album')).status,404);
  const lease=await connect();
  assert.ok(lease);
  assert.equal((await invoke('connect',{worker:'second'})).status,409);
  assert.equal((await invoke('claim',{lease})).job,null);
  await submit(id);
  const {job}=await invoke('claim',{lease});
  assert.match(job.prompt,/窗外下着雨/);
  assert.deepEqual(Object.keys(job).sort(),['deadline','height','id','model','prompt','steps','width']);
  assert.equal((await invoke('claim',{lease})).status,409);
  assert.equal((await invoke('heartbeat',{lease})).active,id);
  assert.equal((await invoke('complete',{lease,id,bytes:fixture(257)})).status,409);
  assert.equal((await invoke('complete',{lease,id,bytes:fixture()})).state,'done');
  assert.equal((await invoke('complete',{lease,id,bytes:fixture()})).status,409);
  assert.equal(app.owner.view('image',{id}).bytes,fixture());
  const next=await submit(await preview());
  await invoke('claim',{lease});
  assert.match(await ask('/selfie cancel '+next),/撤销/);
  assert.equal((await invoke('complete',{lease,id:next,bytes:fixture()})).status,409);
  const lost=await submit(await preview());
  assert.equal((await invoke('claim',{lease})).job.id,lost);
  await app.close();app=await open();
  assert.equal((await invoke('heartbeat',{lease})).status,409);
  assert.equal(app.owner.view('visual').jobs[0].state,'interrupted');
  const local=await localServer(t,({data})=>({images:[fixture(data.width,data.height)]}));
  const run=()=>processVisualJob({port:port(),token,protocol:'webui',provider:{endpoint:local.base+'/render'}});
  assert.equal((await run()).result,'idle');
  assert.equal(local.calls.length,0);
  const fresh=await submit(await preview());
  assert.deepEqual(await run(),{result:'done',id:fresh});
  assert.equal(local.calls.length,1);
  assert.equal(local.calls[0].headers.authorization,undefined);
  assert.equal(app.owner.view('album').length,2);
  const stale=await submit(await preview());
  const old=await connect();
  await invoke('claim',{lease:old});
  await ask('/forget');
  assert.equal((await invoke('complete',{lease:old,id:stale,bytes:fixture()})).status,409);
  assert.deepEqual(app.owner.view('album'),[]);
  assert.deepEqual(app.owner.view('visual').jobs,[]);
  await app.host.disable('selfie');
  assert.equal(port(),undefined);
});

test('expired leases interrupt a claimed job, unclaimed jobs expire without disclosure',async()=>{
  const {visualJobs}=await import('../src/plugins/selfie/worker.mjs');
  const {Readable}=await import('node:stream');
  let handler,time=10000,stored;
  const jobs=visualJobs({config:{leaseTtlMs:5000,generation:{timeoutMs:60000,width:256,height:256}},
    service:{listenVisual:fn=>{handler=fn;}},now:()=>time,
    state:{readJson:()=>stored,writeJsonAtomic:(_,data)=>{stored=structuredClone(data);}}},
    {scope:()=>'me',storeImage:()=>assert.fail('unexpected'),exists:()=>false});
  await jobs.listen();
  const invoke=async(action,body)=>{
    const req=Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req,{headers:{'content-type':'application/json'},url:'/v1/visual/'+action,method:'POST'});
    let result;
    await handler({req,signal:new AbortController().signal,sendJson:value=>{result=value;}});
    return result;
  };
  jobs.enqueue({code:'1',preview:'first request',scope:'me'});
  jobs.enqueue({code:'2',preview:'second request',scope:'me'});
  const {lease}=await invoke('connect',{worker:'test'});
  assert.equal((await invoke('claim',{lease})).job.id,'1');
  time+=5000;
  assert.equal((await invoke('heartbeat',{lease})).ok,false);
  assert.equal(jobs.status().jobs.at(-1).state,'interrupted');
  assert.doesNotMatch(JSON.stringify(stored),/first request/);
  time+=55000;
  const session=await invoke('connect',{worker:'other'});
  assert.equal((await invoke('claim',{lease:session.lease})).job,null);
  assert.equal(jobs.status().jobs[0].state,'expired');
  assert.doesNotMatch(JSON.stringify(stored),/second request/);
});
