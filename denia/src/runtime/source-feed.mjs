import {safeText} from '../sensitive.js';

const types=new Map([
  ['web-explore',{read:'网页阅读'}],
  ['twitter',{read:'推文阅读',follow:'已关注公开账号',unfollow:'已取消关注',watch:'加入本地观察列表',unwatch:'移出本地观察列表'}],
  ['bili',{like:'评论点赞已受理',publish:'动态发布已受理',reply:'评论回复已受理'}],
  ['qzone',{publish:'动态发布已受理',comment:'评论已受理',like:'点赞已受理'}],
]);

// No platform IDs, private text, attachments, account or recipient identifiers.
export function sourceFeed(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS source_events (
      seq INTEGER PRIMARY KEY, room TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
      summary TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS feed_room ON source_events(room, seq);`);
  function append(room,source,kind,title) {
    const labels=types.get(source);
    if (!labels||!Object.hasOwn(labels,kind)) throw Error('INVALID_SOURCE_EVENT');
    const item=kind==='read'?safeText(title??'').replace(/[\p{C}]/gu,' ').slice(0,100).trim():'';
    if (kind==='read' && !item) return;
    const summary=labels[kind]+(item?' · '+item:'');
    db.prepare('INSERT INTO source_events(room,source,kind,summary,at) VALUES (?,?,?,?,?)')
      .run(room,source,kind,summary,Date.now());
    db.prepare(`DELETE FROM source_events WHERE room=? AND seq < (
      SELECT seq FROM source_events WHERE room=? ORDER BY seq DESC LIMIT 1 OFFSET 199)`).run(room,room);
  }
  function list(room,enabled,{limit=50,source,query='',accounts=true}={}) {
    if (!Number.isInteger(limit)||limit<1||limit>200 || typeof query!=='string'||query.length>120 ||
      (source!==undefined && !types.has(source))) throw Error('BAD_REQUEST');
    const term=query.trim().toLowerCase();
    return db.prepare('SELECT at,source,kind,summary FROM source_events WHERE room=? ORDER BY seq DESC LIMIT 200')
      .all(room).filter(r=>enabled(r.source) && (!source || source===r.source) && (accounts || r.kind==='read') &&
        r.summary.toLowerCase().includes(term)).slice(0,limit)
      .map(r=>({...r,ts:new Date(r.at).toISOString(),summary:safeText(r.summary)}));
  }
  return {append,list,clear:room=>db.prepare('DELETE FROM source_events WHERE room=?').run(room)};
}
