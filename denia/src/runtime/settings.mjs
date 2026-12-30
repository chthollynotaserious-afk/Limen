import {accessSnapshot,updateAccess} from './access.mjs';
import fs from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {dataPath} from '../paths.mjs';
import {validatePluginConfig} from '../plugin-host/schema.mjs';
import {validateManifest} from '../plugin-host/loader.mjs';

// Account lists need a separate local grant. Credentials, endpoint addresses,
// external action switches and executables stay in the local files.
const tunable=new Set(['idleMinutes','cooldownMinutes','historyLimit','maxTranscript','pendingTtlMs','maxChars',
  'maxCallSeconds','maxPromptChars','maxOutputTokens','maxMinutesPerDay','maxCallsPerDay','maxRunsPerDay',
  'windowStart','windowEnd','startHour','endHour','quietStart','quietEnd','style','idleWatch','sampleLimit',
  'intervalMs','checkEveryMs','initialCheckDelayMs','dailyLimit','maxWakePerMinute','maxWakePerHour','limit','replyMode','callTimeoutMs']);
const flags=['pluginCommands','pluginControl','life','evolution'];
const hash=value=>createHash('sha256').update(value).digest('hex');
const plain=v=>v && typeof v==='object' && !Array.isArray(v);
function read(file) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return;
  if (!stat.isFile() || stat.nlink!==1 || stat.size>1048576 || fs.realpathSync(file)!==file) throw Error('SETTINGS_FILE');
  const value=fs.readFileSync(file,'utf8');
  const data=JSON.parse(value);
  if (!plain(data)) throw Error('SETTINGS_FILE');
  return {value,data,version:hash(value)};
}
function atomic(file,value) {
  const tmp=file+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(tmp,value,{mode:0o600,flag:'wx',flush:true});
    fs.renameSync(tmp,file);
  } finally {fs.rmSync(tmp,{force:true});}
}
function manifest(id) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) return;
  for (const dir of ['plugins','addons']) {
    const url=new URL('../'+dir+'/'+id+'/manifest.json',import.meta.url);
    if (fs.existsSync(url) && fs.lstatSync(url).isFile()) {
      const def=JSON.parse(fs.readFileSync(url,'utf8'));
      if (validateManifest(def,id).ok) return def;
    }
  }
}
function editor(settings,app) {
  const fields=[];
  for (const key of flags) fields.push({key,type:'boolean',value:settings[key]===true});
  for (const [id,options] of Object.entries(settings.plugins??{})) {
    const def=manifest(id);
    if (!def || !plain(options)) continue;
    if (app.adminPlugins?.includes(id)) fields.push({plugin:id,key:'enabled',type:'boolean',value:options.enabled===true});
    for (const [key,rule] of Object.entries(def.configSchema.properties??{})) {
      if (!tunable.has(key) || !['boolean','string','number','integer'].includes(rule.type)) continue;
      const {type,min,max}=rule;
      fields.push({plugin:id,key,type,min,max,value:options[key]??rule.default??null,choices:rule.enum});
    }
  }
  return fields;
}
function validate(config) {
  if (config.evolution===false && config.routines ||
      config.continuity && !config.evolution && config.background ||
      config.routines && (config.routines.diary || config.routines.dream) && !config.plugins?.['diary-dream']?.enabled) {
    throw Error('SETTINGS_CONFLICT');
  }
  for (const [id,raw] of Object.entries(config.plugins??{})) {
    const def=manifest(id);
    if (raw?.enabled && !def) throw Error('SETTINGS_PLUGIN');
    if (def && !validatePluginConfig(id,def.configSchema,raw).ok) throw Error('SETTINGS_PLUGIN');
  }
}
export function settingsStore(app,restrict) {
  const file=dataPath('config.json'),backup=dataPath('config.previous.json');
  const running=read(file)?.version;
  let saved=running;
  // A maintenance request may activate this instance's own validated edits.
  // A file replaced by another process requires a manual local restart.
  function snapshot() {
    const current=read(file);
    if (!current || current.version!==saved) throw Error('SETTINGS_STALE');
    validate(current.data);
    return current;
  }
  function inspect() {
    const current=read(file);
    let canRestore=false;
    try {canRestore=!!current && read(backup)?.data.after===current.version;} catch {}
    return {access:current?accessSnapshot(current.data,app):null,revision:current?.version??null,writable:app.adminSettings===true && !!current,
      changed:!!current && current.version!==running,canRestore,fields:editor(current?.data??app,app)};
  }
  function update({revision,restore,changes,access}) {
    const current=read(file);
    if (app.adminSettings!==true || !current) throw Error('SETTINGS_DISABLED');
    if (revision!==current.version) throw Error('SETTINGS_STALE');
    if (access!==undefined && (restore||changes!==undefined)) throw Error('SETTINGS_CONFLICT');
    let output;
    if (restore===true) {
      const old=read(backup)?.data;
      if (old?.after!==revision || typeof old?.before!=='string' || hash(old.before)!==old.digest) throw Error('SETTINGS_STALE');
      output=old.before;
    } else if (access!==undefined) {
      updateAccess(current.data,app,access);
      output=JSON.stringify(current.data,null,2)+'\n';
    } else {
      if (!Array.isArray(changes) || !changes.length || changes.length>128) throw Error('SETTINGS_CONFLICT');
      const fields=editor(current.data,app);
      for (const change of changes) {
        const field=fields.find(f=>f.key===change?.key && f.plugin===change?.plugin);
        if (!field || change.value===undefined) throw Error('SETTINGS_DENIED');
        if (field.plugin) current.data.plugins[field.plugin][field.key]=change.value;
        else if (typeof change.value==='boolean') current.data[field.key]=change.value;
        else throw Error('SETTINGS_CONFLICT');
      }
      output=JSON.stringify(current.data,null,2)+'\n';
    }
    if (Buffer.byteLength(output)>450000) throw Error('SETTINGS_FILE');
    validate(JSON.parse(output));
    if (read(file)?.version!==revision) throw Error('SETTINGS_STALE');
    const copy=JSON.stringify({before:current.value,digest:current.version,after:hash(output)});
    if (Buffer.byteLength(copy)>1048576) throw Error('SETTINGS_FILE');
    atomic(backup,copy);
    if (read(file)?.version!==revision) throw Error('SETTINGS_STALE');
    const effective=accessSnapshot(JSON.parse(output),app);
    if (effective&&restrict&&(access!==undefined||restore)) restrict(effective);
    atomic(file,output);
    saved=hash(output);
    return inspect();
  }
  return {inspect,update,snapshot};
}
