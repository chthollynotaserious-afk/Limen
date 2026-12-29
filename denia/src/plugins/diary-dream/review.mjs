import fs from 'node:fs';
import path from 'node:path';
import {safeText} from '../../sensitive.js';
import {listDreamCandidates,reviewDreamCandidates} from './dream-runner.mjs';

// Only approved owner records can enter a prompt. A dream impression is
// retained in the private journal and is never promoted as a fact.
function approved(svc,now) {
  if (!svc.memoryVisible?.('') || !svc.memoryDir) return [];
  const file=path.join(svc.memoryDir,'memory-card.json');
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return [];
  if (!stat.isFile() || stat.nlink!==1 || stat.size>16777216 || fs.realpathSync(file)!==file) throw Error('INVALID_CARD');
  const {records}=JSON.parse(fs.readFileSync(file,'utf8'));
  const owner='private:'+svc.getOwnerQQ();
  return records.filter(r=>r?.source==='dream' && r.status==='promoted' && r.reviewedBy==='owner' &&
    r.audience==='owner' && r.conversationKey===owner && !r.superseded && !r.supersededBy &&
    !r.sensitive && r.memoryTier!=='blood' && (!r.expiresAt || Date.parse(r.expiresAt)>now) &&
    typeof r.text==='string' && r.text && safeText(r.text)===r.text)
    .slice(-12).filter(r=>svc.memoryVisible(r.text)).map(r=>r.text.slice(0,220));
}

export function registerReview(ctx,getService) {
  const help='/dream [list|brief|approve <编号>|reject <编号>]';
  ctx.registerHelpSection({title:'梦境审核',lines:[help]});
  ctx.registerPromptHook(({isOwner})=>{
    if (!isOwner) return '';
    const facts=approved(getService(),ctx.now());
    return facts.length?'已确认的私人记忆资料 '+JSON.stringify(facts).slice(0,1600):'';
  },{reference:true});
  ctx.registerOwnerCommand({name:'dream-review',
    match:text=>/^\/dream(?:\s|$)/.test(text),
    handler:async({text,sendOwner})=>{
      const svc=getService(),ownerQQ=svc.getOwnerQQ();
      if (!svc.memoryVisible?.('')) return sendOwner('当前未启用私人记忆演化。');
      const items=listDreamCandidates({stateDir:svc.stateDir,status:'pending'});
      const visible=items.candidates.filter(c=>(!c.conversationKey || c.conversationKey==='private:'+ownerQQ) &&
        !c.crossScope && c.audience!=='public' && svc.memoryVisible(c.summary||c.pointerText||''));
      const [,action='list',id,extra]=text.trim().split(/\s+/);
      if (action==='brief') {
        const cap=ctx.config.dream?.morningBriefMaxItems??3;
        return sendOwner(visible.length?'待核对的梦境线索，尚未写入记忆。\n'+visible.slice(0,cap)
          .map(c=>safeText(c.summary||c.pointerText||'').slice(0,140)).join('\n'):'暂无新线索。');
      }
      if (action==='list') return sendOwner(visible.slice(0,20).map(c=>c.id+' · '+
        safeText(c.summary||c.pointerText||'').slice(0,180)).join('\n')||'暂无待审核的私人候选。');
      if (!['approve','reject'].includes(action) || extra || !id || !visible.some(c=>c.id===id)) return sendOwner(help);
      const result=await reviewDreamCandidates({stateDir:svc.stateDir,memoryDir:svc.memoryDir,
        ownerQQ,action,cycleDate:items.cycleDate,ids:[id]});
      return sendOwner(result.approvedIds?.includes(id)?'已确认。':result.rejectedIds?.includes(id)?'已拒绝。':'未变更。');
    }});
}
