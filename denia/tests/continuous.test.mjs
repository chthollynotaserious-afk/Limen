import {test} from 'node:test';
import assert from 'node:assert/strict';
import {speechSegments} from '../src/ui/microphone.mjs';
import {conversation} from '../src/ui/conversation.mjs';
import {pcm16} from '../src/io/pcm.mjs';

test('speech detection tolerates irregular chunks, rejects clicks, bounds pre-roll, silence and duration',async()=>{
  const output=[];let starts=0,playing=false;
  const detector=speechSegments({start:()=>starts++,finish:blob=>output.push(blob),playing:()=>playing});
  function push(ms,level=0) {
    const samples=new Float32Array(ms*16).fill(level);
    for(let n=0;n<samples.length;n+=128) detector.push(samples.subarray(n,n+128));
  }
  push(1000);push(80,0.8);push(1100);push(2000,0.002);
  assert.equal(starts,0);
  push(380,0.12);push(600);
  assert.equal(starts,1);
  assert.equal(output.length,0);
  push(100);
  const pcm=pcm16(Buffer.from(await output[0].arrayBuffer()));
  assert.ok(pcm.length>=32000&&pcm.length<=41000);
  playing=true;
  push(800,0.035);push(800);
  assert.equal(starts,1);
  push(380,0.19);
  assert.equal(starts,2);
  detector.reset();
  push(1500,0.3);push(2000);
  assert.equal(output.length,1);
  playing=false;
  push(48000,0.14);
  assert.equal(output.length,2);
  assert.equal(output[1].size,45*32000+44);
  push(800);
  push(300,0.22);push(800);
  assert.equal(output.length,3);
});

test('new speech cancels a pending turn and playback, hangup ignores late replies',async t=>{
  const life=new AbortController();
  t.after(()=>life.abort());
  let input,cancel,reset=0,paused=0;
  const timeline=[],played=[],jobs=[];
  class Player extends EventTarget {
    play(){return Promise.resolve();}
    pause(){paused++;this.dispatchEvent(new Event('pause'));}
  }
  const tick=()=>new Promise(r=>setImmediate(r));
  await conversation({signal:life.signal,status:s=>timeline.push(s),begin:async(s,hooks)=>{
    input=hooks;return ()=>reset++;
  },controls:fn=>{cancel=fn;},fail:assert.fail,stop:assert.fail,
    submit:(_a,signal)=>new Promise(resolve=>jobs.push({signal,resolve})),
    play:r=>{played.push(r);return new Player();}});
  input.start();input.finish('a');
  input.start();input.finish('b');
  assert.equal(jobs[0].signal.aborted,true);
  jobs[0].resolve('discard');jobs[1].resolve('b');
  await tick();
  assert.deepEqual(played,['b']);
  assert.equal(input.playing(),true);
  input.start();
  assert.equal(paused,1);
  assert.equal(input.playing(),false);
  assert.equal(timeline.at(-1),'正在收音');
  input.finish('c');
  cancel();assert.equal(reset,1);
  assert.equal(jobs[2].signal.aborted,true);
  input.start();input.finish('d');
  life.abort();
  jobs[2].resolve('c');jobs[3].resolve('d');await tick();
  assert.deepEqual(played,['b']);
  assert.equal(jobs[3].signal.aborted,true);
});
