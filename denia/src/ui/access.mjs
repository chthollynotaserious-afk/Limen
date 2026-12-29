export async function accessControls(ui,settings) {
  const {h,card,title,row,chip,grid,field,input,list,item,small,muted,call,show,notice,confirmChange}=ui;
  const security=await call('/manage/security');
  const results=[];
  if (security.supported) {
    const {checked,issues}=security;
    const repair=async()=>{
      if (!await confirmChange('仅将下列 Denia 自有目录设为 700、普通文件设为 600？不会递归更改内容或跟随链接。')) return;
      const response=await call('/manage/harden',{confirm:true});
      await show();notice(response.issues.length?'仍有无法调整的项目，请在本机检查。':'已收紧本地访问权限。');
    };
    results.push(card(title('本机文件权限',chip(issues.length?'待检查 '+issues.length+' 项':'已检查',issues.length?'warn':true)),
      muted('检查数据根目录、状态、日记、模型、私有资料目录，以及主数据库和配置文件。符号链接与共享文件会跳过。'),
      list(checked.map(r=>item(r.name,'目标 '+r.target,chip(r.mode,r.mode===r.target||'warn'))),'未发现可检查项目。'),
      ...issues.filter(r=>r.reason==='unsafe').map(r=>muted(r.name+' 存在链接或所属用户不符，已跳过。')),
      security.writable&&issues.some(r=>r.reason==='mode')?row(small('收紧本机权限',repair)):null));
  }
  if (settings.access) {
    const access=settings.access;
    const editors={},labels={peers:'允许私聊',groups:'允许群聊',ignore:'忽略这些用户的消息',denyPeers:'拒绝私聊',denyGroups:'拒绝群聊'};
    const save=async()=>{
      const patch={},description=[];
      for (const [key,el] of Object.entries(editors)) {
        const next=el.value.split(/[\s,，、]+/u).filter(Boolean);
        if (next.some(v=>!/^[1-9]\d{4,15}$/.test(v))) return notice('请用空格分隔有效的账号或群号。',true);
        if (next.join(' ')===access[key].join(' ')) continue;
        patch[key]=next;description.push(labels[key]+' → '+(next.join('、')||'空'));
      }
      if (!description.length) return;
      if (!await confirmChange('保存下面的变更？拒绝立即生效，新增访问权限下次启动生效。\n'+description.join('\n'))) return;
      await call('/manage/configure',{revision:settings.revision,access:patch,confirm:true});
      await show();notice('访问设置已保存。授权范围只会在下次启动时扩大。');
    };
    results.push(card(title('QQ 访问范围',chip('账号 '+access.self)),
      muted('主人 '+access.owner+' · 用空格分隔。拒绝优先。被插件引用的会话可放入拒绝列表，移出允许列表前请先解除引用。'),
      ...Object.entries(labels).map(([key,label])=>{
        const edit=editors[key]=input(label,access[key].join(' '),true);
        edit.disabled=!settings.writable;
        return field(label,edit);
      }),settings.writable?row(small('保存访问范围',save)):null));
  }
  return results.length?[grid(...results)]:[];
}
