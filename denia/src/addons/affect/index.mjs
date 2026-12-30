import {createCapture} from './capture.mjs';
import {randomBytes} from 'node:crypto';
import {safeText} from '../../sensitive.js';
import {MOOD_FEELINGS} from '../../emotion-state.js';
const help=['/mood status | events | archive | usage | report <心绪> <触发原因> | veto | rollback',
  '/feedback good|improve <反馈> | list | approve|remove <编号> | clear'];
const clean=s=>s&&s.trim()&&s.length<=140&&safeText(s)===s&&!/[\p{C}]|\*\*\*/u.test(s);
export function createPlugin(ctx) {
  const port=ctx.service;
  function load() {
    const data=ctx.state.readJson('feedback.json');
    return data?.scope===port.memoryScope()?port.filter(data.items):[];
  }
  const save=items=>ctx.state.writeJsonAtomic('feedback.json',{scope:port.memoryScope(),items:items.slice(-80)});
  function execute({text}) {
    const [cmd,op='status',arg,...rest]=text.split(/\s+/);
    if (cmd==='/feedback') {
      const list=load();
      if (op==='list'||op==='status') return list.slice(-25).map(x=>[x.id,x.kind,x.approved?'已确认':'候选',x.text].join(' · ')).join('\n')||'暂无反馈。';
      if (op==='clear') {save([]);return '已清除反馈。';}
      const body=[arg,...rest].join(' ').trim();
      if (['good','improve'].includes(op)&&clean(body)&&port.filter([{text:body}]).length) {
        const row={id:randomBytes(5).toString('hex'),at:ctx.now(),kind:op,text:body,approved:false};
        list.push(row);save(list);return '反馈待审核 '+row.id;
      }
      const entry=list.find(item=>item.id===arg);
      if (!entry) return help[1];
      if (op==='approve') entry.approved=true;
      else if (op==='remove') list.splice(list.indexOf(entry),1);
      else return help[1];
      save(list);return '已更新。';
    }
    if (['status','events','archive','usage'].includes(op)) return JSON.stringify(port.inspect(op)??'未启用。').slice(0,3600);
    if (!ctx.config.reports) return '心绪上报未开放。';
    if (op==='report' && (!MOOD_FEELINGS.includes(arg)||!clean(rest.join(' ')))) return '可用心绪 '+MOOD_FEELINGS.join('、');
    if (!['veto','rollback','report'].includes(op)) return help[0];
    return port.record(op,arg,rest.join(' '))?.ok?'已处理。':'未更新，请检查独立演化状态和冷却期。';
  }
  ctx.registerOwnerCommand({name:'affect:manage',match:(s,c)=>c.isOwner&&c.kind==='private'&&/^\/(?:mood|feedback)(?:\s|$)/.test(s),
    handler:async c=>{await c.sendOwner(execute(c));return {handled:true};}});
  ctx.registerSessionHook('forgotten',()=>save([]));
  if (ctx.config.feedback) ctx.registerPromptHook(()=>{
    const hints=load().filter(x=>x.approved).slice(-4).map(x=>[x.kind,x.text]);
    return hints.length?JSON.stringify({ownerFeedback:hints}):'';
  },{reference:true});
  ctx.registerHelpSection({title:'心绪与反馈',lines:help});
  ctx.registerStatusHook('affect',()=>({reports:ctx.config.reports,feedback:load().length}));
  const capture=ctx.config.capture?createCapture(ctx):null;
  return {capture,view:()=>({capture:Boolean(capture),feelings:ctx.config.reports?MOOD_FEELINGS:[],feedback:load(),status:port.inspect('status'),events:port.inspect('events'),usage:port.inspect('usage')})};
}
