import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {sampleMedia} from './fixture-media.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';
import {temporaryHome} from './fixture.mjs';
import {getImageDimensions} from '../src/channels/image-size.mjs';

test('opt-in video tools map actual frames, cuts, crop, timed animations, sound and transcription to scoped workspace files',async t=>{
  if (['ffmpeg','ffprobe'].some(cmd=>spawnSync(cmd,['-version']).error)) return t.skip('FFmpeg tools unavailable');
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {sample,gif,voice}=sampleMedia();
  let calls=0;
  const cfg={pluginCommands:true,plugins:{workspace:{enabled:true,capture:true},perception:{enabled:true,videoTools:true}}};
  const options={identity:{provider:'video',owner:'a',self:'b'},adapters:{perception:{transcribe:async({buffer})=>{
    calls++;
    assert.equal(buffer.subarray(0,4).toString(),'RIFF');
    return '口语测试'.repeat(6);
  }}}};
  const app=await createDenia(cfg,()=>{},()=>{},options);
  const open=scopes=>mcpServer(app,{ownerData:true,scopes});
  const client=open(['media','workspace']),limited=open(['media']);
  t.after(async()=>{limited.close();client.close();await app.close();});
  const add=(name,buffer)=>app.owner.change('files',{action:'capture',name,bytes:buffer.toString('base64')});
  const {path,sha}=await add('sample.mp4',sample);
  const animation=await add('sample.gif',gif),audio=await add('test.wav',voice);
  const list=rpc=>rpc.handle({id:0,method:'tools/list',jsonrpc:'2.0'}).then(r=>r.result.tools.filter(t=>t.name.startsWith('vw_')));
  assert.equal((await list(limited)).length,0);
  assert.equal((await list(client)).length,10);
  let serial=0;
  async function call(mode,args={path,sha}) {
    const {result}=await client.handle({id:++serial,jsonrpc:'2.0',method:'tools/call',params:{name:'vw_'+mode,arguments:args}});
    if (result?.isError!==false) return null;
    const [first,image]=result.content;
    const data=JSON.parse(first.text);
    if (image) {
      assert.equal(image.mimeType,'image/jpeg');
      const dim=getImageDimensions(Buffer.from(image.data,'base64'));
      assert.equal(dim.width,data.mapping.width*data.mapping.cols);
      assert.equal(dim.height,data.mapping.height*data.mapping.rows);
    }
    return data;
  }
  assert.match((await call('manual',{})).units,/时间/);
  const probe=await call('probe');
  assert.equal(probe.frames,12);
  assert.equal(probe.cuts.length,1);
  // AAC priming affects the timestamps of fragmented MP4 in some FFmpeg versions.
  assert.ok(Math.abs(probe.cuts[0]-1)<.17);
  assert.equal(probe.frozen.length,2);
  assert.equal(probe.sha,sha);
  assert.equal((await call('plan')).shots.some(f=>f.frame===6&&f.time===probe.cuts[0]),true);
  assert.ok((await call('sheet')).mapping.shots.length>=5);
  const region='12,10,56,32';
  assert.equal((await call('read',{path,time:.60,region,zoom:2})).mapping.shots[0].frame,3);
  assert.equal((await call('grid',{path,t0:.25,t1:1.9,count:4,cols:2})).mapping.rows,2);
  assert.deepEqual((await call('seq',{path,times:[1.41,.81,.15,.15]})).mapping.shots.map(f=>f.frame),[0,4,8]);
  assert.equal((await call('gif',{path:animation.path})).mapping.shots.length,6);
  assert.equal((await call('audio_probe')).classification,'silent');
  assert.equal((await call('asr')).classification,'silent');
  assert.equal(calls,0);
  const result=await call('asr',{path:audio.path});
  assert.equal(result.reviewRequired,true);
  assert.equal(result.segments[0].start,0);
  assert.equal(result.segments[0].repeated,true);
  assert.equal(calls,1);
  for (const args of [{path,time:2.1},{path,time:1,region:'40,12,60,5'},{path,time:1,region:'0,0,1,1;cmd'},
    {path:'../sample.mp4',time:0},{path,time:0,sha:'0'.repeat(64)}]) assert.equal(await call('read',args),null);
  assert.equal(await call('probe',{path:'https://example.invalid/file.mp4'}),null);
});
