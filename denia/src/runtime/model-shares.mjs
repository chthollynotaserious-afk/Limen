import {createHash} from 'node:crypto';

// Plan only the first choice. The existing ledger, cancellation and cooldown
// checks still run on each actual call. Persist the fraction across restarts.
export function shareStore(db,room) {
  db.exec(`CREATE TABLE IF NOT EXISTS guest_model_shares(
    room TEXT NOT NULL,target TEXT NOT NULL,a TEXT NOT NULL,b TEXT NOT NULL,
    percent INTEGER NOT NULL,carry INTEGER NOT NULL,route TEXT NOT NULL,
    PRIMARY KEY(room,target)
  ) WITHOUT ROWID`);
  const put=db.prepare('INSERT OR REPLACE INTO guest_model_shares VALUES(?,?,?,?,?,50,?)');
  const advance=db.prepare('UPDATE guest_model_shares SET carry=? WHERE room=? AND target=?');
  const drop=db.prepare('DELETE FROM guest_model_shares WHERE room=? AND target=?');
  const clear=db.prepare('DELETE FROM guest_model_shares WHERE room=?');
  return {
    rows:()=>db.prepare('SELECT target,a,b,percent,carry,route FROM guest_model_shares WHERE room=?').all(room),
    set:(target,a,b,percent,signature)=>put.run(room,target,a,b,percent,signature),
    update:(target,carry)=>advance.run(carry,room,target),
    remove:target=>target===undefined?clear.run(room):drop.run(room,target),
  };
}

const category=target=>['group','private'].includes(target);
const percentage=n=>Number.isInteger(n)&&n>=0&&n<=100;
export function guestShares(settings,storage,permits,managedIdentity) {
  const route=[...(settings.routes.guest??[])];
  const fingerprint=createHash('sha256').update(JSON.stringify(route.map(id=>{
    const p=settings.providers.find(spec=>spec.id===id);
    return p?[id,p.name,p.endpoint,p.tokenEnv]:[id,managedIdentity];
  }))).digest('hex');
  const rows=new Map();
  const valid=(target,a,b,percent)=>storage && (category(target)||permits?.(target)) &&
    a!==b && route.includes(a) && route.includes(b) && percentage(percent);
  function remove(target) {
    storage?.remove(target);
    if (target===undefined) rows.clear();
    else rows.delete(target);
  }
  for (const {target,a,b,percent,carry,route} of storage?.rows()??[]) {
    if (route===fingerprint && valid(target,a,b,percent) && percentage(carry) && carry<100)
      rows.set(target,{a,b,percent,carry});
    else remove(target);
  }
  function set(target,percent,a=route[0],b=route[1]) {
    if (!valid(target,a,b,percent) || (!rows.has(target)&&rows.size>=256)) return false;
    storage.set(target,a,b,percent,fingerprint);
    rows.set(target,{a,b,percent,carry:50});
    return true;
  }
  function order(key) {
    if (!rows.size || typeof key!=='string' || !permits?.(key)) return;
    const target=rows.has(key)?key:key.split(':',1)[0];
    const rule=rows.get(target);
    if (!rule) return;
    const {a,b,percent,carry}=rule;
    if (percent===100) return [a];
    if (percent===0) return [b];
    const next=carry+percent;
    storage.update(target,next%100);
    rule.carry=next%100;
    return next>=100?[a,b]:[b,a];
  }
  // Deliberately not part of the status published through the tool service.
  function list() {
    return [...rows].filter(([key])=>category(key)||permits?.(key)).map(([target,{a,b,percent}])=>({target,a,b,percent}));
  }
  function prune() {
    for (const key of rows.keys()) if (!category(key)&&!permits?.(key)) remove(key);
  }
  return {set,order,remove,list,prune};
}

function parseRatio(text) {
  if (text==='关闭'||text==='off') return 0;
  if (/^\d{1,3}%?$/.test(text)) return Number(text.replace('%',''));
  const pair=/^(\d{1,4}):(\d{1,4})$/.exec(text);
  if (!pair) return NaN;
  return Math.round(Number(pair[1])*100/(Number(pair[1])+Number(pair[2])));
}

export function shareCommand(text,router) {
  if (!/^\/(?:weight|fastpath|模型权重|权重|比例)(?:\s|$)/u.test(text)) return;
  const shares=router?.shares;
  const help='用法 /weight group|private|group:群号|private:用户号 0-100%|3:7|reset [模型A 模型B]';
  if (!shares) return '未设置模型路由。';
  const [,target,...parts]=text.trim().split(/\s+/);
  if (!target) return shares.list().map(({target,a,b,percent})=>target+' · '+a+' '+percent+'% / '+b+' '+(100-percent)+'%')
    .join('\n')||'访客使用配置的默认顺序。'+help;
  const key=target==='全局'?'group':target==='私聊'?'private:'+parts.shift():/^[1-9]\d{4,15}$/.test(target)?'group:'+target:target;
  if (!category(key) && !/^(?:group|private):[a-zA-Z0-9_-]{1,64}$/.test(key)) return help;
  if (parts.length===1 && ['默认','reset'].includes(parts[0])) {
    shares.remove(key);
    return '已移除该范围的单独比例。';
  }
  if (![1,3].includes(parts.length) || !shares.set(key,parseRatio(parts[0]),parts[1],parts[2]))
    return '未修改。请检查允许名单和 guest 路由中的两个不同模型。'+help;
  const rule=shares.list().find(x=>x.target===key);
  return '已设置 '+key+' · '+rule.a+' '+rule.percent+'% / '+rule.b+' '+(100-rule.percent)+'%';
}
