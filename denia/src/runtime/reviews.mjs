import {randomBytes} from 'node:crypto';

// An agent can propose a single typed operation. Confirmation is local,
// expires with the exact plugin instance, and is never itself a tool.
const proposed=/^\/(?:worker request|entry (?:add|draft|schedule)|dream (?:approve|reject)|outbox (?:at|in|daily|weekly|edit|cancel|text|burst|reply|poke|voice|file|image|record|video|sticker|selfie|forward|twitter)|files (?:issue|publish|create|append|replace|move|remove|restore|extract)|social (?:read|mode|close|quota|guide|tier|rate|wake)|mail (?:mark|draft|reply)|qzone (?:comment|like|post)|slang (?:submit|add)|feedback (?:improve|good)|mood report|book (?:propose|remove|edit|clear)|card (?:add|remove)|task (?:add|cancel|snooze|done)|remind|pc (?:begin|pause|note|finish|cancel|write|append|mkdir|move|import|export|open_app|open_url|open_doc|close_app|watch_app|watch_status|arknights_daily|word_open|word_insert|word_replace|word_style|word_save|ui_snapshot|ui_click|ui_type|key|mouse|screenshot)|sticker (?:save|tags|remark|remove|collect|manage|note|sync|pull|official)|wake \d{1,2}:\d{2}|tts (?:on|off|use)|twitter (?:follow|unfollow)|room (?:auto|draft)|mode (?:chat|reserved|reserved2)|home (?:buy|place|move|remove|deposit|withdraw))(?=\s|$)/;
export function reviewQueue(app) {
  const pending=new Map();
  const instance=plugin=>plugin==='core'?app:app.host.getPluginStatus(plugin)?.state==='active'&&
    app.host.getPluginInstance(plugin);
  function prune() {
    for (const [id,row] of pending) {
      if (Date.now()>=row.expires || row.instance!==instance(row.plugin) || app.store.epoch(app.room)!==row.epoch) pending.delete(id);
    }
  }
  const list=()=>{
    prune();
    return [...pending.values()].map(({id,name,text,expires})=>({id,name,text,expires}));
  };
  function propose(route,name) {
    prune();
    const target=route && instance(route.plugin);
    if (!target || !/^[a-z][a-z0-9_]{1,60}$/.test(name) || !proposed.test(route.text) ||
        !app.config.pluginCommands || route.text.length>4096 || pending.size>=32) throw Error('REVIEW_DENIED');
    const old=[...pending.values()].find(p=>p.text===route.text);
    const id=old?.id??randomBytes(6).toString('hex');
    const expires=old?.expires??Date.now()+300000;
    if (!old) pending.set(id,{id,name,text:route.text,expires,instance:target,plugin:route.plugin,epoch:app.store.epoch(app.room)});
    return {id,expires,approvalRequired:true,executed:false,preview:route.text};
  }
  function resolve(input) {
    if (!/^\/review(?:\s|$)/.test(input)) return {text:input};
    const [,action='list',id,extra]=input.split(/\s+/);
    const items=list();
    if (action==='list') return {reply:items.map(row=>row.id+' · '+row.name+' · '+row.text.slice(0,80)).join('\n')||'暂无待审核提案。'};
    const row=pending.get(id);
    if (!row||extra) return {reply:'提案不存在或已过期。'};
    if (action==='show') return {reply:row.text+'\n批准这一步 /review approve '+id+' · 拒绝 /review reject '+id};
    if (action==='approve') {pending.delete(id);return {text:row.text};}
    if (action==='reject') {pending.delete(id);return {reply:'已拒绝。'};}
    return {reply:'用法 /review list | show | approve | reject'};
  }
  return {list,propose,resolve,clear:()=>pending.clear()};
}
