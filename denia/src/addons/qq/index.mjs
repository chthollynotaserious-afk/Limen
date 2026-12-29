const usage='/qq status | requests | accept|reject <确认码> | contacts private|group | members group:群号 | detail|forward <会话> <消息号> | mute|unmute|clear <会话> | sync <会话> [1-100]';
export function createPlugin(ctx) {
  const port=ctx.service;
  const state=()=>{
    try {return port?.status?.()??{connected:false};}
    catch {return {connected:false};}
  };
  async function run(text) {
    const [,action='status',value,count,extra]=text.trim().split(/\s+/);
    if (extra || (count && !['sync','detail','forward'].includes(action))) return usage;
    if (action==='status') return JSON.stringify(state());
    if (!port?.requests) return 'QQ 账号未连接。';
    if (action==='requests') {
      const list=await port.requests();
      return list.map(x=>x.code+' '+x.id+' '+x.comment).join('\n') || '无待处理申请。';
    }
    if (['accept','reject'].includes(action) && /^[a-f0-9]{12}$/.test(value)) {
      await port.decide(value,action==='accept');
      return action==='accept'?'已同意。会话白名单保持不变。':'已拒绝。';
    }
    if (action==='contacts' && ['private','group'].includes(value)) {
      return (await port.contacts(value)).map(x=>x.id+' '+x.name).join('\n').slice(0,3000) || '没有已授权联系人。';
    }
    if (!/^(?:private|group):[1-9]\d{4,15}$/.test(value)) return usage;
    if (action==='members') return (await port.members(value)).map(m=>m.id+' '+m.name+' '+m.role).join('\n').slice(0,3500)||'暂无可见成员。';
    if (['detail','forward'].includes(action)&&count) {
      const result=await port.inspect(value,count,action);
      return (Array.isArray(result)?result.join('\n'):JSON.stringify(result)).slice(0,3500)||'没有可见消息。';
    }
    if (action==='sync') {
      if (count && !/^(?:[1-9]\d?|100)$/.test(count)) return usage;
      const result=await port.sync(value,Number(count??30));
      return '已同步 '+result.imported+' 条。';
    }
    if (action==='clear') {await port.clear(value);return '已清除该会话的同步内容。';}
    if (['mute','unmute'].includes(action)) return (await port.mute(value,action==='mute')).muted?'已静音。':'已取消静音。';
    return usage;
  }
  ctx.registerOwnerCommand({name:'qq:manage',match:(text,c)=>c.isOwner && c.kind==='private' && /^\/qq(?:\s|$)/.test(text),
    handler:async c=>{
      let reply;
      try {reply=await run(c.text);}
      catch {reply='操作未完成或结果未知。请检查权限与账号状态，不会自动重试。';}
      await c.sendOwner(reply);
      return {handled:true};
    }});
  ctx.registerHelpSection({title:'QQ',lines:[usage]});
  ctx.registerStatusHook('qq',state);
}
