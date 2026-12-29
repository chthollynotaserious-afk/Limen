import {createHash} from 'node:crypto';
import {safeText} from '../sensitive.js';

const codes=/^[A-Z][A-Z0-9_]{1,74}$/;
const bad=()=>{throw Error('BAD_REQUEST');};
const clean=(value,limit)=>{
  if (typeof value!=='string'||!value.trim()||value.length>limit||/[\p{C}]|\[CQ:/iu.test(value)||value!==safeText(value)) bad();
  return value.trim();
};
const messages={
  DESKTOP_WINDOW_IDLE:'受托应用已停下。如需关闭，请先在桌面任务页核对状态并批准关闭。',
  DESKTOP_WINDOW_CLOSED:'被观察的应用窗口已关闭。',
  DESKTOP_WINDOW_UNKNOWN:'未能核对受托应用的状态，已停止本次观察。',
  MODEL_TIMEOUT:'推理超过等待时间。请检查提供方响应时间及超时设置。',
  MODEL_BUDGET:'模型用量达到预设上限。',MODEL_COOLDOWN:'推理提供方暂时冷却。',
  MODEL_UNAVAILABLE:'当前场景的推理服务不可用。',ROOM_WAKE_LIMIT:'有会话达到唤醒限额，可在消息页查看下一次开放时间。',
  OUTBOX_LIMIT:'发件箱已达到每日发送上限。',DELIVERY_UNKNOWN:'通道未返回可核对的回执。请在重发之前核对目标会话。',
  MEMORY_CARDS_80:'记忆卡已使用超过八成，可检查候选与重复卡片。',
  MEMORY_CARDS_95:'记忆卡即将满额，请清理不再需要的卡片。',
  MEMORY_CARDS_FULL:'记忆卡已满，新卡片暂停写入。已有卡片已保留。',
};
export function noticeCode(first) {
  const value=String(first??'');
  const hook=value.match(/^\[plugin:([a-z][a-z0-9-]{0,39})\]\[([a-zA-Z]{1,16})\] (timeout|failed)$/);
  if (hook) return hook.slice(1).join('_').toUpperCase().replaceAll('-','_');
  return codes.test(value)&&/(?:DESKTOP_WINDOW_|LIMIT|FAILED|TIMEOUT|COOLDOWN|MISMATCH|UNKNOWN|UNAVAILABLE|BUDGET|UNCONFIRMED|MEMORY_CARDS)/.test(value)?value:null;
}

// One row per issue and owner. Cooldown only suppresses repeated attention,
// never authorization checks, retries, budget accounting or error reporting.
export function noticeInbox(db,room) {
  db.exec(`CREATE TABLE IF NOT EXISTS private_notices (
    room TEXT NOT NULL,code TEXT NOT NULL,body TEXT NOT NULL,started INTEGER NOT NULL,
    last INTEGER NOT NULL,shown INTEGER NOT NULL,total INTEGER NOT NULL,seen INTEGER NOT NULL,
    muted INTEGER NOT NULL,PRIMARY KEY(room,code)
  ) WITHOUT ROWID;`);
  const get=db.prepare('SELECT * FROM private_notices WHERE room=? AND code=?');
  const save=db.prepare('INSERT OR REPLACE INTO private_notices VALUES (?,?,?,?,?,?,?,?,?)');
  const trim=db.prepare(`DELETE FROM private_notices WHERE room=? AND muted=0 AND code IN
    (SELECT code FROM private_notices WHERE room=? AND muted=0 ORDER BY last DESC LIMIT -1 OFFSET 100)`);
  const list=()=>db.prepare('SELECT code,body,started,last,shown,total,seen,muted FROM private_notices WHERE room=? ORDER BY last DESC').all(room);
  function raise(code,body=messages[code]??code,now=Date.now()) {
    if (typeof code!=='string'||!codes.test(code)) bad();
    const prior=get.get(room,code);
    const cooled=prior&&now-prior.shown<600000;
    const show=!prior?.muted&&!cooled;
    save.run(room,code,clean(body,500),prior?.started??now,now,show?now:prior.shown,(prior?.total??0)+1,
      show?0:prior.seen,prior?.muted??0);
    trim.run(room,room);
    return {code,muted:!!prior?.muted,suppressed:!show,local:true};
  }
  function change(input) {
    const {action,code}=input??{};
    if (action==='timeout') {
      if (typeof code!=='string'||!/^[a-zA-Z0-9_.-]{1,63}$/.test(code)) bad();
      return raise('TIMEOUT_'+code.toUpperCase().replace(/[.-]/g,'_'),clean(input.message??'操作超时',300));
    }
    if (action==='notify') {
      const text=clean(input.message,400);
      const body=input.title?clean(input.title,80)+' · '+text:text;
      const key=createHash('sha256').update(body).digest('hex').slice(0,20).toUpperCase();
      return raise('NOTICE_'+key,body);
    }
    if (action==='capacity') {
      if (!Number.isFinite(input.percent)||input.percent<0||input.percent>999) bad();
      return input.percent<80?{skipped:true}:raise(input.percent>=100?'MEMORY_CARDS_FULL':
        input.percent>=95?'MEMORY_CARDS_95':'MEMORY_CARDS_80');
    }
    if (typeof code!=='string'||!codes.test(code)||!['ack','mute','unmute'].includes(action)) bad();
    const row=get.get(room,code);
    if (!row) bad();
    if (action==='mute'&&!row.muted&&list().filter(r=>r.muted).length>=64) bad();
    const muted=action==='ack'?row.muted:+(action==='mute');
    db.prepare('UPDATE private_notices SET seen=1,muted=?,shown=? WHERE room=? AND code=?')
      .run(muted,action==='unmute'?0:row.shown,room,code);
    return {code,muted:!!muted};
  }
  const clear=key=>db.prepare('DELETE FROM private_notices WHERE room=?').run(key);
  return {raise,change,list,clear};
}
