import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DATA_ROOT,dataPath} from '../paths.mjs';
import {account,accountAccess,allowedRooms} from '../channels/identity.mjs';

const lists=['groups','peers','ignore','denyPeers','denyGroups'];
const refuse=()=>{throw Error('SETTINGS_DENIED');};
function accessFields(config) {
  const {owner,self}=config;
  return {owner:String(owner),self:String(self),...Object.fromEntries(lists.map(k=>[k,(config[k]??[]).map(String)]))};
}
export function accessSnapshot(config,app) {
  if (!app.adminAccess||!app.onebot||!config.onebot) return null;
  if (['owner','self'].some(k=>String(config.onebot[k])!==String(app.onebot[k]))) return null;
  return accessFields(config.onebot);
}
export function updateAccess(config,app,patch) {
  const before=accessSnapshot(config,app);
  if (!before||!patch||typeof patch!=='object'||Array.isArray(patch)||!Object.keys(patch).length) refuse();
  for (const [field,list] of Object.entries(patch)) {
    if (!lists.includes(field)||!Array.isArray(list)||list.length>500||!list.every(account)||
        new Set(list.map(String)).size!==list.length) refuse();
    config.onebot[field]=list.map(String);
  }
  const next=config.onebot;
  try {
    accountAccess(next);
    const allowed=allowedRooms(next);
    for (const k of Object.keys(next.groupPolicy??{})) if (!allowed.has('group:'+k)) refuse();
    for (const cfg of Object.values(config.plugins??{})) {
      if (!cfg?.enabled) continue;
      for (const list of [cfg.targets,cfg.peers]) if (Array.isArray(list)) {
        for (const key of list) if (/^(group|private):/.test(key)&&!allowed.has(key)) refuse();
      }
    }
  } catch {refuse();}
}

// Harden only explicitly named, process-owned local files and directories.
// Never traverse user content or accept a path from a management request.
const dirs=['','state','private','diary','models'];
const files=['.runtime.sqlite','denia.sqlite','config.json','config.previous.json'];
export function inspectPermissions(app,apply=false) {
  const supported=typeof process.getuid==='function'&&!!fs.constants.O_NOFOLLOW;
  const writable=supported&&app.adminSettings===true&&app.adminAccess===true;
  if (apply&&!writable) refuse();
  const home=os.homedir(),issues=[],checked=[];
  if (!supported) return {supported:false,writable:false,checked,issues};
  if (home===DATA_ROOT||home.startsWith(DATA_ROOT+path.sep)||path.dirname(DATA_ROOT)===DATA_ROOT||
    fs.realpathSync(DATA_ROOT)!==DATA_ROOT) refuse();
  for (const name of [...dirs,...files]) {
    const file=dataPath(name);
    const directory=dirs.includes(name),target=directory?0o700:0o600;
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if (!stat) continue;
    const label=name||'DENIA_HOME';
    if (stat.uid!==process.getuid()||!(directory?stat.isDirectory():stat.isFile()&&stat.nlink===1)) {
      issues.push({name:label,reason:'unsafe'});continue;
    }
    let mode=stat.mode&0o7777;
    if (apply && mode!==target) {
      const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      try {
        const current=fs.fstatSync(fd);
        if (current.ino!==stat.ino||current.dev!==stat.dev||stat.uid!==current.uid||!directory&&current.nlink!==1) refuse();
        fs.fchmodSync(fd,target);
        mode=fs.fstatSync(fd).mode&0o7777;
      } finally {fs.closeSync(fd);}
    }
    if (mode!==target) issues.push({name:label,reason:'mode'});
    checked.push({name:label,mode:mode.toString(8),target:target.toString(8)});
  }
  return {supported,writable,checked,issues};
}
