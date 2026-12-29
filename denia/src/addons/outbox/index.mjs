import {schedule,nextDue,frequency} from './schedule.mjs';
import {createHash,randomBytes} from 'node:crypto';
import {safeText} from '../../sensitive.js';

const help=['/outbox daily HH:MM text <目标> <正文> · weekly <周一至周日 1..7> HH:MM text <目标> <正文>',
  '/outbox in <秒> text <目标> <正文> · /outbox edit <编号> <at|in|daily|weekly 时间> [新正文]','/outbox [at ISO时间] text|burst <目标> <正文，连发用 || 分隔>',
  '/outbox reply <会话> <消息号> <正文> · /outbox poke <会话> [群成员号]',
  '/outbox file|image|record|video <目标> outbox/文件名 · /outbox sticker|selfie|voice <目标> <编号或文字>',
  '/outbox twitter <目标> <已审推文号> <附件序号> <明确请求的理由>',
  '/outbox forward <目标> <来源会话> <消息号> [附件序号]',
  '/outbox list | verify <编号> | confirm <确认码> | cancel <编号>'];
const labels={replaced:'已替换',scheduled:'已排期',reserved:'投递中或回执待核对',declined:'权限已变更',cancelled:'已取消',
  expired:'已错过',unknown:'回执不明，不会重发',accepted:'通道已受理',blocked:'超过限额'};
