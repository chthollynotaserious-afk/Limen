import {morningGreeting} from './morning.mjs';
import {autonomousRooms} from './automatic.mjs';
import {randomUUID} from 'node:crypto';
import {safeText} from '../../sensitive.js';

// Drafts live for one activation only. A delivery claim survives restarts.
// No transcripts, owner identity or recipient names are sent to the model.
const dayAt=at=>new Date(at).toISOString().slice(0,10);
export function createPlugin(ctx) {
  const ports=ctx.service;
  const targets=new Set(ctx.config.targets);
  const drafts=new Map();
  const state=ctx.state.readJson('deliveries.json')??{scope:ports.roomScope,days:{}};
  if (state.scope!==ports.roomScope || !state.days || typeof state.days!=='object') {
    throw new Error('OUTREACH_ACCOUNT_MISMATCH');
  }
  const usage='/room draft <会话> · /room send <会话> <确认码> · /room discard <会话>';
  function current(key) {
    const draft=drafts.get(key);
    if (!draft) return;
    if (ctx.now()>=draft.expires || ports.roomActivity(key)?.revision!==draft.revision) {
      drafts.delete(key);
      return;
    }
    return draft;
  }
  function record(key,day,outcome) {
    state.days[key]={day,outcome};
    ctx.state.writeJsonAtomic('deliveries.json',state);
  }
  const automatic=autonomousRooms(ctx,{state,record,drafts,targets});
  const morning=ctx.config.morning&&morningGreeting(ctx,{state,save:()=>ctx.state.writeJsonAtomic('deliveries.json',state)});
  async function execute({text,signal}) {
    const [,verb,key,code,extra]=text.trim().split(/\s+/);
    if (verb==='morning') return morning?morning.manage(...text.trim().split(/\s+/).slice(2)):'未配置早安问候。';
    if (verb==='auto') return automatic.manage(...text.trim().split(/\s+/).slice(2));
    if (!targets.has(key) || extra || !['draft','discard','send'].includes(verb)) return usage;
    if (verb==='discard') {
      drafts.delete(key);
      return '已撤回草稿。';
    }
    const day=dayAt(ctx.now());
    if (state.days[key]?.day===day) return '今天已尝试过投递，避免重复发送。';
    const seen=ports.roomActivity(key);
    if (!seen) return '该会话最近没有互动，或目前不适合打扰。';
    if (verb==='draft') {
      const kind=key.startsWith('group:')?'群聊中的大家':'一位普通好友';
      const prompt='为'+kind+'拟一句简短自然的公开问候，只输出正文。不要提及私人经历、姓名、账号、时间、地点或链接。无法确定时输出 SKIP。';
      let body;
      try {body=(await ports.generatePublic(key,prompt)).trim();}
      catch {return '未生成有效草稿。';}
      signal.throwIfAborted();
      if (!body || body==='SKIP' || body.length>120 || safeText(body)!==body ||
          /[\r\n@]|https?:|www\.|\d{5}|^\s*\/|主人|日记|私聊|密码|密钥/iu.test(body)) {
        return '已跳过不适合公开的内容。';
      }
      const id=randomUUID().slice(0,8);
      drafts.set(key,{body,id,revision:seen.revision,expires:ctx.now()+300000});
      return key+' 草稿\n'+body+(ctx.config.delivery?'\n五分钟内确认可发送 /room send '+key+' '+id:'\n当前仅预览。');
    }
    if (!ctx.config.delivery) return '当前仅预览。';
    const draft=current(key);
    if (!draft || !code || draft.id!==code) return '草稿已失效或确认码不匹配。';
    signal.throwIfAborted();
    drafts.delete(key);
    record(key,day,'claimed');
    try {await ports.sendApproved(key,draft.body,draft.revision);}
    catch {record(key,day,'unknown');return '结果未确认，不会自动重发。';}
    record(key,day,'confirmed');
    return '已按确认内容投递。';
  }
  ctx.registerOwnerCommand({
    name:'room-outreach:manage',
    match:(text,call)=>call.kind==='private' && call.isOwner && /^\/room(?:\s|$)/.test(text),
    handler:async call=>{await call.sendOwner(await execute(call));return {handled:true};},
  });
  ctx.registerHelpSection({title:'会话问候',lines:[usage,...(morning?['/room morning status|test|on|off · approve <确认码>']:[]),'/room auto <会话> on|off · status|pause|resume|enable|disable · setTargets <会话...>|none']});
  ctx.registerStatusHook('outreach',()=>({delivery:ctx.config.delivery,targets:targets.size,armed:automatic.count(),
    drafts:[...drafts.keys()].filter(key=>current(key)).length}));
  ctx.onDispose(()=>drafts.clear());
  return {status:()=>({...automatic.status(),...(morning?{morning:morning.status()}: {})})};
}
