import {createHash} from 'node:crypto';
import {absoluteTime} from '../io/calendar.mjs';

const normalize=text=>text.normalize('NFKC').replace(/\s+/gu,'').toLowerCase();
const hash=(room,body)=>createHash('sha256').update(JSON.stringify([room,normalize(body)])).digest('hex');
const date=(value,fallback)=>value===undefined?fallback:absoluteTime(value);
const max=1000;
// No second copy of chat history. A receipt refers to a confirmed turn,
// or to a digest when retention of sent text was not enabled.
export function deliveryLog(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS text_delivery(
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL,room TEXT NOT NULL,
    at INTEGER NOT NULL,origin TEXT NOT NULL,turn INTEGER, body TEXT, proof TEXT NOT NULL,
    external TEXT,state TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS delivery_scope ON text_delivery(owner,room,id DESC);`);
  const add=db.prepare(`INSERT INTO text_delivery(owner,room,at,origin,turn,body,proof,state)
    VALUES(?,?,?,?,?,?,?,'unknown')`);
  const confirm=db.prepare("UPDATE text_delivery SET state='accepted', external=? WHERE id=? AND state='unknown'");
  const trim=db.prepare(`DELETE FROM text_delivery WHERE owner=? AND room=? AND id IN
    (SELECT id FROM text_delivery WHERE owner=? AND room=? ORDER BY id DESC LIMIT -1 OFFSET ?)`);
  const remove=db.prepare('DELETE FROM text_delivery WHERE room=? OR owner=?');
  const read=db.prepare(`SELECT d.id,d.at,d.proof,d.state,d.external,d.origin,d.turn,
    COALESCE(d.body,CASE WHEN u.seq IS NULL AND d.state='accepted' THEN t.answer END) AS content
    FROM text_delivery d LEFT JOIN turns t ON d.turn=t.seq AND d.room=t.room
    LEFT JOIN unconfirmed u ON t.seq=u.seq
    WHERE d.owner=? AND d.room=? ORDER BY d.id DESC LIMIT ?`);
  function reserve(owner,room,body,{origin,seq,keep=false}) {
    const {lastInsertRowid:id}=add.run(owner,room,Date.now(),origin,seq??null,keep&&!seq?body:null,hash(room,body));
    trim.run(owner,room,owner,room,max);
    return result=>{
      const external=String(result?.messageId??'');
      confirm.run(/^[\w.-]{1,80}$/.test(external)?external:null,id);
    };
  }
  function verify(owner,room,{text,exact=false,since,until,delivery},queued=[]) {
    const start=date(since,0),end=date(until,Number.MAX_SAFE_INTEGER);
    if (typeof text!=='string'||!text.trim()||text.length>2000||!Number.isFinite(start)||!Number.isFinite(end)||start>end)
      throw Error('BAD_REQUEST');
    const proof=hash(room,text),word=normalize(text);
    const matches=body=>exact?normalize(body)===word:normalize(body).includes(word);
    const rows=read.all(owner,room,max);
    const receipts=[];
    let incomplete=false;
    for (const r of rows) {
      if ((!delivery&&r.origin!=='chat')||r.at<start||r.at>end) continue;
      if (r.proof===proof || (!exact&&r.content&&matches(r.content))) {
        receipts.push({at:r.at,origin:r.origin,seq:r.turn,external:r.external,state:r.state});
      } else if (!exact&&!r.content) incomplete=true;
    }
    const scheduled=queued.filter(q=>q.due>=start && q.due<=end && q.texts.some(matches))
      .map(({id,due})=>({id,due}));
    const accepted=receipts.some(r=>r.state==='accepted');
    const truncated=rows.length===max&&rows.at(-1).at>=start;
    return {status:accepted?'sent':receipts.length?'unknown':scheduled.length?'queued':
      incomplete||truncated||!rows.length?'out_of_coverage':'not_found',
      receipts:receipts.slice(0,20),scheduled,partial:incomplete||truncated,scope:delivery?'confirmed-channel-and-outbox':'chat-replies',
      warning:'仅覆盖本地通道记录与已批准的排期。受理不代表对方已读。查无证据不能断言未发送。'};
  }
  return {reserve,verify,clear:room=>remove.run(room,room)};
}
