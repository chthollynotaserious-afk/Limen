import {taskClock,absoluteTime} from '../../io/calendar.mjs';
export {taskClock};
import {randomBytes} from 'node:crypto';
import {safeText} from '../../sensitive.js';

const help=['/task add <内容> | list | done <编号> | cancel <编号> | snooze <编号> 15m',
  '/remind 10m|2h|1d|ISO日期时间 <内容> | daily HH:MM <内容> | list'];
const readable={pending:'待办',cancelled:'已取消',done:'已完成',due:'到期'};
function dueAt(input,now) {
  const [,v,unit]=input.match(/^([1-9][0-9]{0,5})(m|h|d)$/)??[];
  const due=v?now+Number(v)*({m:60000,h:3600000,d:86400000})[unit]:
    absoluteTime(input);
  if (due>now && due<=now+366*86400000) return due;
}
export function createPlugin(ctx) {
  const {timeZone,quietStart,quietEnd,dailyLimit}=ctx.config;
  const {parts,next}=taskClock(timeZone);
  const scope=ctx.service.memoryScope;
  const file=()=>scope()+'.json';
  const fresh=()=>({items:[],claims:[],version:1});
  function load() {
    const data=ctx.state.readJson(file())??fresh();
    if (data.version!==1 || !Array.isArray(data.items) || !Array.isArray(data.claims)) throw Error('TASK_DATA');
    return data;
  }
  const save=data=>ctx.state.writeJsonAtomic(file(),data);
  const list=()=>load().items.sort((a,b)=>Number(b.state==='pending')-Number(a.state==='pending') ||
    (a.due??Infinity)-(b.due??Infinity) || b.at-a.at);
  function command(text) {
    const [name,...args]=text.trim().split(/\s+/);
    const remind=['/remind','/提醒'].includes(name);
    const op=args.shift()??'list',now=ctx.now();
    if (op==='list') return list().slice(0,40).map(t=>[t.id,t.title,readable[t.state],
      t.due?parts(t.due).join(' ')+' '+timeZone:'',t.daily?'每日':'',
      ['reserved','unknown'].includes(t.delivery)?'上次通知待核对':''].filter(Boolean).join(' · ')).join('\n')||'没有待办。';
    const data=load();
    if (['cancel','done','snooze'].includes(op)) {
      const task=data.items.find(t=>t.id===args[0] && ['pending','due'].includes(t.state));
      if (!task) return '没有找到可更新的任务。';
      if (op==='snooze') {
        const due=dueAt(args[1]??'',now);
        if (!due || args.length!==2) return help[0];
        task.due=due;task.state='pending';task.delivery=null;
      } else {
        if (args.length!==1) return help[0];
        task.state=op==='done'?'done':'cancelled';
      }
      task.updated=now;save(data);return task.id+' · '+readable[task.state];
    }
    if (!remind && op!=='add') return help.join('\n');
    const daily=remind && op==='daily'?args.shift():undefined;
    const due=remind?(daily?next(now,daily):dueAt(op,now)):null;
    const title=args.join(' ');
    if (!title || title.length>240 || safeText(title)!==title || /\[CQ:|[\u0000-\u001f]/i.test(title) || (remind && !due)) return help.join('\n');
    const pending=data.items.filter(x=>['pending','due'].includes(x.state));
    if (pending.length>=100) return '已有 100 项未处理任务。';
    if (pending.some(x=>x.title===title && x.due===due)) return '已有相同任务。';
    const id=randomBytes(5).toString('hex');
    data.items=[{id,title,at:now,due,daily,state:'pending'},...pending,
      ...data.items.filter(x=>['done','cancelled'].includes(x.state)).slice(0,100)];
    save(data);
    return '已记录 '+id+(due?' · '+parts(due).join(' ')+' '+timeZone:'')+
      (due && !ctx.service.deliveryAvailable()?' · 仅工作台提醒':'');
  }
  let busy=false;
  async function tick() {
    if (busy || ctx.isBusy()) return {outcome:'idle'};
    busy=true;
    try {
      const now=ctx.now(),key=scope(),[today,time]=parts(now);
      const data=load(),task=data.items.filter(t=>t.state==='pending' && t.due && t.due<=now).sort((a,b)=>a.due-b.due)[0];
      if (!task) return {outcome:'idle'};
      const quiet=quietStart<quietEnd?time>=quietStart && time<quietEnd:
        quietStart!==quietEnd && (time>=quietStart || time<quietEnd);
      const allowed=ctx.service.deliveryAvailable();
      if (allowed && quiet && now-task.due<86400000) return {outcome:'quiet'};
      data.claims=data.claims.filter(c=>c.day===today);
      const send=allowed && !quiet && data.claims.length<dailyLimit && now-task.due<86400000;
      const ref=task.id+'-'+task.due;
      if (send) data.claims.push({ref,day:today});
      task.delivery=send?'reserved':'local';
      task.lastDue=task.due;
      if (task.daily) task.due=next(now,task.daily,today);
      else task.state='due';
      save(data);
      if (!send) return {outcome:'local'};
      let outcome='unknown';
      try {await ctx.service.remind('提醒 · '+task.title);outcome='delivered';} catch {}
      if (!ctx.signal.aborted && scope()===key) {
        const latest=load(),row=latest.items.find(t=>t.id===task.id && t.lastDue===task.lastDue);
        if (row && row.delivery==='reserved') {row.delivery=outcome;save(latest);}
      }
      return {outcome};
    } finally {busy=false;}
  }
  ctx.registerOwnerCommand({name:'tasks',match:text=>/^\/(?:task|remind|任务|提醒)(?:\s|$)/u.test(text),
    handler:async({text,sendOwner})=>sendOwner(command(text))});
  ctx.registerHelpSection({title:'任务与提醒',lines:help});
  ctx.registerStatusHook('tasks',()=>({active:list().filter(t=>t.state==='pending').length,
    due:list().filter(t=>t.state==='due').length,timeZone,delivery:ctx.service.deliveryAvailable()}));
  let previous=file();
  ctx.registerSessionHook('forgotten',()=>{
    ctx.state.writeJsonAtomic(previous,fresh());
    previous=file();
    save(fresh());
  });
  return {list,tick,start(){ctx.setInterval(tick,15000);}};
}
