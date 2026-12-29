// This plugin sends a consent request to the paired terminal, never an OS
// command. There is no durable timer or replay after losing the companion.
export function powerRequests(ctx,gateway,save) {
  let pending;
  function revoke() {
    if (!pending) return;
    const item=pending;
    pending=undefined;
    item.cancel();
    item.controller.abort();
    item.row.outcome='cancelled';
  }
  function arm(task,row,args) {
    const now=ctx.now(),due=now+60000;
    if (pending || task.expiresAt<=due+5000) throw Error('SHORT_TASK');
    const controller=new AbortController();
    row.outcome='countdown';
    row.action=args[0];
    row.due=due;
    const item={controller,row};
    item.cancel=ctx.setTimeout(async active=>{
      if (pending!==item) return;
      try {
        const current=ctx.now();
        if (current<due || current>=due+30000 || task.state!=='running'||task.expiresAt<=current ||
            !task.features.includes('power') || ctx.signal.aborted) {
          row.outcome='expired';
          return;
        }
        row.outcome='waiting-local';
        save();
        const signal=AbortSignal.any([active,ctx.signal,controller.signal]);
        const answer=await gateway.send('power',args,{task:task.id,id:row.id,
          expiresAt:Math.min(current+55000,task.expiresAt),signal});
        if (pending===item) row.outcome=answer.approved?'accepted':'declined';
      } catch {
        if (pending===item) row.outcome='unknown';
      } finally {
        if (pending===item) {pending=undefined;save();}
      }
    },60000);
    pending=item;
    return '已开始 60 秒倒计时。用 /pc cancel 撤销。之后还需目标电脑上的人核对操作并在本机终端确认。';
  }
  return {revoke,arm};
}
