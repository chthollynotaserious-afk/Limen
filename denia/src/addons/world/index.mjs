import {ownerFactText} from '../../lifesim-fact-memory.mjs';
import {safeText} from '../../sensitive.js';
const help=[
  '/world where|cities|activities|events|facts|habits|summary|ledger|weather|moments|pet',
  '/world do <活动> [区域] | wear <穿搭> | walk park|cafe|book_store|bakery',
  '/travel <城市> train|coach [now] | cancel | return',
  '/home view|wallet|shop|savings|wardrobe|buy|place|move|remove|grant|deposit|withdraw [参数]',
];
export function createPlugin(ctx) {
  const available=!!ctx.service?.run;
  const mode=ctx.config.factMemory;
  const facts=()=>ctx.materials?.readLifeFacts?.()??[];
  const describe=rows=>rows.slice(0,3).map(ownerFactText).join('\n');
  if (available && mode==='live') ctx.registerPromptHook(({text,isOwner,kind})=>{
    if (!isOwner || kind!=='private' || !/旅行|出行|出门|哪里|哪儿|去哪|散步|上次|最近.*去|去过|到家|在外|漫步|远门|travel|went|trip|walk(?:ed)?\b/iu.test(text)) return '';
    return describe(facts());
  },{reference:true});
  async function command(call) {
    const [prefix,...args]=call.text.trim().split(/\s+/);
    if (!available) return '模拟世界需要在当前独立档案开启 evolution 和 life。';
    let action;
    if (['/travel','/旅行'].includes(prefix)) {
      if (!args.length) action='where';
      else action=['cancel','return','cities'].includes(args[0])?args.shift():'travel';
    } else if (prefix==='/home' || prefix==='/家') action='home';
    else action=args.shift()??'where';
    if (action==='facts'&&!args.length) {
      if (mode==='off') return '已关闭模拟经历召回。';
      const rows=facts();
      if (mode==='shadow') return '只统计最近有完成记录的模拟经历，当前 '+rows.length+' 条，上限 20 条。';
      return describe(rows)||'暂无可用的已完成模拟经历。';
    }
    if (action==='help') return help.join('\n');
    const read=action==='home'&&['shop','wallet','savings','wardrobe','view'].includes(args[0]??'view') ||
      ['where','cities','activities','events','habits','ledger','moments','pet'].includes(action);
    if (!read && !ctx.config.allowChanges) return '当前模拟世界仅开放查询。';
    try {
      const value=await ctx.service.run(action,args,{event:call.event.message_id,signal:call.signal});
      return '[生活模拟] '+safeText(value?.text??JSON.stringify(value)).slice(0,4000);
    } catch {return '未完成这次模拟操作，请检查地点、路线、状态与配置。';}
  }
  ctx.registerOwnerCommand({name:'world:manage',match:(text,c)=>c.isOwner && c.kind==='private' &&
    /^\/(?:world|travel|旅行|home|家)(?:\s|$)/.test(text),handler:async c=>{
    await c.sendOwner(await command(c));
    return {handled:true};
  }});
  ctx.registerHelpSection({title:'模拟世界',lines:help});
  ctx.registerStatusHook('world',()=>({available,changes:ctx.config.allowChanges,factMemory:mode,position:ctx.service?.position?.()}));
}
