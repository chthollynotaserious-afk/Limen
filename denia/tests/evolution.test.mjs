import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openEvolution } from '../src/evolution.mjs';
import { DHMAStore } from '../src/dhma/store.mjs';

test('incremental V2, private associative recall, affect, restart and isolation', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(),'evolving-'));
  t.after(() => fs.rmSync(stateDir,{ recursive:true, force:true }));
  let clock = Date.now() - 7200000;
  const opts = { stateDir, owner:'10001', self:'20002', now: () => clock, imported:false };
  const key = 'private:10001';
  const graph = new DHMAStore(path.join(stateDir,'dhma-events.sqlite'),opts);
  graph.addEvent({ scope:'group:30003', content:'蓝色帆船只能在群里说', actor:'other' });
  graph.addEvent({ scope:'global', content:'蓝色帆船全局秘密', actor:'other' });
  graph.close();
  let api = openEvolution(opts);
  const phrase = '我特别喜欢蓝色帆船和绿色灯塔';
  try {
    assert.throws(()=>api.lookup('group:30003','蓝色帆船'), /PRIVATE_SCOPE/);
    const first = api.react(key,'你真棒');
    assert.ok(first.changed);
    const before = api.emotion().valence;
    clock += 10000;
    assert.ok(api.react(key,'抱抱').changed);
    assert.notEqual(api.emotion().valence,before);
    assert.ok(api.rollback().ok);
    const effect = api.effect({ feeling:'松口气', trigger:'在家里完成了整理', trend:'neutral' });
    assert.equal(effect.event?.feeling,'松口气');
    assert.match(api.tone(),/松口气/);
    api.append(key,'31',phrase,'下次去画帆船吧');
  } finally { api.close(); }
  clock += 3600000;
  api = openEvolution({ ...opts, imported:true });
  try {
    assert.ok(api.consolidate(key).scanned >= 2);
    assert.equal(api.consolidate(key),null);
    const result = api.lookup(key,'蓝色帆船');
    assert.match(result.memory,/帆船/);
    assert.match(result.association,/帆船/);
    assert.doesNotMatch(JSON.stringify(result),/全局秘密|只能在群里说/);
    assert.ok(api.emotion());
    assert.ok(api.preference(key,'纸张','浅黄','p1'));
    clock += 1000;
    assert.ok(api.preference(key,'纸张','浅蓝','p2'));
    assert.deepEqual(api.decisions(key,'纸张'),['浅蓝']);
    assert.deepEqual(api.decisions(key,'纸张',true),['浅黄','浅蓝']);
    assert.throws(()=>api.decisions('group:30003','纸张'), /PRIVATE_SCOPE/);
  } finally { api.close(); }
  for (const name of ['memory-v2','dhma-events']) {
    const db = new DatabaseSync(path.join(stateDir,name+'.sqlite'),{ readOnly:true });
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
    db.close();
  }
});

test('rank before truncation and traverse only owner entity links',async () => {
  const { consolidateOwner } = await import('../src/dhma/consolidate.mjs');
  const graph = new DHMAStore(':memory:');
  const scope = 'owner_private';
  const tsUtc = Date.now()-60000;
  try {
    for (let i=0;i<90;i++) graph.addEvent({ actor:'a',scope,content:'共同词条普通样本 alpha'+i,tsUtc:tsUtc+i });
    const target = '共同词条和蓝色帆船「灯塔画册」';
    graph.addEvent({actor:'a',scope,content:target,tsUtc:tsUtc+500});
    graph.addEvent({actor:'a',scope,content:'「灯塔画册」放在第三层书架',tsUtc:tsUtc+800});
    graph.addEvent({actor:'a',scope:'group:12345',content:'「灯塔画册」群组私有条目',tsUtc});
    const stats = consolidateOwner(graph,{});
    assert.ok(stats.links.entity > 0);
    const opts = {scope,ranking:'ranked',associative:true,maxHops:2};
    assert.ok(graph.retrieve(target,opts).events.some(e => e.content === target));
    const found = graph.retrieve('蓝色帆船',opts);
    assert.match(found.promptBlock,/第三层书架/);
    assert.doesNotMatch(found.promptBlock,/群组私有/);
    const old = graph.db.prepare('SELECT * FROM links').all();
    graph.db.exec("CREATE TRIGGER abort_rebuild BEFORE INSERT ON links BEGIN SELECT RAISE(ABORT,'fault'); END");
    assert.throws(()=>consolidateOwner(graph,{}),/fault/);
    assert.deepEqual(graph.db.prepare('SELECT * FROM links').all(),old);
  } finally { graph.close(); }
});
