import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrateLegacyJson, migrateWorldAuthority } from '../../lifesim/src/world/state-source.mjs';

test('world clock, autonomous restock, restart and monotonic ledger', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'world-'));
  process.env.DENIA_HOME = home;
  t.after(() => fs.rmSync(home,{ recursive:true, force:true }));
  const { openLife } = await import('../src/life.mjs');
  let clock = Date.parse('2026-12-01T11:00:00Z');
  const options = { now: () => clock, schedule:false };
  const seed = await openLife(options);
  seed.close();
  const dbPath = path.join(home,'life.sqlite');
  const db = new DatabaseSync(dbPath);
  const get = sql => db.prepare(sql).get();
  const jsonPath = path.join(home,'legacy.json');
  const wallet = () => get('SELECT balance,currency FROM virtual_wallet');
  const start = wallet();
  fs.writeFileSync(jsonPath, JSON.stringify({ location:{ city:'London',atHomeBase:true },home:start,updatedAt:new Date(clock).toISOString() }));
  assert.equal(migrateLegacyJson({jsonPath,dbPath,apply:true}).writes,1);
  assert.equal(migrateWorldAuthority({ dbPath, apply:true }).blockers.length,0);
  db.exec('UPDATE canonical_world_state SET position_uncertain=0');
  db.exec("UPDATE inventory SET quantity=0 WHERE item_id='basic_ingredients'");
  const seen = [];
  const walks = {
    maps: {
      searchNearbyPlaces: async () => ({ok:true,places:[{placeId:'park',name:'Fixture Park',category:'park',lat:51.5,lng:-0.1}]}),
      computeWalkingRoute: async () => ({ok:true,durationSec:600,distanceMeters:700,steps:[]}),
    },
    weather:{ getCachedWeather:()=>({available:false}), refreshIfNeeded:async()=>({available:false}) },
  };
  const settings = { ...options, evolve:true, walks, effects: effect => { seen.push(effect.effectId); return {ok:true}; } };
  clock += 90 * 60000;
  let life = await openLife(settings);
  try {
    const count = () => get('SELECT count(*) n FROM virtual_transactions').n;
    const after = wallet();
    assert.ok(after.balance < start.balance);
    const purchases = count();
    const signature = () => JSON.stringify(get('SELECT * FROM life_state'));
    const current = signature();
    life.tick();
    assert.equal(signature(),current);
    life.close();
    life = await openLife(settings);
    clock -= 1000;
    life.tick();
    assert.equal(signature(),current);
    assert.deepEqual(wallet(),after);
    assert.equal(count(),purchases);
    db.exec("UPDATE life_state SET energy=90,sleepiness=5,hunger=10,current_activity='rest',position_uncertain=0");
    clock += 2000;
    const result = await life.considerWalk();
    assert.equal(result?.reason,'outing_created');
    assert.equal(await life.considerWalk(),undefined);
    clock += 2 * 3600000;
    life.tick();
    assert.equal(get('SELECT count(*) AS n FROM outing_sessions').n,1);
    assert.equal(get('SELECT active_outing_json a FROM life_state').a,null);
    assert.equal(new Set(seen).size,seen.length);
  } finally { life.close(); db.close(); }

  const { openEvolution } = await import('../src/evolution.mjs');
  const { capture } = await import('../scripts/migration.mjs');
  const at = name => path.join(home,name);
  for (const folder of ['role/memory','state','diary','dreams']) fs.mkdirSync(at(folder),{ recursive:true });
  fs.writeFileSync(at('role/persona.md'),'# Fixture');
  fs.writeFileSync(at('role/memory/memory-card.json'),JSON.stringify({records:[
    {conversationKey:'private:10001',text:'主人卡片'},
    {conversationKey:'private:90009',text:'好友卡片'},
    {conversationKey:'group:30003',text:'群聊卡片'},
    {text:'未指定来源'},
  ]}));
  const accounts = { owner:'10001',self:'20002' };
  fs.writeFileSync(at('state/self-identity.json'),JSON.stringify({userId:accounts.self}));
  const memory = openEvolution({stateDir:at('state'),...accounts,imported:false});
  memory.append('private:10001','seed','我喜欢在灯光下看书','记下了。');
  memory.close();
  await capture({character:at('role'),state:at('state'),life:dbPath,diary:at('diary'),dreams:at('dreams')},at('snapshot'),accounts.owner);
  const {prepare}=await import('../src/migration.mjs');
  const {openContinuity}=await import('../src/continuity.mjs');
  prepare(at('snapshot'),at('restore'));
  const archive=openContinuity(at('restore'),accounts.owner,accounts.self);
  try {
    assert.deepEqual(archive.ownerCards().map(r=>r.text),['主人卡片']);
    fs.writeFileSync(at('restore/continuity/original/state/memory-sealed.json'),'{');
    assert.deepEqual(archive.ownerCards(),[]);
  } finally {archive.close();}
  const entry = fileURLToPath(new URL('../scripts/rehearse.mjs',import.meta.url));
  const run = spawnSync(process.execPath,[entry,at('snapshot')],{encoding:'utf8',input:JSON.stringify(accounts),
    timeout:30000,env:{HOME:home,USERPROFILE:home,TMP:home,TEMP:home,TMPDIR:home,SystemRoot:process.env.SystemRoot,PATH:process.env.PATH}});
  assert.equal(run.status,0,run.stdout+run.stderr);
  const report=JSON.parse(run.stdout);
  assert.equal(report.stage,'done');
  assert.equal(report.cleaned,true);
  assert.equal(report.plugins,13);
  assert.equal(report.integrated,true);
  assert.doesNotMatch(run.stdout,/帆船|10001|20002/);
});
