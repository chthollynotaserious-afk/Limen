import {test,after} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';

const home=temporaryHome({after});
const {inspectGeneratedImage,decideRepairAction}=await import('../src/plugins/selfie/v2/core/visual_qa.mjs');
const {processAndAuditSelfieImage,inspectImageBinary}=await import('../src/plugins/selfie/src/image-processor.mjs');
const bytes=Buffer.alloc(5000,65);
bytes.writeUInt32BE(0x89504e47);
bytes.writeUInt32BE(512,16);
bytes.writeUInt32BE(512,20);
const file=path.join(home,'fixture.bin');
fs.writeFileSync(file,bytes);

test('binary checks do not invent a vision score or accept a malformed WebP header',async t=>{
  const old=process.env.DSS_VISION_API_KEY;
  delete process.env.DSS_VISION_API_KEY;
  t.after(()=>{if(old) process.env.DSS_VISION_API_KEY=old;});
  const invalid=Buffer.from(bytes);
  invalid.write('RIFF');invalid.write('WEBP',8);
  assert.equal(inspectImageBinary(invalid).valid,false);
  invalid.writeUInt32BE(0x89504e47);invalid.writeUInt32BE(32000000,16);
  assert.equal(inspectImageBinary(invalid).valid,false);
  const skipped=await inspectGeneratedImage(file,{}, {offline:true});
  assert.equal(skipped.passed,null);
  assert.equal(skipped.score,null);
  assert.equal(skipped.visualReview,'skipped');
  assert.notEqual(decideRepairAction(skipped).action,'accept');
  const binary=await processAndAuditSelfieImage(bytes,{});
  assert.equal(binary.passed,true);
  assert.equal(binary.identityCheck.passed,null);
  assert.equal(binary.safetyAudit.passed,null);
  const missing=await processAndAuditSelfieImage(bytes,{}, {enableVisionAudit:true});
  assert.equal(missing.passed,false);
  assert.equal(missing.stage,'identity_consistency_check');
});

test('a requested inspection needs an explicit verdict and valid score from its configured transport',async t=>{
  let content='not json';
  const {base,calls}=await localServer(t,()=>({choices:[{message:{content}}]}));
  const inspect=()=>inspectGeneratedImage(file,{}, {baseUrl:base,apiKey:'fixture'});
  for (const result of ['not json','{}','{"passed":true}','{"passed":true,"score":123}']) {
    content=result;
    assert.equal((await inspect()).passed,false);
  }
  content='{"passed":true,"score":0.86}';
  assert.equal((await inspect()).score,.86);
  assert.equal(calls.length,5);
});
