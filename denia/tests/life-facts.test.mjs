import {test} from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {openLifeSimDb} from '../../lifesim/src/storage/db.mjs';
import {readCompletedOutingFacts} from '../../lifesim/src/world/state-source.mjs';
import {readRecentLifeFacts} from '../../lifesim/src/world/life-fact-source.mjs';
import {validateLifeFact,formatLifeFactRecall} from '../src/lifesim-fact-memory.mjs';

test('standalone LifeSim only exports completed facts with evidence, stable IDs and private locations',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'denia-facts-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  process.env.DENIA_HOME=root;
  const {readLifeFactsForMemoryIngestion}=await import('../src/lifesim-fact-reader.mjs');
  const {factMaterial}=await import('../src/plugins/local-work/index.mjs');
  const file=path.join(root,'life.sqlite');
  const db=openLifeSimDb(file);
  const event=db.prepare('INSERT INTO life_events(event_id,event_type,payload_json,occurred_at) VALUES (?,?,?,?)');
  const outing=db.prepare("INSERT INTO outing_sessions(outing_id,status,origin_area_label,destination_place_id,destination_name,destination_category,destination_lat,destination_lng,started_at,arrived_at,return_started_at,completed_at,updated_at) VALUES (?,'completed','home','test','ParkSentinel','park',0,0,?,?,?,?,?)");
  const at=i=>new Date(Date.parse('2026-10-07T08:00:00Z')+i*60000).toISOString();
  try {
    for (let i=0;i<13;i++) {
      const id='walk'+i,start=5*i;
      outing.run(id,at(start),at(start+1),at(start+2),at(start+(i===11?1:4)),at(start+4));
      if (i!==10) event.run('evt_outing_start_'+id,'outing_started','{}',at(start));
      event.run('evt_outing_complete_'+id,'outing_completed','{}',at(start+4));
      if (i===12) event.run('evt_cancelled_walk','outing_cancelled',JSON.stringify({outingId:id}),at(start+3));
    }
    for (const tripId of ['done','cancel','no-start']) {
      const payload=JSON.stringify({tripId,toCity:{name:'CitySentinel'}});
      if (tripId!=='no-start') event.run('evt_start_'+tripId,'intercity_departed',payload,at(80));
      if (tripId==='cancel') event.run('evt_cancelled_trip','intercity_cancelled',payload,at(82));
      event.run('evt_end_'+tripId,'intercity_completed',payload,at(90));
    }
  } finally {db.close();}
  const before=fs.readFileSync(file);
  assert.equal(readCompletedOutingFacts(file).length,8);
  assert.deepEqual(readLifeFactsForMemoryIngestion({mode:'off'}),{mode:'off',facts:[],wouldIngest:0});
  assert.deepEqual(readLifeFactsForMemoryIngestion({mode:'shadow'}),{mode:'shadow',facts:[],wouldIngest:11});
  const {facts}=readLifeFactsForMemoryIngestion({mode:'live'});
  assert.equal(facts.length,11);
  assert.ok(facts.every(f=>validateLifeFact(f).ok && f.visibility==='owner_only'));
  assert.equal(facts[0].activityId,'walk0');
  assert.equal(facts.at(-1).activityId,'done');
  assert.equal(facts.at(-1).expenditures.status,'unknown');
  assert.deepEqual(readLifeFactsForMemoryIngestion({mode:'live',after:facts[8].occurredAt,limit:2}).facts,facts.slice(-2));
  assert.equal(readRecentLifeFacts(file,{limit:1})[0].activityId,'done');
  assert.doesNotMatch(factMaterial(facts.slice(-1))[0].text,/回来了/);
  assert.doesNotMatch(formatLifeFactRecall(facts,{conversationKey:'group:42',ownerQQ:'10001',publicAuthorized:true}),/Sentinel/);
  assert.deepEqual(fs.readFileSync(file),before);
});
