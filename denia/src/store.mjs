import {socialActivity} from './runtime/social-activity.mjs';
import {releaseJournal} from './runtime/release.mjs';
import {sourceFeed} from './runtime/source-feed.mjs';
import {noticeInbox} from './runtime/notices.mjs';
import {modelPreferences} from './runtime/model-preferences.mjs';
import {deliveryLog} from './runtime/delivery.mjs';
import {operationJournal} from './runtime/audit.mjs';
import {roleBook} from './runtime/roles.mjs';
import {usageLedger} from './runtime/inference.mjs';
import {channelArchive} from './runtime/archive.mjs';
import {createThreads} from './runtime/threads.mjs';
import {limenMemory} from './runtime/limen-memory.mjs';
import { meaningfulTokens } from './recall/recall.mjs';

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { dataPath } from './paths.mjs';

function terms(text) {
  return [...meaningfulTokens(text.slice(0,2048))].filter(x => x.length >= 2 && x.length <= 64).slice(0,128);
}

export function openStore(scope,isolatedRole) {
  const file = dataPath('denia.sqlite');
  const db = new DatabaseSync(file);
  fs.chmodSync(file, 0o600);
  db.exec(`
    PRAGMA busy_timeout=3000;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS turns (
      seq INTEGER PRIMARY KEY, room TEXT NOT NULL, event TEXT NOT NULL,
      question TEXT NOT NULL, answer TEXT NOT NULL, UNIQUE(room,event)
    );
    CREATE TABLE IF NOT EXISTS memory_epoch(room TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS owner_binding (singleton INTEGER PRIMARY KEY CHECK(singleton=1),room TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS unconfirmed (seq INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS routine_turns (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, delivered INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS pending_index (
      seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS turn_terms (
      room TEXT NOT NULL, word TEXT NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY(room,word,seq)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS by_room ON turns(room,seq);
    CREATE TABLE IF NOT EXISTS muted_archive (room TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS notes (room TEXT NOT NULL, note TEXT NOT NULL, UNIQUE(room,note));
  `);
  const feed=sourceFeed(db),roles=roleBook(db,isolatedRole),delivery=deliveryLog(db),notices=noticeInbox(db,scope??'');
  const threads=createThreads(db);
  const archive=channelArchive(db),audit=operationJournal(db);
  let memory;
  if (isolatedRole) {
    try {memory=limenMemory(db,scope,isolatedRole);}
    catch (error) {db.close();throw error;}
  }
  function notes(room) {
    if (memory) return room===scope?memory.list(32).map(row=>row.text):[];
    return db.prepare('SELECT note FROM notes WHERE room=? ORDER BY rowid DESC LIMIT 32').all(room).map(r=>r.note);
  }
  return {
    limen:memory?.api,
    social:socialActivity(db,scope??''),releases:releaseJournal(db),feed,threads,roles,archive,audit,delivery,notices,choices:modelPreferences(db,scope),usage:usageLedger(db,scope),
    bindOwner(room,bind) {
      // A working graph, persona, private diary and routines are shared only by
      // authenticated surfaces belonging to this same bot and owner.
      if (bind) db.prepare('INSERT OR IGNORE INTO owner_binding VALUES (1,?)').run(room);
      const bound=db.prepare('SELECT room FROM owner_binding WHERE singleton=1').get();
      if (bound && bound.room!==room) throw new Error('OWNER_BINDING_MISMATCH');
    },
    seen: (room, event) => archive.has(room,event) || !!db.prepare('SELECT 1 FROM turns WHERE room=? AND event=?').get(room, event),
    record(room, event, question, answer, index = false, enqueue = false, pending = false, surface = 'text') {
      if (memory && room!==scope) throw Error('MEMORY_ROLE_MISMATCH');
      const words = index && !memory ? terms(question) : [];
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare('INSERT INTO turns(room,event,question,answer) VALUES (?,?,?,?)').run(room,event,question,answer);
        if (question) threads.stamp(room,row.lastInsertRowid,surface);
        if (pending) db.prepare('INSERT INTO unconfirmed(seq) VALUES (?)').run(row.lastInsertRowid);
        if (index && question) db.prepare('INSERT INTO routine_turns(seq,at) VALUES (?,?)').run(row.lastInsertRowid,Date.now());
        if (enqueue) db.prepare('INSERT INTO pending_index(seq,at) VALUES (?,?)').run(row.lastInsertRowid,Date.now());
        if (words.length) {
          const add = db.prepare('INSERT OR IGNORE INTO turn_terms VALUES (?,?,?)');
          for (const word of words) add.run(room,word,row.lastInsertRowid);
        }
        db.exec('COMMIT');
        return row.lastInsertRowid;
      } catch (err) { db.exec('ROLLBACK'); throw err; }
    },
    confirm(seq) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE pending_index SET confirmed=1 WHERE seq=?').run(seq);
        db.prepare('UPDATE routine_turns SET delivered=1 WHERE seq=?').run(seq);
        db.prepare('DELETE FROM unconfirmed WHERE seq=?').run(seq);
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }
    },
    recent(room, owner, at) {
      return db.prepare(`SELECT t.event,t.question,t.answer,r.at,r.delivered FROM turns t
        JOIN routine_turns r USING(seq) WHERE t.room=? AND r.at BETWEEN ? AND ?
        ORDER BY t.seq DESC LIMIT 60`).all(room,at-86400000,at).reverse().flatMap(row =>
          [row.question, row.delivered ? row.answer : ''].map((text,i)=>({
            text, ts:row.at, messageId:'denia:'+row.event+':'+i, peerId:owner,
            isOwner:!i,isSelf:!!i,kind:'private',conversationKey:'private:'+owner,
          })).filter(entry=>entry.text));
    },
    drain(room, append) {
      const entries = db.prepare(`SELECT t.seq,t.event,t.question,p.at,
        CASE WHEN p.confirmed THEN t.answer ELSE '' END AS reply
        FROM pending_index p JOIN turns t USING(seq) WHERE t.room=? ORDER BY t.seq`).all(room);
      const done = db.prepare('DELETE FROM pending_index WHERE seq=?');
      for (const item of entries) {
        append(item);
        done.run(item.seq);
      }
    },
    older:(room,query)=>memory?'':threads.older(room,terms(query)),
    messages(room) {
      if (memory && room!==scope) return [];
      const after=memory?.after()??0;
      return threads.timeline(room).filter(row=>row.seq>after).flatMap(({question,answer})=>[
        {role:'user',content:question},{role:'assistant',content:answer},
      ]);
    },
    // Text is not an identity. The Limen editor must supply an ID and revision.
    dropNote:(room,note)=>!memory && typeof note==='string' && !!db.prepare('DELETE FROM notes WHERE room=? AND note=?').run(room,note).changes,
    remember(room,note) {
      if (!memory) return db.prepare('INSERT OR IGNORE INTO notes VALUES (?,?)').run(room,note);
      if (room!==scope) throw Error('MEMORY_ROLE_MISMATCH');
      return memory.remember(note);
    },
    notes,
    promptNotes(room) {
      if (!memory) return {notes:notes(room)};
      const rows=room===scope && memory.api.recall()?memory.list(32):[];
      return {notes:rows.map(row=>row.text),noteIds:rows.map(row=>row.id)};
    },
    search(room, query) {
      if (!query || query.length > 256 || (memory && room!==scope)) return '';
      const session=memory?threads.current(room):null;
      const matches = db.prepare(`
        SELECT substr(question,1,256) AS q, substr(answer,1,256) AS a FROM turns t LEFT JOIN turn_labels l USING(seq)
        WHERE room=? AND question<>'' AND t.seq NOT IN (SELECT seq FROM unconfirmed) AND (instr(question,?) OR instr(answer,?))
          AND t.seq>? AND (? IS NULL OR COALESCE(l.thread,'main')=?)
        ORDER BY t.seq DESC LIMIT 3
      `).all(room,query,query,memory?.after()??0,session,session);
      const notes = db.prepare(memory?
        'SELECT text AS note FROM limen_notes WHERE room=? AND undoUntil IS NULL AND instr(text,?) ORDER BY rowid DESC LIMIT 3':
        'SELECT note FROM notes WHERE room=? AND instr(note,?) ORDER BY rowid DESC LIMIT 3')
        .all(room,query).map(r => r.note);
      return [...notes, ...matches.map(r => r.q + ' → ' + r.a)].join('\n').slice(0,1600);
    },
    epoch: room=>db.prepare('SELECT epoch FROM memory_epoch WHERE room=?').get(room)?.epoch??0,
    recallEnabled: room => !db.prepare('SELECT 1 FROM muted_archive WHERE room=?').get(room),
    forget(room) {
      if (memory && room!==scope) throw Error('MEMORY_ROLE_MISMATCH');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT INTO memory_epoch VALUES (?,1) ON CONFLICT(room) DO UPDATE SET epoch=epoch+1').run(room);
        db.prepare('INSERT OR IGNORE INTO muted_archive VALUES (?)').run(room);
        db.prepare('DELETE FROM unconfirmed WHERE seq IN (SELECT seq FROM turns WHERE room=?)').run(room);
        db.prepare('DELETE FROM routine_turns WHERE seq IN (SELECT seq FROM turns WHERE room=?)').run(room);
        db.prepare('DELETE FROM pending_index WHERE seq IN (SELECT seq FROM turns WHERE room=?)').run(room);
        threads.clear(room);
        roles.clear(room);
        archive.clear(room);
        delivery.clear(room);
        notices.clear(room);
        feed.clear(room);
        audit.clear(room);
        db.prepare('DELETE FROM turn_terms WHERE room=?').run(room);
        db.prepare('DELETE FROM notes WHERE room=?').run(room);
        memory?.clear();
        db.prepare("UPDATE turns SET question='',answer='' WHERE room=?").run(room);
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }
    },
    close: () => db.close(),
  };
}
