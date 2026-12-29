import {randomBytes} from 'node:crypto';
import {hash,openFiles} from './files.mjs';

const usage=['/files list | read <路径> [节] | sections <路径> | search <关键词> | receive | cancel',
  '/files create notes/文件.md <正文> | publish <来源> outbox/文件.md | remove <路径> <完整摘要>',
  '/files append|replace <路径> <摘要> <正文> | move <路径> <摘要> <新路径> | history | restore <编号> <新路径>',
  '/files csv <路径> [起始行] | archive <压缩包> [条目] | extract <压缩包> <摘要> <条目> <笔记路径>',
  '/files issue private:好友 outbox/文件.md | revoke <编号> | tickets'];
const fail='文件操作未完成，请检查权限、名称、大小、格式和版本。';
export function createPlugin(ctx) {
  const files=openFiles(ctx),scope=ctx.service.memoryScope;
  let previous=scope(),captureUntil=0;
  const ticketFile=id=>id+'/tickets.json';
  const tickets=()=>ctx.state.readJson(ticketFile(scope()))??[];
  const save=items=>ctx.state.writeJsonAtomic(ticketFile(scope()),items);
  const valid=t=>t.state==='ready' && t.expires>ctx.now();
  function issue(peer,path) {
    if (!ctx.service.canPickup(peer)||!path.startsWith('outbox/')) throw Error('PICKUP_DENIED');
    const {sha}=files.get(path);
    const items=tickets().filter(t=>t.expires>ctx.now()-86400000);
    if (items.length>=100 || items.some(t=>valid(t)&&t.peer===peer&&t.path===path)) throw Error('PICKUP_PENDING');
    const code=randomBytes(12).toString('hex');
    const ticket={sha,peer,path,id:randomBytes(5).toString('hex'),expires:ctx.now()+ctx.config.expiryMinutes*60000,
      digest:hash(code),state:'ready'};
    save([...items,ticket]);
    return `${ticket.id} · 仅限 ${peer} · ${ctx.config.expiryMinutes} 分钟内一次有效\n/发送 ${path.split('/').at(-1)} ${code}`;
  }
  function checkFree(path) {
    if (tickets().some(t=>t.path===path && valid(t))) throw Error('PICKUP_PENDING');
  }
  function remove(path,sha) {
    checkFree(path);
    return files.remove(path,sha);
  }
  function edit(input) {
    checkFree(input.path);
    return files.edit(input);
  }
  function execute(text) {
    const [,verb='list',path,arg,...rest]=text.split(/\s+/);
    if (verb==='list') return files.list().slice(-80).map(i=>i.path+' · '+i.size+' B').join('\n')||'工作区暂无文件。';
    if (verb==='search') return files.inspect({query:[path,arg,...rest].filter(Boolean).join(' ')})
      .map(r=>r.path+' #'+r.part+' · '+r.text).join('\n').slice(0,3200)||'没有找到匹配内容。';
    if (verb==='create') {
      const content=text.replace(/^\/files\s+create\s+\S+\s+/,'');
      if (!arg) return usage.join('\n');
      return '已创建 '+files.create(path,content).path;
    }
    if (verb==='history') return files.inspect({action:'history'}).slice(0,40)
      .map(f=>[f.id,f.path,f.reason,new Date(f.expires).toISOString()].join(' · ')).join('\n')||'暂无可恢复版本。';
    if (verb==='restore' && !rest.length) return '已恢复至 '+files.restore(path,arg).path;
    if (verb==='extract' && rest.length===2 && arg) return '已提取至 '+files.extract(path,rest[0],rest[1],arg).path;
    if (['move','replace','append'].includes(verb) && rest.length && (verb!=='move'||rest.length===1)) {
      const content=text.replace(/^\/files\s+\S+\s+\S+\s+\S+\s+/,'');
      return '已更新 '+edit({action:verb,path,sha:arg,dest:rest[0],content}).path;
    }
    if (verb==='csv'&&path&&!rest.length) return JSON.stringify(files.inspect({action:'csv',path,start:Number(arg??1)})).slice(0,3200);
    if (verb==='archive'&&path&&rest.length<=1) {
      const item=files.inspect({action:'archive',path,entry:arg,part:Number(rest[0]??1)});
      return item.sha+'\n'+(item.text??item.files.map(f=>f.path+' · '+f.size+' B').join('\n')).slice(0,3200);
    }
    if (rest.length) return usage.join('\n');
    if (verb==='receive' && ctx.config.capture && !path) {
      captureUntil=ctx.now()+300000;
      return '请在五分钟内发送一个文件，存入收件箱。';
    }
    if (verb==='cancel') {captureUntil=0;return '已取消接收。';}
    if (verb==='publish') return '已发布 '+files.publish(path,arg).path;
    if (verb==='remove') return remove(path,arg)?'已删除。':fail;
    if ((verb==='read'||verb==='sections') && path) {
      const item=files.inspect({path,part:Number(arg??1)});
      const detail=verb==='read'?item.text:item.titles?.map(([i,s])=>i+' · '+s).join('\n');
      return [item.path,item.sha,detail?.slice(0,2800)??'二进制文件'].join('\n');
    }
    if (verb==='issue') return issue(path,arg);
    if (verb==='tickets') return tickets().slice(-30).reverse()
      .map(t=>[t.id,t.peer,t.path,t.state==='ready'&&!valid(t)?'expired':t.state].join(' · ')).join('\n')||'暂无取件记录。';
    if (verb==='revoke') {
      const all=tickets(),item=all.find(t=>t.id===path&&valid(t));
      if (!item) return '未找到有效取件记录。';
      item.state='revoked';save(all);return '已撤销。';
    }
    return usage.join('\n');
  }
  ctx.registerInboundHook({phase:'file',name:'workspace:capture',handler:async call=>{
    if (!call.isOwner||call.kind!=='private'||ctx.now()>=captureUntil||call.attachments?.length!==1 ||
        call.attachments[0].kind!=='file') return;
    const [item]=call.attachments;
    captureUntil=0;
    call.claim();
    let result;
    try {result='已接收 '+files.capture(item.name,item.buffer.toString('base64')).path;}
    catch {result=fail;}
    await call.sendOwner(result);
    return true;
  }});
  ctx.registerInboundHook({phase:'command',name:'workspace:pickup',handler:async call=>{
    if (call.isOwner || call.kind!=='private' || !/^\/(?:发送|pickup)(?:\s|$)/.test(call.text)) return;
    call.claim();
    const [,name,code,extra]=call.text.split(/\s+/);
    if (!ctx.service.canPickup(call.key) || extra || !/^[0-9a-f]{24}$/.test(code)) return true;
    const all=tickets();
    const item=all.find(t=>valid(t)&&t.peer===call.key&&t.path.split('/').at(-1)===name&&t.digest===hash(code));
    if (!item) return true;
    let file;
    try {file=files.get(item.path,item.sha);} catch {item.state='stale';save(all);return true;}
    item.state='reserved';save(all);
    try {
      await ctx.service.pickupFile(call.key,{kind:'file',name,buffer:file.buffer});
      item.state='accepted';
    } catch {item.state='unknown';}
    if (!call.signal.aborted) save(all);
    return true;
  }});
  ctx.registerOwnerCommand({name:'workspace:manage',match:(s,c)=>c.kind==='private'&&c.isOwner&&/^\/files(?:\s|$)/.test(s),
    handler:async call=>{
      let result;
      try {result=execute(call.text);} catch {result=fail;}
      await call.sendOwner(result);return {handled:true};
    }});
  ctx.registerSessionHook('forgotten',()=>{
    captureUntil=0;
    const old=previous; previous=scope();
    files.erase(old);
    ctx.state.writeJsonAtomic(ticketFile(old),[]);
  });
  files.list();
  if (ctx.config.revisions) ctx.setInterval(()=>files.list(),3600000);
  ctx.registerStatusHook('workspace',()=>({files:files.list().length,capture:ctx.config.capture,create:ctx.config.create,
    active:tickets().filter(valid).length}));
  ctx.registerHelpSection({title:'文件工作区',lines:usage});
  return {
    inspect:files.inspect,
    download:({path,sha})=>{
      const item=files.get(path,sha);
      return {name:path.split('/').at(-1),bytes:item.buffer.toString('base64'),sha:item.sha};
    },
    change({action,path,name,bytes,content,dest,sha,id,entry}) {
      if (['append','replace','move'].includes(action)) return edit({action,path,sha,content,dest});
      if (action==='restore') return files.restore(id,dest);
      if (action==='extract' && sha) return files.extract(path,entry,dest,sha);
      if (action==='create') return files.create(path,content);
      if (action==='capture') return files.capture(name,bytes);
      if (action==='publish') return files.publish(path,dest,sha);
      if (action==='remove') return remove(path,sha);
      throw Error('FILE_ACTION');
    },
  };
}
