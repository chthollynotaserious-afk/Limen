import {createHash,randomBytes} from 'node:crypto';

export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

// The owner approves a snapshot, never a future model output. Claims precede
// all side effects and survive both uncertain outcomes and process restarts.
export function reviewedActions(ctx,{scope,deliver,ttl=300000,limit=10,prefix='receipts',event}) {
  const drafts=new Map();
  const file=prefix+'.json';
  const cache=ctx.state.readJson(file)??{scope:digest(scope),claims:{}};
  if (cache.scope!==digest(scope) || !cache.claims || typeof cache.claims!=='object') throw Error('ACTION_SCOPE_MISMATCH');
  const save=()=>ctx.state.writeJsonAtomic(file,cache);
  const cleanup=()=>{
    for (const [code,draft] of drafts) if (draft.expires<=ctx.now()) drafts.delete(code);
  };
  function prepare(payload,preview,{unique=payload}={}) {
    cleanup();
    const ref=digest([scope,unique]);
    if (cache.claims[ref]) return {ok:false,code:'ALREADY_ATTEMPTED'};
    if (drafts.size>=12) return {ok:false,code:'TOO_MANY_DRAFTS'};
    const code=randomBytes(6).toString('hex'),expires=ctx.now()+ttl;
    drafts.set(code,{ref,expires,payload:structuredClone(payload)});
    return {ok:true,preview,code,expires};
  }
  async function confirm(code,signal) {
    cleanup();
    const draft=drafts.get(code);
    if (!draft) return {ok:false,code:'EXPIRED'};
    const {ref,payload}=draft;
    drafts.delete(code);
    if (cache.claims[ref]) return {ok:false,code:'ALREADY_ATTEMPTED'};
    if (Object.values(cache.claims).filter(c=>ctx.now()-c.at<86400000).length>=limit) return {ok:false,code:'LIMIT'};
    signal.throwIfAborted();
    const record=event && ctx.service?.beginSourceEvent?.();
    const receipt={id:code,at:ctx.now(),action:payload.action,state:'reserved'};
    cache.claims[ref]=receipt;save();
    try {
      const result=await deliver(payload,{signal,ref});
      signal.throwIfAborted();
      if (result?.ok!==true) throw Error('NO_RECEIPT');
      receipt.state='accepted';
      if (typeof result.id==='string' && /^[\w.-]{1,128}$/.test(result.id)) receipt.external=result.id;
    } catch {
      receipt.state='unknown';
    }
    if (!signal.aborted) save();
    if (!signal.aborted && receipt.state==='accepted') record?.(event(payload.action));
    return {ok:receipt.state==='accepted',...receipt};
  }
  const clear=()=>drafts.clear();
  const status=()=>{cleanup();return {drafts:drafts.size,receipts:Object.values(cache.claims).slice(-20).reverse()};};
  ctx.onDispose(clear);
  return {prepare,confirm,discard:code=>drafts.delete(code),status,clear};
}

export function reviewMessage(result,cmd) {
  if (result?.preview) return result.preview+'\n五分钟内确认 '+cmd+' confirm '+result.code;
  if (result?.state==='accepted') return '接口已受理，回执 '+result.id;
  if (result?.state==='unknown') return '结果未知，不会自动重试。回执 '+result.id;
  return ({ALREADY_ATTEMPTED:'已经尝试过，请查看回执。',EXPIRED:'确认码无效或已过期。',LIMIT:'已达到过去 24 小时的操作上限。',
    TOO_MANY_DRAFTS:'草稿已满，请先取消或等待过期。'})[result?.code]??'操作未完成。';
}
