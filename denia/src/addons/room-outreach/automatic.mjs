import {safeText} from '../../sensitive.js';

export function autonomousRooms(ctx,{state,record,drafts,targets,maxAge=86400000}) {
  const ports=ctx.service,config=ctx.config;
  const permitted=config.automatic && config.delivery && !!ports.automation;
  let enabled=!!permitted,paused=false,revision=0;
  const armed=new Map(),attempted=new Map();
  const clock=new Intl.DateTimeFormat('en-GB',{timeZone:config.timeZone,hour:'2-digit',hourCycle:'h23'});
  const eligible=(key,at)=>{
    const seen=ports.roomActivity(key);
    if (drafts.get(key)?.expires<=at) drafts.delete(key);
    if (!enabled || paused || !armed.has(key) || !seen || drafts.has(key) || ctx.isBusy() || ctx.signal.aborted) return;
    const hour=Number(clock.format(at));
    if (hour<config.startHour || hour>=config.endHour) return;
    const elapsed=at-Math.max(seen.at,armed.get(key));
    if (elapsed<config.idleMinutes*60000 || at-seen.at>maxAge || attempted.get(key)===seen.revision) return;
    const day=new Date(at).toISOString().slice(0,10);
    if (state.days[key]?.day===day || Object.values(state.days).filter(x=>x.day===day).length>=config.dailyLimit) return;
    return {seen,day};
  };
  async function tick() {
    for (const key of armed.keys()) {
      const at=ctx.now();
      const initial=eligible(key,at);
      if (!initial) continue;
      const {seen,day}=initial,consent=revision;
      const prompt='写一句适合'+(key.startsWith('group:')?'群里大家':'普通朋友')+
        '的自然问候，不涉及个人信息、地点、人物、私事或网址。不要假装知道对方在做什么，不打扰时只输出 SKIP。';
      let text;
      try {text=(await ports.generatePublic(key,prompt)).trim();}
      catch {if (consent===revision) attempted.set(key,seen.revision);return;}
      if (revision!==consent) return;
      const live=eligible(key,ctx.now());
      attempted.set(key,seen.revision);
      if (!live || live.day!==day || live.seen.revision!==seen.revision || !text || text.length>80 ||
          safeText(text)!==text || /SKIP|[\r\n@]|https?:|www\.|\d{4}|^\s*\/|主人|日记|私聊|密码|密钥|\[CQ:|地址|账号/iu.test(text)) return;
      record(key,day,'claimed');
      try {await ports.sendApproved(key,text,seen.revision);}
      catch {record(key,day,'unknown');return;}
      record(key,day,'confirmed');
      return;
    }
  }
  if (permitted) ctx.setInterval(tick,60000);
  function status() {
    const chosen=[...armed.keys()];
    return {permitted:!!permitted,enabled,paused,allowed:[...targets],targets:chosen,
      effectiveTargets:enabled&&!paused?chosen.filter(key=>ports.roomActivity(key)):[],
      timeZone:config.timeZone,startHour:config.startHour,endHour:config.endHour,dailyLimit:config.dailyLimit,
      idleMinutes:config.idleMinutes};
  }
  function manage(key,verb,...rest) {
    const invalid='用法 /room auto <会话> on|off · status|pause|resume|enable|disable · setTargets <会话...>|none';
    if (key==='setTargets') {
      const list=verb==='none'&&!rest.length?[]:[verb,...rest];
      if (!permitted||list.some(k=>!targets.has(k))) return '仅允许配置中已授权的问候目标。';
      revision++;
      const now=ctx.now();
      armed.clear();
      for (const target of list) armed.set(target,now);
      return JSON.stringify(status());
    }
    if (rest.length) return invalid;
    if (verb===undefined) {
      if (!key||key==='status') return JSON.stringify(status());
      if (key==='disable') enabled=false;
      else if (key==='pause') paused=true;
      else if (key==='resume'&&permitted) paused=false;
      else if (key==='enable'&&permitted) enabled=true;
      else return permitted?invalid:'未授权自动投递。';
      revision++;
      if (key==='enable'||key==='resume') for (const target of armed.keys()) armed.set(target,ctx.now());
      return JSON.stringify(status());
    }
    if (!targets.has(key) || !['on','off'].includes(verb)) return invalid;
    if (verb==='off') {revision++;armed.delete(key);return '该会话已关闭自主问候。';}
    if (!enabled || paused || !ports.roomActivity(key)) return '请先启用并恢复自主问候，确认后台、投递和近期互动均可用。';
    revision++;
    armed.set(key,ctx.now());
    return '本次运行允许向 '+key+' 自主问候。重启后自动取消。';
  }
  const clear=()=>{revision++;armed.clear();attempted.clear();drafts.clear();};
  ctx.onDispose(clear);
  ctx.registerSessionHook('forgotten',clear);
  return {manage,status,count:()=>armed.size};
}
