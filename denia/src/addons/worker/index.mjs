import {randomBytes} from 'node:crypto';
import {endpoint} from '../../io/local-client.mjs';
import {safeText} from '../../sensitive.js';
import {abortable} from '../../abortable.mjs';

const help=['/worker request <cmd-年月日-序号> <完整摘要> [model] · 文件必须位于 outbox 且扩展名为 .md',
  '/worker stop · 停止全部并撤销授权 | /worker resume · 允许重新申请',
  '/worker authorize <编号> <授权码> | run <编号> | stop <编号> | result <编号> | status'];
const check=ok=>{if (!ok) throw Error('WORKER_DENIED');};
const key=()=>randomBytes(12).toString('hex');
const valid=id=>/^cmd-\d{8}-[1-9]\d{0,6}$/.test(id);
const metadata=({taskId,sha,executor,state,at,expires,finished})=>({taskId,sha,executor,state,at,expires,finished});

export function createPlugin(ctx) {
  const port=ctx.service,settings=ctx.config,scope=port.memoryScope;
  const executors=[...(port.generate?['model']:[]),...(settings.gateway?[settings.gateway.executor]:[])];
  const gateway=settings.gateway && endpoint({...settings.gateway,timeoutMs:settings.timeoutMs});
  const file=epoch=>epoch+'.json';
  let epoch=scope(),running;
  // This latch belongs to the principal, not the conversation epoch.
  // Forgetting, restarting or reloading an addon cannot silently reopen it.
  const latch='paused-'+port.jobProfile+'.json';
  const control=ctx.state.readJson(latch);
  if (control!==undefined && typeof control?.paused!=='boolean') throw Error('INVALID_WORKER_CONTROL');
  let paused=control?.paused??false;
  const approvals=new Map();
  const save=rows=>ctx.state.writeJsonAtomic(file(epoch),rows);
  function rows(restart=false) {
    const list=ctx.state.readJson(file(epoch))??[];
    let changed=false;
    for (const row of list) {
      if (restart && row.state==='running') {row.state='unknown';changed=true;}
      if (row.body && row.finished+settings.resultDays*86400000<=ctx.now()) {delete row.body;changed=true;}
      if (['pending','authorized'].includes(row.state)&&(row.expires<=ctx.now()||!approvals.has(row.taskId))) {
        approvals.delete(row.taskId);
        row.state='expired';changed=true;
      }
    }
    if (changed) save(list);
    return list;
  }
  rows(true);
  const status=()=>({paused,executors,jobs:rows().slice(0,50).map(metadata)});
  const inspect=row=>{
    const body=port.jobDocument(row.taskId,row.sha);
    check(body.trim() && body.length<=3200 && body===safeText(body) && !/\[CQ:|\0/i.test(body));
    return body;
  };
  function prepare(taskId,sha,executor='model') {
    const all=rows(),at=ctx.now();
    check(!paused && valid(taskId) && executors.includes(executor) && !approvals.has(taskId) &&
      !all.some(r=>r.taskId===taskId&&['running','unknown','completed','failed','cancelled','timeout'].includes(r.state)) &&
      all.filter(row=>at-row.at<3600000).length<settings.hourlyLimit);
    const row={taskId,sha,executor,at,state:'pending',expires:at+300000};
    const text=inspect(row);
    const challenge=key();
    approvals.set(taskId,{challenge,attempts:0});
    save([row,...all].slice(0,500));
    return [executor+' · '+taskId,sha,'任务原文',text,'原文结束。授权后指定执行者可读取以上内容，调用者可读取结果。五分钟内仅一次。',
      '/worker authorize '+taskId+' '+challenge].join('\n');
  }
  function authorize(taskId,code) {
    const all=rows(),row=all.find(r=>r.taskId===taskId),gate=approvals.get(taskId);
    check(!paused && gate && row?.state==='pending');
    if (code!==gate.challenge) {
      if (++gate.attempts>=3) {row.state='denied';approvals.delete(taskId);save(all);}
      throw Error('WRONG_CODE');
    }
    inspect(row);
    row.state='authorized';
    delete gate.challenge;
    save(all);
    return '已授权一次，仍需执行 /worker run '+taskId;
  }
  function claim(taskId,executor) {
    const all=rows(),row=all.find(r=>r.taskId===taskId);
    check(!paused && !running && row?.state==='authorized' && approvals.has(taskId) && (!executor||executor===row.executor));
    approvals.delete(taskId);
    try {inspect(row);}
    catch {row.state='stale';save(all);throw Error('STALE_JOB');}
    row.state='running';save(all);
    return running={taskId,row,epoch,controller:new AbortController()};
  }
  async function perform(job,external) {
    const {row,controller}=job;
    const timeout=AbortSignal.timeout(settings.timeoutMs);
    const signal=AbortSignal.any([ctx.currentSignal(),controller.signal,external,timeout].filter(Boolean));
    try {
      signal.throwIfAborted();
      check(epoch===job.epoch && scope()===epoch);
      const document=inspect(row);
      const result=await abortable(signal,async()=>{
        if (row.executor==='model') return port.generate(
          '独立完成所附文本任务。仅输出文字，不执行命令、不调用外部工具，不声称已操作真实系统。',document,{tokens:1800,signal});
        const reply=await gateway({taskId:row.taskId,executor:row.executor,sha:row.sha,document},
          {signal,headers:{'idempotency-key':row.taskId+'-'+row.sha}});
        check(reply?.ok===true && reply?.taskId===row.taskId && reply?.sha===row.sha);
        return reply.text;
      });
      signal.throwIfAborted();
      check(typeof result==='string' && result.trim() && result.length<=10000 && !/\[CQ:/i.test(result));
      row.body=safeText(result.trim());row.state='completed';
    } catch {
      row.state=timeout.aborted?'timeout':signal.aborted?'cancelled':row.executor==='model'?'failed':'unknown';
    } finally {
      if (running===job) running=undefined;
    }
    check(!ctx.signal.aborted && epoch===job.epoch && scope()===epoch);
    row.finished=ctx.now();
    const all=rows(),idx=all.findIndex(r=>r.taskId===row.taskId && r.state==='running');
    check(idx>=0);
    all[idx]=row;save(all);
    return {ok:row.state==='completed',...metadata(row),text:row.body};
  }
  function setPaused(value) {
    ctx.state.writeJsonAtomic(latch,{paused:value});
    paused=value;
    if (!paused) return '允许重新申请工作任务。已撤销的授权不会恢复。';
    running?.controller.abort();
    approvals.clear();
    rows(); // Invalidate even already-authorized jobs before returning.
    return '工作任务已暂停，已撤销未用授权。外部执行者是否停止须核对回执。';
  }
  function stop(taskId) {
    const all=rows(),row=all.find(r=>r.taskId===taskId);
    if (running?.taskId===taskId && running) {
      running.controller.abort();
      return '已请求停止。外部执行者是否停止须核对回执。';
    }
    check(approvals.delete(taskId));
    row.state='denied';save(all);
    return '已撤销授权。';
  }
  const run=(taskId,executor,signal)=>perform(claim(taskId,executor),signal);
  ctx.registerOwnerCommand({name:'worker',match:(text,c)=>c.isOwner&&c.kind==='private'&&/^\/worker(?:\s|$)/.test(text),
    handler:async call=>{
      const [,action='status',id,arg,executor,extra]=call.text.split(/\s+/);
      let reply;
      try {
        check(!extra);
        if (action==='request') reply=prepare(id,arg,executor);
        else if (action==='authorize'&&!executor) reply=authorize(id,arg);
        else if (!id&&['stop','resume'].includes(action)) reply=setPaused(action==='stop');
        else if (action==='stop'&&id&&!arg) reply=stop(id);
        else if (action==='run'&&!arg) {
          const job=claim(id);
          ctx.setTimeout(()=>perform(job),1);
          reply='已领取单次任务。查看 /worker result '+id;
        } else if (action==='result'&&!arg) {
          const row=rows().find(r=>r.taskId===id);
          reply=row?.body??row?.state??'未找到。';
        } else if (action==='status') reply=(paused?'工作任务已暂停。\n':'')+
          (status().jobs.map(j=>[j.taskId,j.executor,j.state].join(' · ')).join('\n')||'暂无任务。');
        else reply=help.join('\n');
      } catch {reply='未获授权、文件版本不符、任务已消费或超过限额。';}
      try {await call.sendOwner(reply);}
      catch(error) {if (action==='request'&&reply.includes('/worker authorize ')) approvals.delete(id);throw error;}
      return {handled:true};
    }});
  ctx.registerSessionHook('forgotten',()=>{
    approvals.clear();running?.controller.abort();save([]);epoch=scope();
  });
  ctx.onDispose(()=>{approvals.clear();running?.controller.abort();});
  ctx.registerHelpSection({title:'单次文本任务',lines:help});
  ctx.registerStatusHook('worker',()=>({paused,running:!!running,pending:approvals.size,executors}));
  return {run,status};
}
