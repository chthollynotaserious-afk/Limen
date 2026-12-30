// A pause belongs to the owner profile, including rooms without an optional
// conversation plugin. A new signal on resume never revives an old turn.
export function socialActivity(db,room) {
  db.exec('CREATE TABLE IF NOT EXISTS social_pause(room TEXT PRIMARY KEY,paused INTEGER NOT NULL,changed INTEGER NOT NULL)');
  const row=db.prepare('SELECT paused,changed FROM social_pause WHERE room=?').get(room);
  let current=new AbortController(),changed=row?.changed??0;
  if (row?.paused) current.abort(Error('SOCIAL_PAUSED'));
  const status=()=>({paused:current.signal.aborted,changed});
  function set(paused) {
    if (typeof paused!=='boolean') throw Error('BAD_REQUEST');
    if (paused!==current.signal.aborted) {
      const at=Date.now();
      db.prepare('INSERT OR REPLACE INTO social_pause VALUES (?,?,?)').run(room,Number(paused),at);
      changed=at;
      if (paused) current.abort(Error('SOCIAL_PAUSED'));
      else current=new AbortController();
    }
    return status();
  }
  return {status,set,signal:()=>current.signal};
}
