import {createHash} from 'node:crypto';
import {catalogue} from './catalogue.mjs';

export const version='1.0.0';
const notes=[
  ['107aff6','modules','空插件目录和完整模块均可在独立文件系统和网络命名空间中启动。'],
  ['76a3e39','perception','本地中文语音识别与合成可用于音频轮次。'],
  ['cbaee83','models','支持按场景选择模型和推理档位。'],
  ['3a3dade','tasks','发件箱支持按日或按周排期，跟随指定时区。'],
  ['d4b693c','capture','可隔离回放情绪样本并查看真实生成的提示词。'],
  ['eff93d9','sources','提供跨平台阅读与操作记录，支持按来源筛选。'],
  ['f21aa87','bili','公开动态同步使用发送前记录，回执未知时不会自动重发。'],
];
// Identifies the packaged capability catalogue. A distribution's binary checksum
// is supplied separately. No git process, filesystem scan or service query here.
export const buildId='denia-'+version+'-'+createHash('sha256').update(JSON.stringify([catalogue,notes])).digest('hex').slice(0,12);
const iso=at=>new Date(at).toISOString();
const rules=['仅表示独立版在本机载入的能力。verified 为本地测试覆盖，testing 需查阅限制。',
  '已启用模块仍受授权、可选组件和设备条件限制。未连接线上环境。版本回退不计为升级。'];
function compare(a,b) {
  const y=b.split('.');
  for (const [i,v] of a.split('.').entries()) if (+v!==+y[i]) return +v-+y[i];
  return 0;
}

// Keep the last 32 observed changes for the installation. Reading the ledger
// or starting the same build again has no side effects on version history.
export function releaseJournal(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_versions(
    seq INTEGER PRIMARY KEY, version TEXT NOT NULL, build TEXT NOT NULL, at INTEGER NOT NULL,
    previous TEXT, change TEXT NOT NULL
  )`);
  const list=()=>db.prepare('SELECT version,build,at,previous,change FROM local_versions ORDER BY seq DESC LIMIT 32').all();
  function observe(label=version,build=buildId,at=Date.now()) {
    if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(label)||!/^[\w.-]{1,96}$/.test(build)||!Number.isSafeInteger(at)) throw Error('INVALID_BUILD');
    const prior=list()[0];
    if (prior?.build===build && prior.version===label) return;
    const change=!prior?'first':label===prior.version?'revision':compare(label,prior.version)<0?'rollback':'upgrade';
    db.prepare('INSERT INTO local_versions(version,build,at,previous,change) VALUES (?,?,?,?,?)')
      .run(label,build,at,prior?.build??null,change);
    db.exec('DELETE FROM local_versions WHERE seq <= (SELECT max(seq)-32 FROM local_versions)');
  }
  return {observe,list};
}

function available(id,config,enabled,cfg) {
  switch(id) {
    case 'authorization':return config.onebot||config.toolsPort!=null;
    case 'admin':case 'access':case 'notices':return config.adminPort!=null;
    case 'maintenance':return config.adminPort!=null && config.adminMaintenance;
    case 'tools':return config.toolsPort!=null;
    case 'app':return config.appPort!=null;
    case 'calls':return cfg('voice').callPort!=null||cfg('voice').audioCalls;
    case 'continuity':return config.continuity;
    case 'sources':return ['bili','qzone','web-explore','twitter'].some(enabled);
    case 'prompts':return config.tools?.ownerData && config.tools.scopes?.includes('messages');
    case 'models':case 'meter':return config.model||config.managedModel||config.routing;
    case 'greetings':return !!cfg('room-outreach').morning;
    case 'capture':return cfg('affect').capture;
    case 'world':return config.life!==false && config.evolution;
    case 'outreach':return cfg('room-outreach').automatic && config.background;
    case 'tasks':return cfg('outbox').scheduled;
    case 'video':return cfg('perception').videoTools;
    case 'game':return cfg('desktop').daily && cfg('desktop').applications?.includes('maa') && cfg('desktop').gateway && cfg('desktop').features?.includes('apps') &&
      cfg('desktop').applications?.includes('arknights');
    case 'visual':return cfg('selfie').generation?.protocol==='worker';
    case 'twitter':case 'web':return cfg(id==='web'?'web-explore':'twitter').reader;
    case 'voice':return cfg('voice').synthesis || cfg('voice').packs?.length;
    case 'alarm':return cfg('wake-call').generation;
    case 'slang':return cfg('personality').research;
    default:return true;
  }
}

export function awareness({config,enabled,cfg,journal},{query='',status='all',includeSummary=false,limit=10}={}) {
  if (typeof query!=='string'||query.length>80 || !['all','testing','verified'].includes(status) ||
    typeof includeSummary!=='boolean'||!Number.isInteger(limit)||limit<1||limit>60) throw Error('BAD_REQUEST');
  const term=query.trim().toLowerCase(),match=v=>!term||v.toLowerCase().includes(term);
  const active=catalogue.filter(([id,,,,modules])=>modules.every(enabled) &&
    (!modules.length||config.pluginCommands===true) && available(id,config,enabled,cfg));
  const capabilities={};
  for(const kind of ['verified','testing']) {
    const rows=active.filter(row=>row[5]===kind);
    capabilities['total_'+kind]=rows.length;
    if (status==='all'||status===kind) capabilities[kind]=rows
      .filter(row=>match(row.slice(0,5).join(' '))).slice(0,limit)
      .map(([id,name,summary,scope,modules])=>({id,name,summary,status:kind,modules:[...modules],limitations:[scope]}));
  }
  const history=journal.list(),installed=history[0],rollback=history.find(r=>r.change==='rollback');
  const updates=notes.filter(([,category])=>active.some(row=>row[0]===category));
  const recent=updates.filter(x=>match(x.join(' '))).reverse().slice(0,limit)
    .map(([patch_id,category,summary])=>({patch_id,category,summary,build_id:buildId}));
  const result={available:true,denia_version:version,release_version:version,build_id:buildId,
    latest_verified_patch_id:updates.at(-1)?.[0]??null,
    latest_release:{release_id:version,build_id:buildId,timestamp:iso(installed.at),change:installed.change,
      verification_mode:'local_isolated',patch_ids:updates.map(x=>x[0]),summary:'独立进程、模块装配与本机权限管理'},
    recent_rollback:rollback?{release_id:rollback.previous,rolled_back_at:iso(rollback.at),to:rollback.build,reason:'本机载入了更低版本'}:null,
    recent_verified_updates:recent,capabilities,rules:[...rules]};
  if (includeSummary) result.latest_summary_md=['## Denia '+version,...recent.map(r=>'- '+r.summary),...rules].join('\n');
  return result;
}

export function updateText(read,query='') {
  if (query.length>80) return '检索词最多 80 个字符。';
  const report=read({query,limit:6});
  const {verified,testing}=report.capabilities;
  const lines=query?[...verified,...testing].map(r=>r.name+' · '+r.summary+'。'+r.limitations[0]):
    report.recent_verified_updates.map(r=>r.summary);
  return ['Denia 独立版 '+version+' · 本机记录',...(lines.length?lines:['没有匹配的已启用能力。']),
    '用 /updates 关键词 查询当前能力与限制。'].join('\n');
}
