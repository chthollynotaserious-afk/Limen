import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';

function argumentsFor(args) {
  const flag={type:'boolean'},value={type:'string'};
  const options={role:value,workbench:flag,serve:flag,offline:flag,
    endpoint:value,name:value,server:value,gguf:value,compatibility:value};
  try {
    const {values,tokens}=parseArgs({args,options,tokens:true});
    if (tokens.length!==Object.keys(values).length) throw Error();
    if ([values.workbench,values.serve,values.offline].filter(Boolean).length>1) throw Error();
    return values;
  } catch {throw Error('LIMEN_ARGUMENTS');}
}

function contains(parent,child) {
  const rel=path.relative(parent,child);
  return !path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep);
}

// Check each existing component before descending. Never follow a link into
// another profile. SQLite files and their sidecars must have one owner path.
export function directoryExists(file) {
  const {root}=path.parse(file);
  let current=root;
  for (const part of file.slice(root.length).split(path.sep)) {
    current=path.join(current,part);
    const stat=fs.lstatSync(current,{throwIfNoEntry:false});
    if (!stat) return false;
    if (!stat.isDirectory()) throw Error('LIMEN_UNSAFE_PATH');
  }
  return true;
}

function checkPath(file) {
  if (!directoryExists(file)) return;
  const entries=fs.readdirSync(file);
  if (entries.some(n=>['config.json','config.previous.json','continuity','prepared'].includes(n)) ||
      (!entries.includes('limen.json') && entries.some(n=>!['.runtime.sqlite','.runtime.sqlite-journal','models'].includes(n)))) {
    throw Error('LIMEN_PROFILE_MISMATCH');
  }
  const pending=[file];
  while (pending.length) {
    const dir=pending.pop();
    for (const name of fs.readdirSync(dir)) {
      const child=path.join(dir,name);
      const stat=fs.lstatSync(child);
      if (stat.isDirectory()) pending.push(child);
      else if (!stat.isFile() || stat.nlink!==1) throw Error('LIMEN_UNSAFE_PATH');
    }
  }
}

function readProfile(file,role) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) {
    // A misplaced or imported database must never become a new character.
    const other=fs.readdirSync(path.dirname(file)).filter(n=>!['.runtime.sqlite','.runtime.sqlite-journal','models'].includes(n));
    if (other.length) throw Error('LIMEN_PROFILE_MISMATCH');
    return;
  }
  if (!stat.isFile() || stat.nlink!==1 || stat.size>16384) throw Error('LIMEN_PROFILE_MISMATCH');
  let data;
  try {data=JSON.parse(fs.readFileSync(file,'utf8'));}
  catch {throw Error('LIMEN_PROFILE_MISMATCH');}
  if (data?.version!==1 || data.role!==role ||
      Object.keys(data).some(k=>!['version','role','endpoint','name'].includes(k)) ||
      [data.endpoint,data.name].some(s=>s!==undefined && typeof s!=='string')) throw Error('LIMEN_PROFILE_MISMATCH');
  return data;
}

export function saveProfile(file,value) {
  const tmp=file+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx',flush:true});
    fs.renameSync(tmp,file);
  } finally {fs.rmSync(tmp,{force:true});}
}

export function limenRole(input) {
  if (typeof input!=='string') throw Error('LIMEN_ROLE_INVALID');
  const role=input.normalize('NFC');
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,39}$/u.test(role) ||
      /^(?:default|con|prn|aux|nul|com\d|lpt\d)$/i.test(role)) throw Error('LIMEN_ROLE_INVALID');
  return role;
}

export function limenHome(server) {
  const base=process.env.LIMEN_HOME??path.join(os.homedir(),'.limen');
  if (!path.isAbsolute(base)) throw Error('LIMEN_HOME_INVALID');
  const legacy=[process.env.DENIA_HOME,process.env.DENIA_WORKBENCH_HOME,
    ...['.denia-standalone','.denia-workbench','.denia-sandbox'].map(n=>path.join(os.homedir(),n))];
  for (const old of legacy.filter(Boolean).map(n=>path.resolve(n))) {
    if (contains(old,base) || contains(base,old) ||
        (server && contains(old,path.resolve(server)))) throw Error('LIMEN_HOME_CONFLICT');
  }
  return path.resolve(base);
}

// Called only by a Limen entry point. No business module is imported until
// both Denia and LifeSim will resolve to this same, dedicated workspace.
export function selectLimen() {
  const {offline,workbench,serve,role:input='local',...model}=argumentsFor(process.argv.slice(2));
  // Both legacy path modules inspect argv at import time, including --offline.
  process.argv.length=2;
  const web=!!(workbench || serve);
  const role=limenRole(input);
  const root=path.join(limenHome(model.server),offline?'offline':'roles',role);
  if (offline && Object.keys(model).length) throw Error('LIMEN_ARGUMENTS');
  checkPath(root);
  const token=process.env.LIMEN_ADMIN_TOKEN;
  for (const key of Object.keys(process.env)) {
    if (/^(?:DENIA_|DSS_|LIFESIM_|LIMEN_|TMPDIR$|TMP$|TEMP$)/i.test(key)) delete process.env[key];
  }
  process.env.DENIA_HOME=root;
  process.env.DENIA_WORKBENCH_HOME=root;
  if (web && token) {
    if (!/^[!-~]{32,256}$/.test(token)) throw Error('LIMEN_ADMIN_TOKEN_INVALID');
    process.env.DENIA_ADMIN_TOKEN=token;
  }

  return {product:'Limen',workbench:web,serve:web,async prepare(_file,{existing}={}) {
    const file=path.join(root,'limen.json');
    const {localModelSettings,workbenchWelcome}=await import('./workbench.mjs');
    const welcome=web?workbenchWelcome(file,'Limen'):undefined;
    const previous=readProfile(file,role);
    if (existing===false && previous) throw Error('ROLE_EXISTS');
    if (existing===true && !previous) throw Error('ROLE_MISSING');
    const config={persona:'只根据本次对话和已提供的笔记回答，不编造身份或经历。',
      publicPersona:'保护隐私，不推测身份。',plugins:{},life:false,evolution:false,background:false};
    if (web) config.adminPort=0;
    if (!offline) localModelSettings(config,Object.keys(model).length?model:previous??{});
    if (config.model && config.model.endpoint.length>2048) throw Error('LIMEN_ARGUMENTS');
    // A managed executable must be supplied explicitly on each invocation.
    if (!previous || model.endpoint!==undefined) {
      const next={version:1,role};
      if (config.model) Object.assign(next,{endpoint:config.model.endpoint,name:config.model.name});
      saveProfile(file,next);
    }
    // Bind the database to this role as well as separating files by directory.
    // The local channel accepts an ASCII ID, including for non-ASCII role names.
    const self=createHash('sha256').update(role).digest('hex');
    return {config,welcome,isolatedRole:role,
      saveModel(model) {
        const next={version:1,role};
        if (model) {
          const settings={};
          localModelSettings(settings,model);
          next.endpoint=settings.model.endpoint;
          next.name=settings.model.name;
        }
        saveProfile(file,next);
      },
      identity:{provider:'limen',owner:'local',self}};
  }};
}
