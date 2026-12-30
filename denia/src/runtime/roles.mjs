import {selectRoleText,roleSectionReport} from '../role-card.js';
import {safeText} from '../sensitive.js';

const nameOK=s=>typeof s==='string' && /^[\p{L}\p{N}_-]{1,40}$/u.test(s) && s!=='default';
const modes=Object.freeze({
  chat:'自然交谈，直接回应对方，不使用动作标签。',
  reserved:'一代仿真。以角色本人的口吻交谈，需要沉默时只返回 [SILENT]。',
  reserved2:'',
  focus:'专注模式。只围绕当前问题回答，先给结论，再简要说明依据。',
  brief:'用一句简短自然的话回应，优先保留关键事实。',
});
export function roleBook(db,isolatedRole) {
  if (isolatedRole!==undefined && !nameOK(isolatedRole)) throw Error('INVALID_ROLE');
  db.exec(`CREATE TABLE IF NOT EXISTS role_cards(room TEXT,name TEXT,revision INTEGER,body TEXT,previous TEXT,
    PRIMARY KEY(room,name));
    CREATE TABLE IF NOT EXISTS role_limits(room TEXT PRIMARY KEY,chars INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mode_prompts(room TEXT,mode TEXT,revision INTEGER,body TEXT,at INTEGER,PRIMARY KEY(room,mode,revision));
    CREATE TABLE IF NOT EXISTS role_state(room TEXT PRIMARY KEY,active TEXT,mode TEXT);`);
  const state=room=>{
    const saved=db.prepare('SELECT active,mode FROM role_state WHERE room=?').get(room);
    return {active:isolatedRole??saved?.active??'default',mode:saved?.mode??'reserved2'};
  };
  const get=(room,name)=>db.prepare('SELECT * FROM role_cards WHERE room=? AND name=?').get(room,name);
  const limit=room=>db.prepare('SELECT chars FROM role_limits WHERE room=?').get(room)?.chars??6000;
  function atomic(fn) {
    db.exec('SAVEPOINT update_role');
    try {const result=fn();db.exec('RELEASE update_role');return result;}
    catch(error) {db.exec('ROLLBACK TO update_role; RELEASE update_role');throw error;}
  }
  function preset(room,mode=state(room).mode) {
    if (typeof mode!=='string' || !Object.hasOwn(modes,mode)) return null;
    const rows=db.prepare('SELECT revision,body,at FROM mode_prompts WHERE room=? AND mode=? ORDER BY revision DESC')
      .all(room,mode);
    const base=modes[mode];
    const current=rows.shift()??{revision:0,body:base};
    return {mode,base,...current,backups:rows};
  }
  function editPreset(room,{mode,action,body,revision,restore}) {
    const old=preset(room,mode);
    if (!old || typeof mode!=='string' || revision!==old.revision) return false;
    if (action==='restore') body=restore===0?old.base:old.backups.find(r=>r.revision===restore)?.body;
    else if (action!=='save') return false;
    if (typeof body!=='string' || body.length>6000 || safeText(body)!==body ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(body)) return false;
    body=body.replaceAll('\r\n','\n').trim();
    if (action==='save' && !body) return false;
    if (body===old.body) return true;
    return atomic(()=>{
      db.prepare('INSERT INTO mode_prompts VALUES(?,?,?,?,?)').run(room,mode,revision+1,body,Date.now());
      db.prepare('DELETE FROM mode_prompts WHERE room=? AND mode=? AND revision<=?').run(room,mode,revision-10);
      return true;
    });
  }
  function change(room,action,name,body,revision) {
    // The CLI and every authenticated transport share this write boundary.
    // Changing character requires opening its own workspace and memory store.
    if (isolatedRole && !['mode','limit'].includes(action)) {
      if (name!==isolatedRole) return false;
      if (action==='use') return true;
      if (!['save','rollback'].includes(action)) return false;
    }
    const s=state(room);
    if (action==='limit') {
      if (!Number.isInteger(name) || name<1000 || name>20000 || (revision!==undefined && revision!==limit(room))) return false;
      return !!db.prepare('INSERT OR REPLACE INTO role_limits VALUES (?,?)').run(room,name).changes;
    }
    if (action==='mode' && Object.hasOwn(modes,name) && typeof name==='string') s.mode=name;
    else if (action==='use' && name==='default') s.active=name;
    else {
      if (!nameOK(name)) return false;
      const item=get(room,name);
      if (revision!==undefined && revision!==(item?.revision??0)) return false;
      if (action==='save') {
        if (typeof body!=='string' || (!isolatedRole && !body.trim()) || Buffer.byteLength(body)>65536 || safeText(body)!==body || body.includes('\0')) return false;
        if (!item && db.prepare('SELECT COUNT(*) n FROM role_cards WHERE room=?').get(room).n>=48) return false;
        return !!db.prepare(`INSERT INTO role_cards VALUES (?,?,1,?,NULL)
          ON CONFLICT(room,name) DO UPDATE SET previous=body,body=excluded.body,revision=revision+1`).run(room,name,body.trim()).changes;
      }
      if (!item) return false;
      if (action==='rename') {
        if (!nameOK(body) || get(room,body)) return false;
        return atomic(()=>{
          db.prepare('UPDATE role_cards SET name=?,revision=revision+1 WHERE room=? AND name=?').run(body,room,name);
          db.prepare('UPDATE role_state SET active=? WHERE room=? AND active=?').run(body,room,name);
          return true;
        });
      }
      if (action==='rollback' && item.previous!==null) {
        return !!db.prepare('UPDATE role_cards SET previous=body,body=previous,revision=revision+1 WHERE room=? AND name=?').run(room,name).changes;
      }
      if (action==='delete' && s.active!==name) return !!db.prepare('DELETE FROM role_cards WHERE room=? AND name=?').run(room,name).changes;
      if (action!=='use') return false;
      s.active=name;
    }
    db.prepare('INSERT OR REPLACE INTO role_state VALUES (?,?,?)').run(room,s.active,s.mode);
    return true;
  }
  function view(room,name,base) {
    const {active,mode}=state(room);
    name??=active;
    if (isolatedRole && name!==isolatedRole) return null;
    const row=name==='default'?{body:base,revision:0}:nameOK(name)?get(room,name):null;
    const format=mode==='reserved' || mode==='chat'?'v1':'v2';
    const selected=selectRoleText(row?.body??'',format);
    const source=selected || (isolatedRole?base:(row?.body?selectRoleText(base,format):base)||'你是 Denia。');
    const maxInjectChars=limit(room);
    const points=Array.from(source);
    const text=points.slice(0,maxInjectChars).join('');
    const instruction=preset(room,mode).body;
    return {active,mode,name,maxInjectChars,truncated:points.length>maxInjectChars,body:row?.body??'',revision:row?.revision??0,canRollback:row?.previous!=null,
      prompt:instruction?text+'\n'+instruction:text,
      modes:Object.keys(modes),sections:roleSectionReport(row?.body??'',format),
      ...(isolatedRole?{isolated:true}:{}),
      items:isolatedRole?[isolatedRole]:['default',...db.prepare('SELECT name FROM role_cards WHERE room=? ORDER BY name').all(room).map(x=>x.name)]};
  }
  return {state,view,change,preset,editPreset,isolatedRole,clear(room) {
    db.prepare('DELETE FROM mode_prompts WHERE room=?').run(room);
    db.prepare('DELETE FROM role_limits WHERE room=?').run(room);
    db.prepare('DELETE FROM role_state WHERE room=?').run(room);
    db.prepare('DELETE FROM role_cards WHERE room=?').run(room);
  }};
}