const fail=()=>{throw Error('BAD_DRAFT');};
const fingerprint=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const seal=(row,epoch)=>fingerprint([epoch,row.id,row.key,row.kind,row.due,row.parts,...(row.repeat?[row.repeat]:[])]);
const valid=text=>text && text.length<=2000 && safeText(text)===text && !/[\u0000-\u001f]|\[CQ:/i.test(text);
const stamp=at=>new Date(at).toISOString();
const code=()=>randomBytes(6).toString('hex');

export function createPlugin(ctx) {
  const {service:port,config:cfg}=ctx;
  const scope=port.memoryScope;
  new Intl.DateTimeFormat('en-GB',{timeZone:cfg.timeZone});
  let previous=scope(),running=false;
  const drafts=new Map();
  const file=(id=scope())=>id+'.json';
  const load=()=>ctx.state.readJson(file())??[];
  const save=items=>ctx.state.writeJsonAtomic(file(),items);
  const cleanup=()=>{for (const [id,row] of drafts) if (row.expires<=ctx.now()||row.scope!==scope()) drafts.delete(id);};
  const trim=items=>items.filter((item,i)=>item.state==='scheduled'||ctx.now()-item.at<86400000||i<100);
  const summary=({id,kind,key,at,due,parts,state,repeat,last,entries=[]})=>({id,kind,key,at,due,state,repeat,last,entries,count:parts?.length??entries.length});
  const line=r=>[r.id,r.key,r.kind,labels[r.state],frequency(r.repeat),r.due?stamp(r.due):'',
    r.last?'上次 '+stamp(r.last.due)+' '+labels[r.last.state]:'',r.entries?.slice(-5).map(x=>x.external||x.state).join(',')].filter(Boolean).join(' · ');
  function list() {
    cleanup();
    return load().map(summary);
  }
  function cancel(id) {
    if (drafts.delete(id)) return '已撤销草稿。';
    const all=load(),item=all.find(x=>x.id===id&&x.state==='scheduled');
    if (!item) return '未找到可取消的草稿或排期。';
    item.state='cancelled';delete item.parts;save(all);
    return line(item);
  }
  async function prepare(args,signal) {
    cleanup();
    if (drafts.size>=12) return '待确认草稿已满。';
    let prior;
    if (args[0]==='edit') {
      args.shift();
      const id=args.shift();
      prior=load().find(r=>r.id===id && r.kind==='text' && r.state==='scheduled');
      if (!prior || prior.seal!==seal(prior,scope())) fail();
    }
    const {due,repeat}=schedule(args,ctx.now(),cfg.timeZone);
    if (due&&!port.scheduled || prior&&!due) fail();
    const [kind,key,...rest]=prior?['text',prior.key,...(args.length?args:[prior.parts[0].text])]:args;
    if (repeat&&kind!=='text') fail();
    if (!port.permits(key,kind,!!due)) fail();
    if (cfg.delivery&&!port.available(kind)) return '未生成投递草稿，请检查通道、操作权限与媒体类型。';
    const ref=rest.join(' ');
    if (kind!=='poke'&&!valid(ref)) fail();
    let parts,description=ref;
    if (kind==='text') parts=[{text:ref}];
    else if (kind==='burst') {
      const pieces=ref.split('||').map(x=>x.trim());
      if (pieces.length<2||pieces.length>5||!pieces.every(valid)) fail();
      parts=pieces.map(text=>({text}));
      description=pieces.map((p,i)=>i+1+'. '+p).join('\n');
    } else if (kind==='reply') {
      const [id,...body]=rest;
      if (!/^-?\d{1,16}$/.test(id)||!valid(body.join(' '))) fail();
      parts=[{id,text:body.join(' ')}];
    } else if (kind==='poke') {
      if (key.startsWith('group:')?!/^[1-9]\d{4,15}$/.test(ref):!!ref) fail();
      parts=[{id:ref}];
    } else {
      const {buffer,kind:type,name}=await port.material(kind,ref);
      signal.throwIfAborted();
      if (cfg.delivery&&!port.available(kind,{kind:type,buffer})) return '媒体类型或大小超出通道授权，未生成投递草稿。';
      description=[ref,type,name,buffer.length+' B',createHash('sha256').update(buffer).digest('hex')].filter(Boolean).join(' · ');
      parts=[{kind:type,...(kind==='sticker'?{stickerId:ref}:{}),...(name?{name}:{}),bytes:buffer.toString('base64')}];
    }
    const preview=[prior?'替换排期 '+prior.id:'',key+' · '+kind,frequency(repeat),
      due?'下次 '+stamp(due):'确认后立即投递',description].filter(Boolean).join('\n');
    if (!cfg.delivery) return preview+'\n仅预览，投递未开启。';
    const id=code();
    drafts.set(id,{id,key,kind,due,repeat,preview,parts,
      ...(prior?{prior:{id:prior.id,seal:prior.seal}}:{}),scope:scope(),expires:ctx.now()+300000});
    return preview+'\n五分钟内确认 /outbox confirm '+id;
  }

  // Persist the whole attempt before each irreversible channel call. On
  // restart only "scheduled" items are considered, never a partial burst.
  async function deliver(all,row,signal) {
    const epoch=scope(),automatic=!!row.due;
    const finish=state=>{
      if (row.repeat && ['accepted','expired'].includes(state)) {
        row.last={due:row.due,state};
        const next=nextDue(row,ctx.now());
        if (next) {
          row.due=next;
          row.seal=seal(row,epoch);
          row.entries=row.entries.slice(-200);
          state='scheduled';
        }
      }
      row.state=state;
      if (state!=='scheduled') delete row.parts;
      if (epoch===scope()) save(all);
      return line(row);
    };
    const now=ctx.now();
    if (!cfg.delivery || !port.permits(row.key,row.kind,automatic) ||
        row.seal!==seal(row,epoch) || !row.parts.every(part=>port.available(row.kind,part)) ||
        row.kind==='sticker' && !port.stickerAvailable(row.parts[0])) return finish('declined');
    if (automatic && now-row.due>3600000) return finish('expired');
    const used=all.flatMap(x=>x.entries??[]).filter(e=>now-e.at<86400000).length;
    if (used+row.parts.length>cfg.dailyLimit) {port.limit('OUTBOX_LIMIT');return finish('blocked');}
    row.at=now;
    row.state='reserved';
    for (const part of row.parts) {
      signal.throwIfAborted();
      if (scope()!==epoch) return '任务已失效。';
      const entry={at:ctx.now(),state:'reserved'};
      row.entries.push(entry);
      save(all);
      try {
        const data=part.bytes?{kind:part.kind,name:part.name,buffer:Buffer.from(part.bytes,'base64')}:part;
        const result=await port.submit(row.key,row.kind,data,automatic);
        signal.throwIfAborted();
        if (result===false||result?.ok===false||result?.accepted===false) fail();
        entry.state='accepted';
        const external=String(result?.messageId??result?.fileId??'');
        if (/^[\w.-]{1,80}$/.test(external)) entry.external=external;
      } catch {
        entry.state='unknown';
        return finish('unknown');
      }
    }
    return finish('accepted');
  }
  async function confirm(id,signal) {
    cleanup();
    const row=drafts.get(id);
    if (!row || (row.due && row.due<=ctx.now())) return '确认码无效或已过期。';
    drafts.delete(id);
    const all=trim(load());
    if (row.prior) {
      const old=all.find(r=>r.id===row.prior.id&&r.state==='scheduled'&&r.seal===row.prior.seal);
      if (!old||old.seal!==seal(old,scope())||old.due<=ctx.now()) return '原排期已变化，修改未生效。';
      old.state='replaced';old.replacedBy=row.id;
      delete old.parts;delete row.prior;
    }
    if (all.some(x=>x.id===id) || all.filter(r=>r.state==='scheduled').length>=20) return '队列已满或已经处理。';
    delete row.preview;
    row.seal=seal(row,row.scope);
    row.entries=[];row.at=ctx.now();
    all.unshift(row);
    if (!row.due) return deliver(all,row,signal);
    row.state='scheduled';save(all);return line(row);
  }
  async function tick() {
    if (running || ctx.isBusy() || !port.scheduled || !cfg.delivery) return;
    running=true;
    try {
      const all=load();
      const row=all.filter(x=>x.state==='scheduled'&&x.due<=ctx.now()).sort((a,b)=>a.due-b.due)[0];
      if (row) return await deliver(all,row,ctx.currentSignal());
    } finally {running=false;}
  }
  async function execute({text,signal}) {
    const [,action='list',...args]=text.trim().split(/\s+/);
    if (action==='list'||action==='status') return list().slice(0,30).map(line).join('\n')||'暂无投递记录。';
    if (action==='verify') return list().filter(r=>r.id===args[0]).map(line).join('\n')||'未找到该回执。';
    if (running) return '已有投递正在处理，请稍后再试。';
    running=true;
    try {
      if (action==='cancel'&&args.length===1) return cancel(args[0]);
      if (action==='confirm'&&args.length===1) return await confirm(args[0],signal);
      return await prepare([action,...args],signal);
    } catch {return '未完成，请检查授权、参数和素材。\n'+help.join('\n');}
    finally {running=false;}
  }
  ctx.registerOwnerCommand({name:'outbox:manage',match:(s,c)=>c.kind==='private'&&c.isOwner&&/^\/outbox(?:\s|$)/.test(s),
    handler:async c=>{await c.sendOwner(await execute(c));return {handled:true};}});
  ctx.registerSessionHook('forgotten',()=>{
    drafts.clear();
    const old=previous;previous=scope();
    ctx.state.writeJsonAtomic(file(old),[]);
  });
  ctx.registerStatusHook('outbox',()=>({delivery:cfg.delivery,scheduled:port.scheduled,targets:cfg.targets.length}));
  ctx.registerHelpSection({title:'外发与回执',lines:help});
  if (port.scheduled&&cfg.delivery) ctx.setInterval(tick,15000);
  ctx.onDispose(()=>drafts.clear());
  function panel() {
    cleanup();
    return {timeZone:cfg.timeZone,targets:cfg.targets.slice(),kinds:cfg.kinds.slice(),delivery:cfg.delivery,scheduled:port.scheduled,
      pending:[...drafts.values()].map(({id,key,kind,due,preview,expires})=>({id,key,kind,due,preview,expires})),
      records:list()};
  }
  function queued(key) {
    return load().filter(r=>r.key===key&&r.state==='scheduled'&&r.seal===seal(r,scope()))
      .map(r=>({id:r.id,due:r.due,texts:r.parts.flatMap(p=>p.text?[p.text]:[])}));
  }
  return {list,tick,panel,queued};
}
