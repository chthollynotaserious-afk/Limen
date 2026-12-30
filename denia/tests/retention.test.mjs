import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('new long-term owner statements survive restart and disappear on forget', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'denia-terms-'));
  process.env.DENIA_HOME = root;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { openStore } = await import('../src/store.mjs');
  const room = 'synthetic-owner';
  let db = openStore();
  db.record(room,'a','蓝色纸船停在红色码头','untrusted answer',true);
  db.record('guest','b','蓝色纸船在别处','',true);
  assert.equal(db.older(room,'蓝色纸船'),'');
  for (let i = 0; i < 12; i++) db.record(room,String(i),'fresh','reply',true);
  db.close();
  db = openStore();
  try {
    assert.equal(db.older(room,'蓝色纸船'),'蓝色纸船停在红色码头');
    db.record(room,'uncertain','first','unconfirmed',true,true);
    const seq = db.record(room,'ok','second','confirmed',true,true);
    db.confirm(seq);
    assert.throws(() => db.drain(room,() => { throw new Error('simulated crash'); }));
    db.close();
    db = openStore();
    const restored = [];
    db.drain(room,x => restored.push(x.reply));
    db.drain(room,x => restored.push(x.reply));
    assert.deepEqual(restored,['','confirmed']);
    db.forget(room);
    assert.equal(db.older(room,'蓝色纸船'),'');
    assert.equal(db.search(room,'纸船'),'');
    assert.equal(db.recallEnabled(room),false);
  } finally { db.close(); }
});