export function roleCommand(text,{room,store,persona}) {
  if (/^\/preset(?:\s|$)/u.test(text)) {
    const [,action='show',mode=store.roles.state(room).mode,body]=text.match(/^\/preset(?:\s+(\S+)(?:\s+(\S+)(?:\s+([\s\S]+))?)?)?$/u)??[];
    const current=store.roles.preset(room,mode);
    if (!current) return '未知会话模式。';
    if (action==='show') return mode+' · v'+current.revision+'\n'+(current.body||'沿用角色卡。');
    if (action==='list') return ['0 · 内置',...current.backups.map(r=>r.revision+' · '+r.body.slice(0,60))].join('\n');
    return store.roles.editPreset(room,{mode,action,body,revision:current.revision,restore:Number(body)})?
      '已更新模式提示词。':'用法 /preset show|list [模式] | save <模式> <正文> | restore <模式> <版本>';
  }
  const [,command,op,name,body]=text.match(/^\/(role|mode|角色|模式)(?:\s+(\S+)(?:\s+(\S+)(?:\s+([\s\S]+))?)?)?$/u)??[];
  if (!command) return;
  const {view,change,state}=store.roles;
  if (['mode','模式'].includes(command)) {
    if (!op) return state(room).mode;
    return !name && change(room,'mode',op)?'已切换模式 '+op:'可选 '+Object.keys(modes).join(' | ');
  }
  if (!op || op==='list') {
    const info=view(room,undefined,persona);
    return info.items.map(s=>(s===info.active?'* ':'  ')+s).join('\n');
  }
  if (op==='limit') {
    if (name!==undefined && (body || !/^\d+$/.test(name) || !change(room,'limit',Number(name)))) return '请输入 1000～20000 之间的整数。';
    return '角色卡注入上限 '+view(room,undefined,persona).maxInjectChars+' 字。';
  }
  if (op==='show') {
    const role=view(room,name,persona);
    return role?.body || (role?.isolated?'这是空白角色。':'未找到角色。');
  }
  if (['save','delete','use','rollback','rename'].includes(op) && change(room,op,name,body)) return '角色设置已更新，当前 '+state(room).active;
  if (store.roles.isolatedRole) return '当前角色 '+store.roles.isolatedRole+
    '。用 /role save '+store.roles.isolatedRole+' <角色说明> 编辑，或重新启动时用 --role <名称> 打开另一份独立档案。';
  return '用法 /role list | show [名称] | save <名称> <内容> | use <名称> | rename <名称> <新名称> | limit [字数] | rollback <名称> | delete <未使用的名称>';
}
