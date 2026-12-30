import {shareCommand} from './model-shares.mjs';
import {updateText} from './release.mjs';
import {roleCommand} from './roles.mjs';
import {safeText} from '../sensitive.js';
// Core commands never reach an extension or a model. Only the owner
// dispatcher can construct these handlers.
export async function ownerCommand(text,event,{key,room,store,host,life,profile,evolution,routines,
  evolving,config,recall,forget,router,chat,persona,updates,setActivity}) {
  const share=shareCommand(text,router);
  if (share!==undefined) return share;
  if (text==='/activity'||text==='/activity status') return JSON.stringify(store.social.status());
  if (text==='/activity pause'||text==='/activity resume') return setActivity(text.endsWith('pause')).paused?
    '已暂停社交回复与主动问候。':'已恢复社交回复与主动问候。';
  if (/^\/updates(?:\s|$)/.test(text)) return updateText(updates,text.slice(8).trim());
  const role=roleCommand(text,{room,store,persona});
  if (role!==undefined) return role;
  if (/^\/model\s/.test(text)) {
    const [,purpose,id,extra,effort,tail]=text.split(/\s+/);
    if (purpose==='pin') return !tail&&router?.pin(id,extra,effort)?
      '已固定该场景的本地模型偏好。':'无法固定该场景、模型或推理档位。';
    if (purpose==='default') return !extra&&router?.follow(id)?
      '已恢复跟随配置的默认顺序。':'没有该场景。';
    return !extra && router?.prefer(purpose,id)?'本次进程已更新模型优先级。':'只能选择该场景已授权的模型。';
  }
  if (text==='/models') return JSON.stringify(router?.status()??{configured:!!chat});
  if (/^\/(?:session|会话)(?:\s|$)/u.test(text)) {
    const [,action='list',name,extra]=text.split(/\s+/u);
    const threads=store.threads;
    if (action==='list') return threads.all(room).map(t=>(t.active?'* ':t.archived?'[归档] ':'  ')+t.name).join('\n');
    if (!extra && threads.select(room,action,name)) return '当前会话 '+threads.current(room);
    return '用法 /session list | new <名称> | switch <名称> | archive <非当前会话>';
  }
  if (text.startsWith('/prefer ')) {
    const [,name,value] = text.match(/^\/prefer\s+(\S+)\s+(.+)$/u) ?? [];
    return (name && evolution?.preference(key,name,value,event) ? '偏好已更新。' : '未更新偏好。');
  }
  if (text.startsWith('/now ') || text.startsWith('/why ')) {
    const values = evolution?.decisions(key,text.slice(5).trim(),text.startsWith('/why '));
    return (values?.join(' → ') || '没有可用的偏好记录。');
  }
  if (text === '/consolidate') {
    const pass = evolution?.consolidate(key);
    return (pass ? JSON.stringify({ scanned: pass.scanned, merged: pass.merged, links: pass.links })
      : '今日已整理或当前未启用。');
  }
  if (text === '/emotion-rollback') return (evolution?.rollback().ok ? '情绪已回滚。' : '当前无法回滚。');
  if (text === '/outreach on' || text === '/outreach off') {
    const enabled=routines?.enable(text.endsWith(' on'));
    return (enabled ? '本次运行已允许主动私聊。' : '主动私聊投递关闭。');
  }
  if (text === '/routines') return (JSON.stringify(routines?.status() ?? []));
  if (text === '/profile') return (JSON.stringify(profile ? {
    migrated: true, cards: profile.cards, recall: store.recallEnabled(room), frozen: !evolving,
  } : { migrated: false }));
  if (text.startsWith('/recall ')) {
    const query = text.slice(8).trim();
    const history = [store.search(room,query), recall(query)].filter(Boolean);
    return (history.join('\n') || '没有可用的历史记忆。');
  }
  if (text==='/plugins') {
    return host.status().plugins.map(p=>p.id+' '+p.state+(p.faults?' ('+p.faults+')':'')).join('\n') || '未安装插件。';
  }
  if (text==='/plugin' || text.startsWith('/plugin ')) {
    if (config.pluginControl!==true) return '插件管理未开放。';
    const [,verb,id]=text.match(/^\/plugin\s+(start|stop|restart)\s+([a-z0-9][a-z0-9-]{0,47})$/)??[];
    if (!id) return '用法 /plugin start|stop|restart <id>';
    if (!Object.hasOwn(config.plugins??{},id) || config.plugins[id].enabled!==true ||
        !host.getPluginStatus(id)) return '该插件未在配置中授权。';
    const action={start:'enable',stop:'disable',restart:'restart'}[verb];
    try {
      const result=await host[action](id);
      if (!result.ok) return result.error==='PLUGIN_BUSY'?'插件正在使用中，请先结束会话。':'插件操作失败。';
      return id+' '+host.getPluginStatus(id).state;
    } catch {return '插件操作失败，请检查当前状态。';}
  }
  if (text === '/status') return (JSON.stringify(host.status()));
  if (text === '/help') {
    const extra = config.pluginCommands === true ? host.getHelpSections().flatMap(section => section.lines) : [];
    if (config.tools?.proposals) extra.push('/review list | show | approve | reject <编号>');
    if (config.pluginControl===true) extra.unshift('/plugin start|stop|restart <id>');
    return (['/status /activity pause|resume|status /updates [关键词] /models /weight [会话 比例] /model <场景> <模型名|reset> /model pin <场景> <模型名> [推理档位] /model default <场景> /role /mode /preset /plugins /session /routines /outreach on|off /profile /prefer <名称> <值> /now <名称> /why <名称> /consolidate /emotion-rollback /recall <关键词> /life /remember <内容> /memory /forget', ...extra].join('\n'));
  }
  if (text === '/life') return (JSON.stringify(life?.snapshot() ?? { enabled: false }));
  if (text.startsWith('/remember ')) {
    store.remember(room, safeText(text.slice(10).trim()).slice(0, 500));
    return ('记下了。');
  }
  if (text === '/memory') return (store.notes(room).join('\n') || '暂无记录。');
  if (text === '/forget') {
    await forget();
    if (store.roles.isolatedRole) return '已清空当前角色的说明、笔记和上下文。';
    return ('已清除本会话的笔记和上下文。' + (profile ? '本会话已停止调用历史记忆，原始存档保留。' : ''));
  }
  return undefined;
}
