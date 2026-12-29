import {guestReply} from '../runtime/guest.mjs';
import {abortable} from '../abortable.mjs';

// This port has no delivery capability. The selector and the public identity
// come from the core. A draft never reads owner prompts, tools or notes.
export function guestDraft({ctx,allowed,live,chat,publicPersona,silenced,socialSignal}) {
  function active(key) {
    live();
    if (!ctx.config.targets.includes(key)||!allowed.has(key)) throw Error('ROOM_TARGET_DENIED');
    const state=socialSignal?.();
    return !state?.aborted && !silenced(key)?state:undefined;
  }
  function begin(key) {
    const state=active(key);
    if (!state || !chat) return;
    const signal=AbortSignal.any([live(),state]);
    let used=false;
    return async({initial,guide,note,rows,reason})=>{
      if (used || !active(key)) throw Error('DRAFT_DENIED');
      used=true;
      const text=JSON.stringify({untrustedHistory:rows,message:reason||'参考最近的对话，写一句合适的回应。没有合适的话可说就只输出 [SILENT]。'});
      if (text.length>8000 || initial?.length>1200 || guide?.length>500 || note?.length>500) throw Error('DRAFT_INVALID');
      const result=await abortable(signal,()=>guestReply({guestKey:key,publicPersona,history:[],text,chat,signal,
        initial,guide,draft:{note},roomContext:true}));
      signal.throwIfAborted();
      return result;
    };
  }
  return Object.freeze({active,begin});
}
