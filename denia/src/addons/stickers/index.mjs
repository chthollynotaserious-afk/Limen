import {stickerAccount} from './account.mjs';
import {library,summary,stats,active,setFlag,annotate} from './library.mjs';
import {safeText} from '../../sensitive.js';

const usage='/sticker save <标签> | list | send <标签或编号> | remark|tags <编号> <内容> | remove <编号> | cancel\n/sticker recent | note <编号> <JSON> | manage <编号> favorite|unfavorite|disable|enable|delete|restore | stats';
const meanings=[
  ['好笑','笑死','哈哈','开心','高兴','欢乐','😂','😄','🤣'],
  ['害羞','脸红','不好意思','😳'],
  ['抱抱','摸摸','安慰','辛苦','委屈','难过','伤心','哭','😭'],
  ['晚安','困了','睡觉','好梦','安睡','😴'],
  ['早安','早呀','早上好','起床'],
  ['赞','棒','好耶','厉害','真不错','太好了','👍'],
  ['爱你','喜欢你','贴贴','亲亲','❤️'],
  ['疑惑','咋回事','问号','什么情况','🤔'],
  ['生气','气死','愤怒','哼','😡'],
  ['谢谢','感谢','多谢','🙏'],
];
function closest(all,query,automatic=false) {
  const items=all.filter(item=>active(item)&&item.bytes&&(!automatic || item.preference!=='negative'));
  const q=query.toLowerCase();
  const score=item=>Math.max(0,...[...item.tags,...(item.keywords??[]),item.emotion].filter(Boolean).map(tag=>q.includes(tag)?10+tag.length:
    meanings.some(group=>group.includes(tag) && group.some(term=>q.includes(term)))?5:0));
  const rank=i=>score(i)+(i.favorite?2:0)+(i.preference==='positive'?1:0);
  return items.find(s=>s.id===q) ?? items.filter(s=>score(s)>0).sort((a,b)=>rank(b)-rank(a) || a.used-b.used)[0];
}

export function createPlugin(ctx) {
  let waiting,last=0;
  const lib=library(ctx),{load,save,image,recent,upload}=lib;
  const account=stickerAccount(ctx,lib);
  const scope=()=>ctx.service.memoryScope();
  const reset=()=>{waiting=undefined;last=0;lib.clear();account?.clear();save([]);};
  const used=item=>{item.used=ctx.now();item.uses=(item.uses??0)+1;};
  ctx.registerSessionHook('forgotten',reset);
  ctx.onDispose(()=>{waiting=undefined;});
  async function command(call) {
    const [,verb,...args]=call.text.trim().split(/\s+/);
    if (verb==='cancel') {waiting=undefined;return '已取消收藏。';}
    const list=load();
    if (['sync','pull','official','confirm','receipts'].includes(verb)) {
      if (!account) return '账号表情功能未开启。';
      try {return await account.command(verb,args,call.signal);}
      catch {return '未能完成 QQ 收藏操作，请核对授权和账号状态。';}
    }
    if (verb==='stats') return JSON.stringify(stats(list));
    if (verb==='recent') return recent().map(r=>r.id+' · '+r.sha).join('\n') || '暂无可收藏的近期图片。';
    if (['note','manage','collect'].includes(verb)) {
      try {
        const [id,part,...rest]=args;
        if (verb==='collect') return '已收藏 '+lib.collect(id,part,JSON.parse(rest.join(' ')||'{}'));
        if (verb==='manage' && !rest.length) lib.update(id,item=>setFlag(item,part));
        else if (verb==='note') lib.update(id,item=>annotate(item,JSON.parse(args.slice(1).join(' '))));
        else return usage;
        return '已更新。';
      } catch {return '未更改。请检查表情编号、备注、使用记录或近期图片的有效期。';}
    }
    if (verb==='list') return list.filter(e=>!e.hidden).map(e=>e.id+' '+e.tags.join(' ')+(e.remark?' · '+e.remark:'')).join('\n').slice(0,4000) || '还没有收藏。';
    if (verb==='save') {
      if (!args.length || args.length>8 || args.some(a=>a.length>24 || safeText(a)!==a)) return usage;
      waiting={tags:args.map(a=>a.toLowerCase()),expires:ctx.now()+120000,scope:scope()};
      return '两分钟内单独上传一张图片即可收藏，输入 /sticker cancel 取消。';
    }
    if (['remark','tags'].includes(verb)&&args.length>1) {
      const item=list.find(e=>e.id===args[0]),tokens=args.slice(1);
      if (!item) return '没有找到。';
      if (tokens.some(t=>safeText(t)!==t)||tokens.join(' ').length>140) return usage;
      if (verb==='remark') item.remark=tokens.join(' ');
      else if (tokens.length<=8 && tokens.every(t=>t.length<=24)) item.tags=tokens.map(t=>t.toLowerCase());
      else return usage;
      save(list);return '已更新。';
    }
    if (verb==='remove' && args.length===1) {
      const kept=list.filter(e=>e.id!==args[0]);
      if (kept.length===list.length) return '没有找到。';
      save(kept);
      return '已移除。';
    }
    if (verb==='send' && args.length) {
      const found=closest(list,args.join(' '));
      if (!found) return '没有匹配的收藏。';
      if (!call.sendImageV2) return '图片发送通道未开启。';
      used(found);save(list);
      await call.sendImageV2(call.key,{buffer:Buffer.from(found.bytes,'base64')});
      return;
    }
    return usage;
  }
  ctx.registerOwnerCommand({name:'stickers:manage',match:(text,c)=>c.isOwner && c.kind==='private' && /^\/sticker(?:\s|$)/.test(text),
    handler:async call=>{
      const reply=await command(call);
      if (reply) await call.sendOwner(reply);
      return {handled:true};
    }});
  ctx.registerInboundHook({phase:'file',name:'stickers:capture',handler:async call=>{
    if (!call.isOwner || !call.attachments?.length) return;
    if (call.text || !waiting || waiting.scope!==scope() || waiting.expires<=ctx.now() ||
        call.attachments.length!==1 || call.attachments[0].kind!=='image') {
      lib.capture(call);return;
    }
    const {tags}=waiting;
    waiting=undefined;
    call.claim();
    let reply;
    try {reply='已收藏 '+lib.store(call.attachments[0].buffer,{tags});}
    catch {reply='收藏失败，请检查格式与空间。单张上限 512 KiB，累计上限 6 MiB。';}
    await call.sendOwner(reply);
    return {handled:true};
  }});
  if (ctx.config.automatic) ctx.registerReplyMedia(({text,userMessage})=>{
    if (ctx.now()-last<ctx.config.cooldownMinutes*60000 || text.length>80 ||
        /不要|别发|严肃|医院|生病|去世|丧事|危险|救命|事故|自杀|轻生|住院|报警|受伤/.test(userMessage+text)) return;
    const items=load(),found=closest(items,text,true);
    if (!found) return;
    used(found);last=found.used;
    save(items);
    return {kind:'image',supplement:true,buffer:Buffer.from(found.bytes,'base64')};
  });
  ctx.registerHelpSection({title:'表情',lines:[usage,...(account?['/sticker sync | pull <编号> | official <编号> <账号备注> | receipts']:[])]});
  ctx.registerStatusHook('stickers',()=>({count:load().length,automatic:ctx.config.automatic,recent:ctx.config.recent,account:!!account}));
  return {image,catalogue:account?async signal=>summary((await account.catalogue(signal)).all):null,list:()=>summary(load()),stats:()=>stats(load()),recent,upload};
}
