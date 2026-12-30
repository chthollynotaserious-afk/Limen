import {safeText} from '../../sensitive.js';
import {reserveWake} from './rate.mjs';

const maximum=1200;
const valid=(s,max)=>s.length<=max && safeText(s)===s && !/[\x00-\x1f\x7f]/u.test(s);
export function background(ctx,{load,save,modeOf}) {
  // Notes are addressed to the owner preview only. They are never persisted
  // or passed to the automatic reply path, including after a pause/resume.
  const notes=new Map();
  let signal;
  function clear(key) {
    clearTimeout(notes.get(key)?.timer);
    notes.delete(key);
  }
  const clearAll=()=>{for (const k of notes.keys()) clear(k);};
  ctx.onDispose(()=>{clearAll();signal?.removeEventListener('abort',clearAll);});
  function view(key) {
    const data=load(key);
    return {key,exists:!!data.initial,text:data.initial?.text??'',createdAt:data.initial?.createdAt??0,
      updatedAt:data.initial?.updatedAt??0,maxChars:maximum,opened:!!data.opened,noteUntil:notes.get(key)?.until??0};
  }
  function update(key,data,value) {
    if (value==='clear') {
      delete data.initial;
      save(key,data);
      return '已删除开场背景。';
    }
    const text=value.startsWith('set ')?value.slice(4):'';
    if (!text || !valid(text,maximum)) return '请使用 set 和 1 至 1200 字的公开背景，或使用 clear。';
    data.initial={text,createdAt:data.initial?.createdAt??ctx.now(),updatedAt:ctx.now()};
    save(key,data);
    return data.opened?'已保存开场背景，结束当前话题后生效。':'已保存开场背景，下次首次唤醒时生效。';
  }
  function notify(key,value) {
    if (!value || !valid(value,500)) return '请输入 1 至 500 字的后台提醒。';
    const state=ctx.service.roomDraft.active(key);
    if (!state) return '当前无法接收提醒。';
    if (signal!==state) {
      signal?.removeEventListener('abort',clearAll);
      clearAll();
      signal=state;
      signal.addEventListener('abort',clearAll,{once:true});
    }
    clear(key);
    notes.set(key,{text:value,until:ctx.now()+300000,timer:setTimeout(()=>clear(key),300000).unref()});
    return '已记录后台提醒。仅用于五分钟内下一次手动起草，不会自动发送。';
  }
  async function preview(key,data,reason) {
    if (!valid(reason,240)) return '起草要求最多 240 字，不能包含敏感信息。';
    const generate=ctx.service.roomDraft.begin(key);
    if (modeOf(data)==='silent'||!generate) return '当前处于静默、接管、暂停状态或未配置模型，未起草。';
    const now=ctx.now();
    if (!reserveWake(data,ctx.config,now)) {
      ctx.service.limit('ROOM_WAKE_LIMIT');
      return '已达到唤醒上限，未起草。';
    }
    save(key,data);
    const pending=notes.get(key);
    clear(key);
    const note=pending?.until>now?pending.text:undefined;
    const rows=data.messages.filter(m=>m.seq>(data.closedAt??0)).slice(-8).map(m=>[m.sender,m.text.slice(0,200)]);
    try {
      const body=await generate({rows,note,reason,initial:data.opened?undefined:data.initial?.text,guide:data.rules?.guide});
      const text=typeof body==='string'?safeText(body.trim()).slice(0,1800):'';
      if (!text || text==='[SILENT]' || note && text.includes(note)) return '本次无可用草稿，未发送。';
      return '仅供主人审核 · '+key+' · 未发送\n'+text;
    } catch {return '起草已中断，未发送。';}
  }
  return {clear,clearAll,view,update,notify,preview};
}
