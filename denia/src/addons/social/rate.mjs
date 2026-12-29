// Independently cap generation attempts, not outbound messages. Actual @ and
// media may bypass a large-group filter but spend the same inference budget.
const minute=60000,hour=60*minute;
const recent=(data,now)=>(data.started??[]).filter(t=>t>now-hour).sort((a,b)=>a-b);
function effective(data,cfg,now) {
  const rule=data.wakeLimit;
  if (!rule||rule.until&&rule.until<=now) return {mode:'inherit',minute:cfg.maxWakePerMinute,hour:cfg.maxWakePerHour};
  if (rule.mode==='exempt') return {mode:'exempt',minute:0,hour:0,until:rule.until};
  return rule;
}
export function rate(data,cfg,now) {
  const policy=effective(data,cfg,now);
  const times=recent(data,now);
  const short=times.filter(t=>t>now-minute);
  const minuteEnd=policy.minute&&short.length>=policy.minute?short[short.length-policy.minute]+minute:0;
  const hourEnd=policy.hour&&times.length>=policy.hour?times[times.length-policy.hour]+hour:0;
  const release=Math.max(minuteEnd,hourEnd);
  return {...policy,minuteUsed:short.length,hourUsed:times.length,
    blocked:!!release,recheckAt:release?Math.min(release,policy.until??Infinity):null};
}
export function reserveWake(data,cfg,now) {
  if (rate(data,cfg,now).blocked) return false;
  data.started=[...recent(data,now),now].slice(-3600);
  return true;
}
export function configureRate(data,cfg,now,args) {
  const [mode,m,h,ttl]=args;
  const bound=(s,min,max)=>/^(?:[1-9]\d{0,4}|0)$/.test(s)&&Number(s)>=min&&Number(s)<=max;
  if (mode==='inherit'&&args.length===1) delete data.wakeLimit;
  else if (mode==='temporary'&&args.length===4&&bound(m,0,60)&&bound(h,0,3600)&&bound(ttl,1,10080))
    data.wakeLimit={mode,minute:Number(m),hour:Number(h),until:now+Number(ttl)*minute};
  else if (mode==='exempt'&&(args.length===1||args.length===2&&bound(m,1,10080)))
    data.wakeLimit={mode,until:m?now+Number(m)*minute:undefined};
  else return;
  return rate(data,cfg,now);
}
