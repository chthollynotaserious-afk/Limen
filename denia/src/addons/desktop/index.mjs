import {powerRequests} from './power.mjs';
import {randomBytes} from 'node:crypto';
import {safeText} from '../../sensitive.js';
import {cabinet} from './cabinet.mjs';
import {guiPort,remote} from './gateway.mjs';

const code=()=>randomBytes(6).toString('hex');
const help=['/pc begin read,write,word <任务名> · /pc grant <任务号> · /pc status | applications | pause | resume <任务号> | finish | cancel',
  '/pc ls | read | write | append | mkdir | move | import | export · /pc note <备注>',
  '/pc word_open new|文件 · word_insert end|序号 正文 · word_replace 旧 => 新 · word_style 序号 heading1 · word_read · word_save 文件.docx',
  '/pc power shutdown|restart · 须独立电源权限、步骤确认和目标电脑本机确认。/pc cancel 撤销。',
  '/pc arknights_daily arknights · 调用管理员预设的启动器及 MAA。不会更改任务预设或自动关闭窗口。',
  '/pc open_app | watch_app | unwatch_app | ui_snapshot | ui_click | ui_type | screenshot <应用代号> … · /pc confirm|discard <步骤码>'];
const access=new Map([
  ...['ls','read'].map(op=>[op,'read']),
  ...['mkdir','write','append','move','import','export'].map(op=>[op,'write']),
  ...['word_read','word_open','word_style','word_insert','word_replace','word_save'].map(op=>[op,'word']),
  ...remote,
]);
const confirm=new Set(['move','import','export',...remote.keys()]);
const fail=()=>{throw Error('DESKTOP_DENIED');};
const closed=t=>!t || ['cancelled','done','expired'].includes(t.state);
export function createPlugin(ctx) {
  const store=cabinet(ctx),gateway=guiPort(ctx),cfg=ctx.config;
  const file=scope=>scope+'/task.json';
  let scope=ctx.service.memoryScope(),pending,busy=false;
  let task=ctx.state.readJson(file(scope));
  const save=()=>ctx.state.writeJsonAtomic(file(scope),task);
  const power=powerRequests(ctx,gateway,save);
  const clear=()=>{pending=undefined;power.revoke();gateway.clear();};
  if (task?.state==='running') {
    task.state='paused';
    const last=task.steps.at(-1);
    if (last?.outcome==='countdown') last.outcome='cancelled';
    if (last?.outcome==='reserved'||last?.outcome==='waiting-local') last.outcome='unknown';
    save();
  }
  function expire() {
    if (pending?.until<=ctx.now()) pending=undefined;
    if (!closed(task) && task.expiresAt<=ctx.now()) {task.state='expired';clear();save();}
  }
  const watch=ctx.service.heartbeat && cfg.features.includes('apps');
  function observe(app,state) {
    if (!watch || task?.state!=='running') return;
    const list=task.observations??=[];
    const record=list.find(r=>r.app===app);
    const monitored=['running','busy'].includes(state);
    if (!record) list.push({app,state,at:ctx.now(),monitored});
    else {
      const changed=record.monitored && !monitored;
      Object.assign(record,{state,at:ctx.now(),monitored});
      if (changed) ctx.service.windowNotice(state.toUpperCase());
    }
  }
  async function tick() {
    if (!watch || busy) return {outcome:'idle'};
    expire();
    const original=task;
    if (task?.state!=='running'||!task.features.includes('apps')) return {outcome:'idle'};
    const check=task.observations?.filter(r=>r.monitored && ctx.now()-r.at>=60000 && cfg.applications.includes(r.app))
      .sort((a,b)=>a.at-b.at)[0];
    if (!check) return {outcome:'idle'};
    const signal=AbortSignal.any([ctx.currentSignal(),AbortSignal.timeout(8000)]);
    busy=true;
    let state='unknown';
    try {
      await gateway.send('watch_status',[check.app],{task:task.id,id:code(),expiresAt:Math.min(ctx.now()+8000,task.expiresAt),
        signal,observe:(_app,value)=>{state=value;}});
    } catch { /* A lost read stops the watch, never repeats the original action. */ }
    finally {busy=false;}
    if (ctx.signal.aborted||task!==original||scope!==ctx.service.memoryScope()) return {outcome:'idle'};
    expire();
    if (task.state!=='running') return {outcome:'idle'};
    observe(check.app,state);save();
    return {outcome:state};
  }
  if (watch) ctx.setInterval(tick,15000);
  function status(approvals=false) {
    expire();
    return {task:task?structuredClone(task):null,features:cfg.features,limit:cfg.steps,files:store.list(),
      ...(approvals?{watch,daily:gateway.daily,applications:cfg.applications.slice(),pending:pending?structuredClone(pending):null}:{})};
  }
  function permit(op) {
    expire();
    if (task?.state!=='running'||task.steps.length>=cfg.steps||!access.has(op)||
        !task.features.includes(access.get(op))||!cfg.features.includes(access.get(op))) fail();
  }
  function begin(features,title) {
    expire();
    const permissions=[...new Set(features.split(','))];
    if (permissions.includes('power') && (permissions.length!==1 || !cfg.gateway)) fail();
    if (!closed(task)||!title||title.length>120||!permissions.every(x=>cfg.features.includes(x))) fail();
    clear();
    task={id:code(),title,features:permissions,state:'waiting',steps:[],notes:[],expiresAt:ctx.now()+300000};
    save();
    return title+' · '+permissions.join(' / ')+'\n五分钟内授权 /pc grant '+task.id;
  }
  async function step(op,args,signal,approved=false) {
    permit(op);
    if (op==='power' && (task.features.length!==1 || task.steps.length || task.expiresAt<=ctx.now()+65000)) fail();
    if (op==='arknights_daily' && task.steps.some(row=>row.op===op)) fail();
    if (remote.has(op)) gateway.spec(op,args);
    if (confirm.has(op)&&!approved) {
      pending={op,args,id:code(),until:ctx.now()+120000};
      const warning=op==='arknights_daily'?'启动明日方舟和 MAA，执行 MAA 已选的日常任务。确认前请核对预设。\n':'';
      const caution=op==='power'?'请求目标电脑'+(args[0]==='restart'?'重启':'关机')+'。确认后可在 60 秒内撤销，随后仍需本机同意。\n':'';
      return warning+caution+'待确认 '+[op,...args].join(' ')+'\n两分钟内确认 /pc confirm '+pending.id;
    }
    const row={id:code(),at:ctx.now(),op,outcome:'reserved'};
    task.steps.push(row);save();
    try {
      if (op==='power') {
        const reply=power.arm(task,row,args);
        save();
        return reply;
      }
      const answer=remote.has(op)?await gateway.send(op,args,{task:task.id,id:row.id,
        expiresAt:Math.min(ctx.now()+60000,task.expiresAt),signal,
        observe:watch?observe:undefined}):store.run(op,args);
      signal.throwIfAborted();
      if (op==='close_app'&&task.observations?.some(r=>r.app===args[0])) observe(args[0],'closed');
      row.outcome='ok';save();return answer;
    } catch {
      if (op==='power') power.revoke();
      row.outcome=remote.has(op)?'unknown':'failed';
      if (remote.has(op)) {task.state='paused';clear();}
      save();
      return remote.has(op)?'未收到有效回执，任务已暂停，不会重发。':'步骤未完成，请检查路径、内容和文档状态。';
    }
  }
  async function run({text,signal}) {
    const [,op='status',...args]=text.split(/\s+/);
    if (safeText(text)!==text || /[\u0000-\u001f]/.test(text)) fail();
    expire();
    if (op==='applications' && !args.length) return cfg.applications.join(' · ')||'未授权任何应用。';
    if (op==='status') return !task?'暂无桌面任务。':`${task.id} · ${task.title} · ${task.state} · ${task.features.join('/')} · ${task.steps.length}/${cfg.steps}`+
      (task.steps.length?'\n'+task.steps.slice(-5).map(s=>[s.op,s.outcome].join(' ')).join('\n'):'');
    if (op==='begin') return begin(args[0],args.slice(1).join(' '));
    if (closed(task)) fail();
    if (op==='grant'||op==='resume') {
      if (args.length!==1||args[0]!==task.id || task.state!==(op==='grant'?'waiting':'paused') ||
          task.features.some(p=>!cfg.features.includes(p))) fail();
      if (op==='grant') task.expiresAt=ctx.now()+cfg.minutes*60000;
      task.state='running';save();return '任务已授权，截止 '+new Date(task.expiresAt).toISOString();
    }
    if (op==='pause'||op==='cancel'||op==='finish') {
      if (op==='pause' && task.state!=='running') fail();
      clear();task.state=op==='pause'?'paused':op==='finish'?'done':'cancelled';save();
      return '任务状态 '+task.state;
    }
    if (op==='unwatch_app' && task.state==='running' && args.length===1) {
      const entry=task.observations?.find(item=>item.app===args[0]);
      if (!entry?.monitored) fail();
      entry.monitored=false;save();
      return '已停止观察 '+entry.app;
    }
    if (op==='note' && task.state==='running'&&args.length && task.notes.length<30) {
      task.notes.push(args.join(' ').slice(0,400));save();return '已记录。';
    }
    if (op==='confirm'||op==='discard') {
      if (!pending||args.length!==1||pending.id!==args[0]) fail();
      const req=pending;pending=undefined;
      if (op==='discard') return '已撤销此步骤。';
      return step(req.op,req.args,signal,true);
    }
    return step(op,args,signal);
  }
  ctx.registerOwnerCommand({name:'desktop:manage',match:(s,c)=>c.kind==='private'&&c.isOwner&&/^\/(?:pc|电脑)(?:\s|$)/.test(s),
    handler:async c=>{
      if (busy) {await c.sendOwner('任务忙。');return {handled:true};}
      let result;
      busy=true;
      try {result=await run(c);}
      catch {result='未获授权、步骤无效或任务已过期。';}
      finally {busy=false;}
      await c.sendOwner(result);return {handled:true};
    }});
  ctx.registerSessionHook('forgotten',()=>{
    clear();store.reset(scope);task=null;save();scope=ctx.service.memoryScope();
  });
  ctx.onDispose(clear);
  ctx.registerHelpSection({title:'桌面协作',lines:help});
  ctx.registerStatusHook('desktop',()=>({state:task?.state??'idle',steps:task?.steps?.length??0}));
  return {status,tick,download:store.download,image:gateway.image};
}
