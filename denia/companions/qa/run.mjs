// The application never inherits the caller's profile, service tokens or
// data directory. Optional reports go to a new directory only.
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
process.umask(0o077);
const cwd=fileURLToPath(new URL('../../',import.meta.url));
const [where,extra]=process.argv.slice(2);
if (extra) throw Error('Usage: node companions/qa/run.mjs [new report directory]');
const working=fs.mkdtempSync(path.join(os.tmpdir(),'denia-qa-'));
try {
  const out=where?path.resolve(where):path.join(working,'report');
  fs.mkdirSync(out,{mode:0o700});
  const browsers=process.env.PLAYWRIGHT_BROWSERS_PATH ||
    path.join(process.env.XDG_CACHE_HOME||path.join(os.homedir(),'.cache'),'ms-playwright');
  for (const file of ['full-sdk','ui-check','social-check']) {
    const dir=path.join(working,file);
    fs.mkdirSync(dir,{mode:0o700});
    const result=spawnSync(process.execPath,['companions/qa/'+file+'.mjs'],{cwd,stdio:'inherit',timeout:180000,env:{
      PATH:process.env.PATH,HOME:dir,DENIA_QA_DIR:dir,DENIA_HOME:path.join(dir,'data'),
      DENIA_QA_REPORT:out,PLAYWRIGHT_BROWSERS_PATH:browsers,TZ:'UTC',TMPDIR:dir,
    }});
    if (result.error) throw result.error;
    if (result.status!==0) throw Error('QA_FAILED '+file);
  }
  const read=transport=>fs.readFileSync(path.join(out,'sdk-'+transport+'.json'),'utf8');
  if (read('http')!==read('stdio')) throw Error('CATALOGUES_DIFFER');
  console.log('PASS HTTP and STDIO return identical tool schemas');
} finally {
  fs.rmSync(working,{recursive:true,force:true,maxRetries:3});
}
