// Existing 0.5 rows belong to "main". Only confirmed, nonempty turns can
// appear in history or cross-session search. Event uniqueness stays global
// to the owner room, including after a session switch.
const valid=name=>typeof name==='string' && /^[\p{L}\p{N}_-]{1,40}$/u.test(name);
const label="COALESCE(l.thread,'main')";
const delivered="t.question<>'' AND t.seq NOT IN (SELECT seq FROM unconfirmed)";
export function createThreads(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_generation(room TEXT PRIMARY KEY,started INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS threads(room TEXT,name TEXT,active INTEGER DEFAULT 0,
      archived INTEGER DEFAULT 0,PRIMARY KEY(room,name));
    CREATE UNIQUE INDEX IF NOT EXISTS active_thread ON threads(room) WHERE active=1;
    CREATE TABLE IF NOT EXISTS turn_labels(seq INTEGER PRIMARY KEY,thread TEXT,surface TEXT);
    CREATE INDEX IF NOT EXISTS thread_sequence ON turn_labels(thread,seq DESC);`);
  const current=room=>db.prepare("SELECT name FROM threads WHERE room=? AND active=1").get(room)?.name??'main';
  const all=room=>{
    const result=db.prepare('SELECT name,active,archived FROM threads WHERE room=? ORDER BY rowid').all(room);
    return result.length?result:[{name:'main',active:1,archived:0}];
  };
  function select(room,action,name) {
    if (!valid(name)) return false;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("INSERT OR IGNORE INTO threads(room,name,active) VALUES (?,'main',1)").run(room);
      const groups=all(room),entry=groups.find(x=>x.name===name);
      if (action==='new' && !entry && groups.filter(g=>!g.archived).length<64) {
        db.prepare('INSERT INTO threads(room,name) VALUES (?,?)').run(room,name);
      } else if (action==='archive' && entry && !entry.active && name!=='main') {
        db.prepare('UPDATE threads SET archived=1 WHERE room=? AND name=?').run(room,name);
      } else if (action!=='switch' || !entry) {
        db.exec('ROLLBACK');return false;
      }
      if (action!=='archive') {
        db.prepare('UPDATE threads SET active=0 WHERE room=? AND active=1').run(room);
        db.prepare('UPDATE threads SET active=1,archived=0 WHERE room=? AND name=?').run(room,name);
      }
      db.exec('COMMIT');return true;
    } catch(error) {db.exec('ROLLBACK');throw error;}
  }
  const recentSql=`SELECT t.seq,t.question,t.answer,COALESCE(l.surface,'legacy') surface,${label} thread
    FROM turns t LEFT JOIN turn_labels l USING(seq)
    WHERE t.room=? AND ${delivered} AND ${label}=? ORDER BY t.seq DESC LIMIT ?`;
  const timeline=(room,name=current(room),limit=12)=>{
    if (!valid(name) || !Number.isInteger(limit) || limit<1 || limit>128) return [];
    return db.prepare(recentSql).all(room,name,limit).reverse();
  };
  return {
    current,all,select,timeline,
    started:room=>db.prepare('SELECT started FROM workspace_generation WHERE room=?').get(room)?.started??0,
    // Re-open only explicitly selected rooms. Preserve historical turn labels,
    // active instructions, durable memory, receipts and once-only event IDs.
    rotate(rooms) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const room of new Set(rooms)) {
          const after=Math.max(Date.now(),this.started(room)+1);
          const name='start-'+after.toString(36);
          let next=name,n=0;
          db.prepare("INSERT OR IGNORE INTO threads(room,name) VALUES (?,'main')").run(room);
          while (db.prepare('SELECT 1 FROM threads WHERE room=? AND name=?').get(room,next)) next=name+'-'+(++n);
          db.prepare('UPDATE threads SET active=0,archived=1 WHERE room=?').run(room);
          db.prepare('INSERT INTO threads(room,name,active) VALUES (?,?,1)').run(room,next);
          db.prepare('INSERT OR REPLACE INTO workspace_generation VALUES (?,?)').run(room,after);
        }
        db.exec('COMMIT');
      } catch(error) {db.exec('ROLLBACK');throw error;}
    },
    stamp(room,seq,surface) {
      db.prepare('INSERT INTO turn_labels VALUES (?,?,?)').run(seq,current(room),surface??'text');
    },
    older(room,words) {
      if (!words.length) return '';
      const recent=timeline(room).map(row=>row.seq);
      const exclude=recent.length?'AND i.seq NOT IN ('+recent.map(()=>'?').join(',')+')':'';
      const found=db.prepare(`SELECT substr(t.question,1,320) excerpt, count(*) score
        FROM turn_terms i JOIN turns t ON t.seq=i.seq AND t.room=i.room
        LEFT JOIN turn_labels l ON l.seq=t.seq
        WHERE i.room=? AND ${delivered} AND i.word IN (${words.map(()=>'?').join(',')}) ${exclude}
        AND NOT EXISTS (SELECT 1 FROM threads h WHERE h.room=i.room AND h.archived=1 AND h.name=${label})
        GROUP BY i.seq HAVING count(*)>=? ORDER BY score DESC,i.seq DESC LIMIT 3`)
        .all(room,...words,...recent,Math.min(2,words.length));
      return found.map(x=>x.excerpt).join('\n');
    },
    clear(room) {
      db.prepare('DELETE FROM workspace_generation WHERE room=?').run(room);
      db.prepare('DELETE FROM turn_labels WHERE seq IN (SELECT seq FROM turns WHERE room=?)').run(room);
      db.prepare('DELETE FROM threads WHERE room=?').run(room);
    },
  };
}
