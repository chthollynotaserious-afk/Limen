// This journal deliberately has no field for inputs, message bodies, file
// names, target IDs, authorization codes or tool outputs.
const sources=new Set(['qq','text','web','app','desktop','voice','phone','tools','agent','mcp']);
export function operationJournal(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS operation_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT NOT NULL,at INTEGER NOT NULL,source TEXT NOT NULL,
    operation TEXT NOT NULL,outcome TEXT NOT NULL,elapsed INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS operation_room ON operation_log(room,seq);`);
  const insert=db.prepare('INSERT INTO operation_log(room,at,source,operation,outcome,elapsed) VALUES(?,?,?,?,?,?)');
  const prune=db.prepare('DELETE FROM operation_log WHERE room=? AND seq<=(SELECT seq FROM operation_log WHERE room=? ORDER BY seq DESC LIMIT 1 OFFSET 500)');
  function note(room,source,name,outcome,elapsed=0) {
    if (!sources.has(source) || !/^[a-z][a-z0-9_:-]{0,80}$/.test(name) ||
        !['returned','proposal','cancelled','denied','error'].includes(outcome)) return;
    insert.run(room,Date.now(),source,name,outcome,Math.min(3600000,Math.max(0,Math.round(elapsed)||0)));
    prune.run(room,room);
  }
  function list(room,{limit=80,tools=false}={}) {
    if (!Number.isInteger(limit)||limit<1||limit>500) throw Error('BAD_REQUEST');
    return db.prepare(`SELECT seq,at,source,operation,outcome,elapsed FROM operation_log WHERE room=?
      ${tools?"AND source IN ('mcp','agent')":''} ORDER BY seq DESC LIMIT ?`).all(room,limit);
  }
  const clear=(room,tools=false)=>db.prepare(`DELETE FROM operation_log WHERE room=?
    ${tools?"AND source IN ('mcp','agent')":''}`).run(room).changes;
  return {note,list,clear};
}
