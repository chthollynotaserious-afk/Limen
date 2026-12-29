import {safeText} from '../sensitive.js';

// Gateway history is untrusted quoted context, kept apart from the owner's
// confirmed turn stream. It cannot trigger a command, a job or a memory write.
export function channelArchive(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS channel_archive(
    room TEXT NOT NULL, event TEXT NOT NULL, at INTEGER NOT NULL, mine INTEGER NOT NULL,
    sender TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(room,event)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS channel_by_time ON channel_archive(room,at);`);
  const insert=db.prepare(`INSERT OR IGNORE INTO channel_archive VALUES (?,?,?,?,?,?)`);
  const existing=db.prepare('SELECT 1 FROM turns WHERE room=? AND event=?');
  const recent=db.prepare(`SELECT at,mine,sender,body FROM channel_archive WHERE room=? AND body<>'' AND at>=?
    ORDER BY at DESC,event DESC LIMIT ?`);
  const trim=db.prepare(`DELETE FROM channel_archive WHERE room=? AND event IN
    (SELECT event FROM channel_archive WHERE room=? ORDER BY at DESC,event DESC LIMIT -1 OFFSET 1000)`);
  return {
    import(room,items) {
      if (!Array.isArray(items) || items.length>100) throw Error('ARCHIVE_LIMIT');
      db.exec('BEGIN IMMEDIATE');
      let count=0;
      try {
        for (const {event,at,mine,sender,text} of items) {
          if (typeof event!=='string' || !/^-?\d{1,20}$/.test(event) || !Number.isSafeInteger(at) ||
              typeof mine!=='boolean' || !/^\d{5,16}$/.test(sender) || typeof text!=='string' ||
              !text.trim() || text.trimStart().startsWith('/') || existing.get(room,event)) continue;
          count+=insert.run(room,event,at,+mine,sender,safeText(text.slice(0,2000))).changes;
        }
        trim.run(room,room);
        db.exec('COMMIT');
        return {imported:count};
      } catch(error) {db.exec('ROLLBACK');throw error;}
    },
    recent:(room,count=12,since=0)=>recent.all(room,since,count).reverse(),
    has:(room,event)=>!!db.prepare('SELECT 1 FROM channel_archive WHERE room=? AND event=? AND mine=0').get(room,event),
    clear:room=>db.prepare("UPDATE channel_archive SET body='',sender='' WHERE room=?").run(room),
  };
}
