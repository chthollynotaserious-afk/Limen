import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { capture, prepare, restore, verify } from '../scripts/migration.mjs';
import { openContinuity } from '../src/continuity.mjs';

test('snapshot preserves WAL, layers, foreign keys, queues and archives without accepting a wrong owner', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'continuity-'));
  const at = (...p) => path.join(root, ...p);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const folder of ['role/memory','role/snapshots/day','role/persona.scenes','state','diary/entries/2026','dreams']) {
    fs.mkdirSync(at(folder), { recursive: true });
  }
  const src = { character: at('role'), state: at('state'), life: at('world.sqlite'), diary: at('diary'), dreams: at('dreams') };
  const put = (k,v) => fs.writeFileSync(at(k), v);
  put('role/persona.md', '# Sample\nBlue lantern');
  put('role/persona.scenes/qq-private.md','private-only');
  put('role/persona.scenes/qq-group.md','group-only');
  put('role/memory/memory-card.json', '{"records":[{"text":"fixture"}]}');
  put('diary/entries/2026/d.md','雨天');
  put('dreams/day.md','星星');
  put('role/snapshots/day/persona.md','Old fixture');
  put('role/snapshots/day/config.json','{}');
  put('state/self-identity.json','{"userId":"30003"}');
  put('state/private.config','never copy');
  const live = [src.life, at('state/memory-v2.sqlite'), at('state/dhma-events.sqlite')].map(p => new DatabaseSync(p));
  try {
    for (const db of live) db.exec("PRAGMA journal_mode=WAL; CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO meta VALUES('built','1')");
    live[0].exec("CREATE TABLE share_queue(id INTEGER PRIMARY KEY, status TEXT); INSERT INTO share_queue VALUES(1,'pending')");
    live[1].exec('CREATE TABLE events(id INTEGER PRIMARY KEY,content BLOB); INSERT INTO events VALUES(1,zeroblob(513))');
    live[2].exec("CREATE VIRTUAL TABLE search USING fts5(body); INSERT INTO search VALUES('rain')");
    const meta = await capture(src, at('snapshot'), '10001');
    assert.equal(meta.db['life.sqlite'].tables.share_queue, 1);
    assert.equal(meta.files['state/private.config'], undefined);
    const profile = prepare(at('snapshot'),at('new'));
    assert.throws(() => prepare(at('snapshot'),at('new')), /DESTINATION/);
    assert.throws(() => openContinuity(at('new'),'20002'), /OWNER_MISMATCH/);
    assert.throws(() => openContinuity(at('new'),'10001','20002'), /BOT_MISMATCH/);
    assert.equal(meta.files['character/snapshots/day/config.json'],undefined);
    assert.ok(meta.files['character/snapshots/day/persona.md']);
    const current = openContinuity(at('new'),'10001','30003');
    assert.match(current.persona.text,/Blue lantern/);
    assert.match(current.persona.text,/private-only/);
    assert.doesNotMatch(current.persona.text,/group-only/);
    assert.equal(current.search('group:10001','rain'), '');
    current.close();
    const working = new DatabaseSync(at('new/life.sqlite'));
    working.exec('DELETE FROM share_queue');
    working.close();
    assert.equal(restore(profile, at('back')), Object.keys(meta.files).length);
    assert.equal(live[0].prepare('SELECT count(*) n FROM share_queue').get().n, 1);
    assert.deepEqual(fs.readFileSync(at('back/life.sqlite')),fs.readFileSync(at('snapshot/original/life.sqlite')));
    put('new/continuity/original/character/persona.md','tampered');
    assert.throws(() => verify(profile),/MISMATCH/);
  } finally { for (const db of live) db.close(); }
});
