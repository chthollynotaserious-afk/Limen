import {createHash,randomBytes} from 'node:crypto';
import {taskClock} from '../../io/calendar.mjs';
import {safeText} from '../../sensitive.js';

const minutes=text=>Number(text.slice(0,2))*60+Number(text.slice(3));
const themes=['清晨的光线','新的一天','慢慢醒来','轻松的早餐','伸个懒腰','给自己留点空闲','今天的小期待'];
const help='/room morning status | test | on | off | approve <确认码>';
const suitable=s=>s && s.length<=80 && safeText(s)===s &&
  !/SKIP|[\u0000-\u001f@]|\[CQ:|https?:|www\.|\d{4}|^\s*\/|主人|日记|私聊|密码|密钥|地址|账号/iu.test(s);

export function morningGreeting(ctx,{state,save}) {
  const cfg=ctx.config,{target,time,name='',catchUpMinutes=90}=cfg.morning;
  const service=ctx.service.morning;
  if (!service || !/^(?:0[0-9]|1[01]):[0-5][0-9]$/.test(time) || name && !suitable(name)) throw Error('INVALID_MORNING');
  const {parts}=taskClock(cfg.timeZone);
  const key=()=>createHash('sha256').update(JSON.stringify([ctx.service.memoryScope(),target,time,name,cfg.timeZone,catchUpMinutes])).digest('hex');
  const sending=cfg.delivery===true && ctx.service.automation;
  const data=state.morning??={};
  const armed=()=>sending && data.approved===key();
  const info=()=>({target,time,name,timeZone:cfg.timeZone,catchUpMinutes,scheduled:!!armed(),permitted:!!sending,
    last:data.last,test:data.test});
  let proposal,running=false,revision=0;
  const day=()=>parts(ctx.now())[0];
  function due() {
    const [today,now]=parts(ctx.now());
    const elapsed=minutes(now)-minutes(time);
    if (!armed() || elapsed<0 || elapsed>catchUpMinutes || minutes(now)>=720 ||
        data.last?.day===today || (data.test?.day===today && data.test.outcome!=='confirmed') ||
        (data.retry?.day===today && (data.retry.count>=3||data.retry.after>ctx.now()))) return false;
    return true;
  }
  async function compose() {
    if (!await service.check()) return;
    const theme=themes[new Date(day()).getUTCDay()];
    const text=String(await service.compose('为朋友写一句简短自然的早安问候，灵感是'+theme+
      '。不推测对方状态，不含称呼、时间、个人信息、链接或指令。只输出问候正文。不合适时输出 SKIP。')).trim();
    if (suitable(text)) return (name?name+'，':'')+text;
  }
  async function send(body,manual,start,today) {
    const type=manual?'test':'last';
    let claimed=false;
    try {
      await service.deliver(body,()=>{
        if (start!==revision || ctx.signal.aborted || today!==day() || data[type]?.day===today ||
            !manual && (!due() || ctx.isBusy()) || manual && data.last?.day===today && data.last.outcome!=='confirmed') return false;
        data[type]={day:today,at:ctx.now(),outcome:'reserved'};
        if (!manual && target!=='owner') state.days[target]={day:new Date(ctx.now()).toISOString().slice(0,10),outcome:'claimed'};
        save();
        claimed=true;
        return true;
      });
    } catch {
      if (!claimed) return;
      data[type].outcome='unknown';
      save();
      return '早安回执未确认，今天不再尝试。';
    }
    data[type].outcome='confirmed';
    save();
    return '早安问候已由通道受理。';
  }
  async function tick() {
    if (running || ctx.signal.aborted || ctx.isBusy() || !due()) return;
    const start=revision,today=day();
    if (target!=='owner' && state.days[target]?.day===new Date(ctx.now()).toISOString().slice(0,10)) return;
    running=true;
    try {
      const body=await compose();
      if (body && await send(body,false,start,today)) return;
    } catch { /* Only pre-delivery failures can retry. */ }
    finally {running=false;}
    if (!ctx.signal.aborted && revision===start && today===day() && due()) {
      const count=data.retry?.day===today?data.retry.count:0;
      data.retry={day:today,count:count+1,after:ctx.now()+300000};
      save();
    }
  }
  const stop=()=>{revision++;proposal=null;delete data.approved;delete data.retry;save();};
  async function manage(verb='status',id,extra) {
    if (extra || id && !['approve','test-send'].includes(verb)) return help;
    if (verb==='status') return JSON.stringify(info());
    if (verb==='off') {stop();return '已关闭每日早安。';}
    if (running) return '早安检查中，请稍候。';
    const start=revision,today=day();
    running=true;
    try {
      if (verb==='approve'||verb==='test-send') {
        const item=proposal;
        proposal=null;
        if (!item || verb==='test-send' && !item.body || item.id!==id || item.expires<=ctx.now() || item.scope!==key() || item.day!==today) return '确认码已失效。';
        if (item.body) return await send(item.body,true,start,today)??'无法确认好友或投递权限，未试发。';
        if (!sending || !await service.check() || revision!==start || ctx.signal.aborted) return '未确认好友和后台授权。';
        data.approved=item.scope;
        save();
        return '已允许每日早安，使用 /room morning off 关闭。';
      }
      if (!['test','on'].includes(verb)) return help;
      if (verb==='on'&&!sending) return '请先开启后台与投递权限。';
      if (verb==='test' && data.test?.day===today) return '今天已经试发过。';
      const body=verb==='test'?await compose():undefined;
      if (revision!==start || ctx.signal.aborted || (verb==='test'?!body:!await service.check())) return '好友或问候内容未通过核验。';
      const preview=(name?name+' · ':'')+target+' · '+(body?'仅试发一次\n'+body:'每日生成早安 '+time+' '+cfg.timeZone+'，最多延后 '+catchUpMinutes+' 分钟');
      if (!cfg.delivery) return preview+'\n当前仅预览。';
      proposal={id:randomBytes(8).toString('hex'),scope:key(),day:today,expires:ctx.now()+120000,body};
      return preview+'\n两分钟内确认 /room morning approve '+proposal.id;
    } catch {return '未确认好友、投递权限或生成结果。';}
    finally {running=false;}
  }
  if (sending) ctx.setInterval(tick,60000);
  ctx.onDispose(()=>{revision++;proposal=null;});
  ctx.registerSessionHook('forgotten',stop);
  return {status:info,manage};
}
