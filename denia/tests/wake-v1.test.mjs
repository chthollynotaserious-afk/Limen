import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {temporaryHome,localServer} from './fixture.mjs';
import {createOwnStatePort} from '../src/ports/state.mjs';
import {localWake} from '../src/plugins/wake-call/local.mjs';
import {createWakeService} from '../src/plugins/wake-call/wake-service.mjs';
import {listenPrivate} from '../src/channels/local-http.mjs';

async function client(t,audio) {
  const stateDir=temporaryHome(t),token=randomUUID();
  const state=createOwnStatePort({stateDir,pluginId:'wake-call',stateSubdir:'wake-call'});
  const {base,calls}=await localServer(t,()=>audio);
  let clock=Date.parse('2026-07-01T05:00Z'),listener;
  const now=()=>clock;
  const signal=new AbortController().signal;
  const config={wakePort:0,generation:{endpoint:base+'/tts',text:'早上好，现在已经是{time}了。'}};
  const local=localWake({signal,now,state,config},{listenWake:async handle=>{
    listener=await listenPrivate({port:0,kind:'WAKE',token},handle);
  }});
  await local.listen();
  t.after(()=>listener.close());
  const fallback=[];
  const svc=createWakeService({stateDir,now,startGeneration:local.generate,sendOwnerVoice:async file=>fallback.push(file)});
  await svc.handle(['tz','UTC']);
  const request=(path,body,key=token)=>fetch('http://127.0.0.1:'+listener.port+path,{
    headers:{authorization:'Bearer '+key,'content-type':'application/json'},
    method:body?'POST':'GET',body:body&&JSON.stringify(body)});
  return {state,svc,now,calls,fallback,request,tick:()=>local.tick(signal),
    next:async()=>(await request('/v1/wake/next')).json(),
    set:time=>{clock=Date.parse(time);}};
}

test('v1 wake client reads the next real MP3, acknowledges across routes and rolls over a daily alarm',async t=>{
  if (['ffmpeg','ffprobe'].some(p=>spawnSync(p,['-version']).status!==0)) return t.skip('FFmpeg tools unavailable');
  const sample=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=660:sample_rate=24000:duration=1',
    '-map_metadata','-1','-ac','1','-c:a','libmp3lame','-f','mp3','pipe:1']);
  assert.equal(sample.status,0);
  const audio=sample.stdout;
  const {svc,now,request,calls,fallback,tick,next,set}=await client(t,audio);
  assert.equal((await request('/v1/wake/next',null,randomUUID())).status,403);
  assert.deepEqual(await next(),{ok:true,serverTimeMs:now(),next:null});
  await svc.handle(['07:30','once']);
  await svc.handle(['06:00','daily']);
  const first=await next();
  const key='20260701-0600';
  assert.equal(first.next.key,key);
  assert.equal(first.serverTimeMs,now());
  assert.equal(first.next.fireAtMs,Date.parse('2026-07-01T06:00Z'));
  const {clip}=first.next;
  assert.equal(clip.url,'/v1/wake/clip/'+key);
  assert.equal(clip.bytes,audio.length);
  assert.equal(clip.sha256,createHash('sha256').update(audio).digest('hex'));
  assert.ok(clip.durationMs>=990 && clip.durationMs<=1150);
  const res=await request(clip.url);
  assert.equal(res.headers.get('content-type'),'audio/mpeg');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),audio);
  assert.equal((await request('/v1/wake/ack',{key,event:'unknown'})).status,400);
  assert.equal((await request('/v1/wake/ack',{key,event:'answered',padding:'x'.repeat(1100)})).status,413);
  set('2026-07-01T06:02Z');
  assert.equal((await next()).next.key,'20260701-0730');
  await svc.handle(['cancel','once']);
  assert.deepEqual((await next()).next,{key:'20260702-0600',fireAtMs:Date.parse('2026-07-02T06:00Z'),clip:null});
  await tick();
  assert.equal(calls.length,3);
  assert.equal((await request((await next()).next.clip.url)).status,200);
  assert.equal((await request(clip.url)).status,200);
  for (const path of ['/v1/wake/ack','/wake/ack']) assert.equal((await request(path,{key,event:'answered'})).status,200);
  assert.equal(svc.status().text.match(/answered/g).length,1);
  await svc.tick();
  assert.deepEqual(fallback,[]);
  set('2026-07-01T06:21Z');
  assert.equal((await request(clip.url)).status,404);
  assert.equal((await request('/v1/wake/ack',{key,event:'ended'})).status,400);
  await svc.handle(['cancel']);
  assert.equal((await next()).next,null);
  assert.equal((await request('/v1/wake/clip/20260702-0600')).status,404);
});

test('wake download rejects replaced recordings, links and stale receipts while preserving old local manifests',async t=>{
  const audio=Buffer.concat([Buffer.from('ID3'),Buffer.alloc(80)]);
  const {svc,state,request,next}=await client(t,audio);
  await svc.handle(['06:00']);
  const {key,clip}=(await next()).next;
  const name='clips/'+key;
  const file=state.resolvePath(name+'.mp3');
  const meta=state.readJson(name+'.json');
  const denied=async()=>{
    assert.equal((await next()).next.clip,null);
    assert.equal((await request(clip.url)).status,404);
    assert.equal((await request('/wake/clips/'+key)).status,404);
    assert.equal((await request('/v1/wake/ack',{key,event:'answered'})).status,400);
  };
  const changed=Buffer.from(audio);
  changed[45]=3;
  fs.writeFileSync(file,changed);
  await denied();
  fs.writeFileSync(file,audio);
  assert.equal((await next()).next.clip.sha256,clip.sha256);
  delete meta.sha256;
  delete meta.durationMs;
  state.writeJsonAtomic(name+'.json',meta);
  assert.equal((await next()).next.clip.sha256,clip.sha256);
  assert.equal(state.readJson(name+'.json').sha256,undefined);
  if (process.platform!=='win32') {
    const link=state.resolvePath('copy.mp3');
    fs.linkSync(file,link);
    await denied();
    fs.unlinkSync(file);
    fs.symlinkSync(link,file);
    await denied();
  }
  await svc.handle(['cancel']);
  assert.equal((await next()).next,null);
});
