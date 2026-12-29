import {reviewedActions,digest,reviewMessage} from '../../io/reviewed.mjs';
import {validateMedia} from '../../channels/media.mjs';
import {safeText} from '../../sensitive.js';

export function stickerAccount(ctx,lib) {
  const {stickerAccount:call,stickerScope:scope}=ctx.service;
  if (!call||!scope) return;
  const review=reviewedActions(ctx,{scope,prefix:'account-'+digest(scope).slice(0,16),
    deliver:async(payload,{signal})=>{
      const item=lib.load().find(r=>r.id===payload.id);
      if (item?.source!=='qq'||item.missing||item.hidden||item.official!==payload.before||item.revision!==payload.revision)
        throw Error('STICKER_CHANGED');
      const result=await call(payload,signal);
      signal.throwIfAborted();
      if (result.ok) lib.update(item.id,entry=>{entry.official=payload.text;});
      return result;
    }});
  async function catalogue(signal) {
    const {items,complete}=await call({action:'list'},signal);
    signal.throwIfAborted();
    if (!Array.isArray(items)||items.length>120||!items.every(item=>
      /^qq-[a-f0-9]{16}$/.test(item.id)&&/^[a-f0-9]{64}$/.test(item.revision)&&
      typeof item.official==='string'&&item.official.length<=100&&safeText(item.official)===item.official)) throw Error('INVALID_STICKER_LIST');
    const all=lib.load(),index=new Map(items.map(i=>[i.id,i]));
    let skipped=0;
    for (const item of all) {
      if (item.source!=='qq') continue;
      const current=index.get(item.id);
      if (current) {
        if (item.revision!==current.revision) delete item.bytes;
        Object.assign(item,current,{missing:false});
        index.delete(item.id);
      } else if (complete) item.missing=true;
    }
    for (const item of index.values()) {
      if (all.length>=ctx.config.limit) {skipped++;continue;}
      all.push({...item,source:'qq',used:0,tags:[]});
    }
    return {all,skipped};
  }
  async function command(verb,args,signal) {
    if (verb==='sync'&&!args.length) {
      const {all,skipped}=await catalogue(signal);
      lib.save(all);
      return '已同步 QQ 收藏索引。当前 '+all.filter(e=>e.source==='qq'&&!e.missing).length+' 项。'+
        (skipped?'空间不足，跳过 '+skipped+' 项。':'');
    }
    if (verb==='confirm'&&args.length===1) return reviewMessage(await review.confirm(args[0],signal));
    if (verb==='receipts'&&!args.length) return JSON.stringify(review.status());
    const [id,...rest]=args,item=lib.load().find(e=>e.id===id&&e.source==='qq'&&!e.missing&&!e.hidden);
    if (!item) return '请先同步可用的 QQ 收藏。';
    const {revision}=item;
    if (verb==='pull' && !rest.length && !item.disabled) {
      const {buffer}=await call({action:'read',id,revision},signal);
      signal.throwIfAborted();
      validateMedia({kind:'image',buffer},524288);
      lib.update(id,current=>{current.bytes=buffer.toString('base64');});
      return '已缓存表情 '+id+'。';
    }
    if (verb==='official'&&rest.length) {
      const text=rest.join(' ');
      if (text.length>50 || safeText(text)!==text || /\[CQ:/i.test(text) || item.official===text) return '请检查新备注。';
      const payload={action:'remark',id,revision,text,before:item.official};
      return reviewMessage(review.prepare(payload,'将修改 QQ 账号中的收藏备注 '+id+'\n原备注 '+(item.official||'空')+'\n新备注 '+text),'/sticker');
    }
    return '当前操作不可用。';
  }
  return {command,catalogue,clear:review.clear};
}
