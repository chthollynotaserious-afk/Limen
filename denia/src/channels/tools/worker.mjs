export function workerTools({allows,has,core,add,proposal,text,choice,proposals}) {
  if (!allows('worker') || !allows('workspace') || !has('worker') || !has('workspace')) return;
  const service=core.host.getPluginInstance('worker');
  const taskId={...text(20),pattern:'^cmd-[0-9]{8}-[1-9][0-9]{0,6}$'};
  const sha={...text(64),pattern:'^[a-f0-9]{64}$'};
  const available=service.status().executors;
  for (const prefix of ['denia_worker','claude']) {
    add(prefix+'_status','列出本机任务记录和可选执行者，不返回口令或任务正文。',{},[],()=>service.status());
    if (!available.length) continue;
    const executor=choice(...available);
    proposal(prefix+'_request','申请执行已展示的 outbox 任务文件，仍需主人私下授权。',{taskId,sha,executor},
      ['taskId','sha','executor'],a=>'/worker request '+a.taskId+' '+a.sha+' '+a.executor);
    if (proposals)
      add(prefix+'_nudge','仅领取一次已由主人授权的任务，不能追加指令。',{taskId,executor},['taskId'],
        (a,s)=>service.run(a.taskId,a.executor,s),false);
  }
}
