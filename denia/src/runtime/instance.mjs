import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// An OS-backed SQLite lock disappears on crash. No PID reuse check or stale
// file deletion is needed. A second process never opens the live state files.
export function lockHome(root) {
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  const file=path.join(root,'.runtime.sqlite');
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!fs.lstatSync(root).isDirectory() || (stat && (!stat.isFile() || stat.nlink!==1))) throw Error('DENIA_HOME_INVALID');
  const db=new DatabaseSync(file);
  try {
    fs.chmodSync(file,0o600);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;');
  } catch (error) {
    db.close();
    throw Error([5,6].includes(error.errcode)?'DENIA_HOME_BUSY':'DENIA_HOME_INVALID');
  }
  let held=true;
  return ()=>{if (held) {db.close();held=false;}};
}
