import {randomUUID} from 'node:crypto';
import {safeText} from '../sensitive.js';

const undoMs=30_000;

function checkedText(text) {
  if (typeof text!=='string' || !text.trim() || text.length>500 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || safeText(text)!==text) throw Error('MEMORY_INVALID');
  return text.trim();
}

// One role owns a room. Only this room's legacy notes participate in the
// upgrade. No content is copied to a second search index or cached in memory.
export function limenMemory(db,room,role) {
  function atomic(work) {
    db.exec('BEGIN IMMEDIATE');
    try {const result=work();db.exec('COMMIT');return result;}
    catch (error) {db.exec('ROLLBACK');throw error;}
  }

  db.exec(`CREATE TABLE IF NOT EXISTS limen_context(
      room TEXT PRIMARY KEY,role TEXT NOT NULL,afterSeq INTEGER NOT NULL DEFAULT 0,
      recall INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS limen_notes(
      id TEXT PRIMARY KEY,room TEXT NOT NULL,text TEXT,source TEXT NOT NULL,
      revision INTEGER NOT NULL,createdAt INTEGER NOT NULL,requestId TEXT,undoUntil INTEGER,
      UNIQUE(room,requestId),CHECK(text IS NOT NULL OR undoUntil IS NOT NULL));
    CREATE INDEX IF NOT EXISTS limen_by_room ON limen_notes(room,undoUntil);`);
  const insert=db.prepare(`INSERT INTO limen_notes(id,room,text,source,revision,createdAt,requestId)
    VALUES (?,?,?,?,1,?,?)`);
  const purge=db.prepare(`UPDATE limen_notes SET text=NULL
    WHERE room=? AND undoUntil<=? AND text IS NOT NULL`);
  atomic(()=>{
    const owner=db.prepare('SELECT room FROM owner_binding WHERE singleton=1').get();
    if (owner && owner.room!==room) throw Error('OWNER_BINDING_MISMATCH');
    const saved=db.prepare('SELECT role FROM limen_context WHERE room=?').get(room);
    if (!saved) {
      // Honor an existing mute at upgrade. Later /forget calls clear the
      // current data but leave the user's explicit recall preference alone.
      db.prepare(`INSERT INTO limen_context(room,role,recall)
        VALUES (?,?,NOT EXISTS(SELECT 1 FROM muted_archive WHERE room=?))`).run(room,role,room);
      const at=Date.now();
      for (const {note} of db.prepare('SELECT note FROM notes WHERE room=? ORDER BY rowid').all(room)) {
        insert.run(randomUUID(),room,note,'旧版笔记（时间为升级时间）',at,null);
      }
      db.prepare('DELETE FROM notes WHERE room=?').run(room);
      db.prepare('DELETE FROM turn_terms WHERE room=?').run(room);
    } else if (saved.role!==role) throw Error('MEMORY_ROLE_MISMATCH');
    purge.run(room,Date.now());
  });

  const byId=db.prepare('SELECT * FROM limen_notes WHERE room=? AND id=?');
  const byRequest=db.prepare('SELECT * FROM limen_notes WHERE room=? AND requestId=?');
  const entry=({id,text,source,revision,createdAt})=>({id,role,text,source,revision,createdAt});
  const after=()=>db.prepare('SELECT afterSeq FROM limen_context WHERE room=?').get(room).afterSeq;
  const recall=()=>!!db.prepare('SELECT recall FROM limen_context WHERE room=?').get(room).recall;

  // A previous reply can repeat the old value. Cut the model and recall
  // context at this point without rewriting the user's visible transcript.
  function cutContext() {
    db.prepare(`UPDATE limen_context SET afterSeq=
      (SELECT COALESCE(MAX(seq),0) FROM turns WHERE room=?) WHERE room=?`).run(room,room);
  }
  function checkRole(input) {
    if (input?.role!==role) throw Error('MEMORY_ROLE_MISMATCH');
  }
  function active(input,undo=false) {
    checkRole(input);
    if (typeof input.id!=='string' || !Number.isSafeInteger(input.revision) || input.revision<1)
      throw Error('MEMORY_INVALID');
    const item=byId.get(room,input.id);
    if (!item || item.undoUntil===0 || (!undo && item.undoUntil!==null)) throw Error('MEMORY_DELETED');
    if (item.revision!==input.revision || (undo && item.undoUntil===null)) throw Error('MEMORY_STALE');
    if (undo && (item.text===null || item.undoUntil<=Date.now())) throw Error('MEMORY_UNDO_EXPIRED');
    return item;
  }
  function remember(text,requestId=null) {
    const value=checkedText(text);
    return atomic(()=>{
      const existing=requestId && byRequest.get(room,requestId);
      if (existing) {
        if (existing.undoUntil!==null) throw Error('MEMORY_DELETED');
        if (existing.text!==value) throw Error('MEMORY_REQUEST_CONFLICT');
        return entry(existing);
      }
      const id=randomUUID();
      insert.run(id,room,value,requestId?'手动记住':'命令 /remember',Date.now(),requestId);
      return entry(byId.get(room,id));
    });
  }
  function list(limit=-1) {
    purge.run(room,Date.now());
    return db.prepare(`SELECT id,text,source,revision,createdAt FROM limen_notes
      WHERE room=? AND undoUntil IS NULL ORDER BY rowid DESC LIMIT ?`).all(room,limit).map(entry);
  }
  const api={
    list:()=>list(),recall,
    setRecall(value) {
      if (typeof value!=='boolean') throw Error('MEMORY_INVALID');
      return atomic(()=>{
        db.prepare('UPDATE limen_context SET recall=? WHERE room=?').run(Number(value),room);
        if (!value) cutContext();
        return value;
      });
    },
    add(input) {
      checkRole(input);
      if (typeof input.requestId!=='string' || !/^[\w.:-]{1,128}$/.test(input.requestId)) throw Error('MEMORY_INVALID');
      return remember(input.text,input.requestId);
    },
    edit(input) {
      return atomic(()=>{
        const {id}=active(input);
        db.prepare('UPDATE limen_notes SET text=?,revision=revision+1 WHERE room=? AND id=?')
          .run(checkedText(input.text),room,id);
        cutContext();
        return entry(byId.get(room,id));
      });
    },
    remove(input) {
      return atomic(()=>{
        const {id,revision}=active(input);
        const undoUntil=Date.now()+undoMs;
        db.prepare('UPDATE limen_notes SET undoUntil=?,revision=revision+1 WHERE room=? AND id=?')
          .run(undoUntil,room,id);
        cutContext();
        return {id,role,revision:revision+1,undoUntil};
      });
    },
    undo(input) {
      return atomic(()=>{
        const {id}=active(input,true);
        db.prepare('UPDATE limen_notes SET undoUntil=NULL,revision=revision+1 WHERE room=? AND id=?').run(room,id);
        return entry(byId.get(room,id));
      });
    },
    answer(requestId) {
      const result=db.prepare(`SELECT t.question AS text,t.answer AS reply,COALESCE(l.thread,'main') AS session
        FROM turns t LEFT JOIN turn_labels l ON t.seq=l.seq
        WHERE t.room=? AND t.event=? AND t.question<>'' AND t.seq NOT IN (SELECT seq FROM unconfirmed)`)
        .get(room,'web:'+requestId);
      return result && {...result};
    },
  };
  return {api,remember,after,list,clear(){
    // As with cleared turn events, preserve replay protection without a body.
    db.prepare('DELETE FROM limen_notes WHERE room=? AND requestId IS NULL').run(room);
    db.prepare('UPDATE limen_notes SET text=NULL,undoUntil=0 WHERE room=?').run(room);
    cutContext();
  }};
}
