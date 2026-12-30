// Validate the actually installed set in a fresh, non-networked process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {inventory,root} from './plugins.mjs';
import {grants} from '../src/plugin-policy.mjs';

const {entries,errors}=await inventory();
if (errors.length) throw Error('INSTALLATION_INVALID '+errors.join(', '));
const expected=entries.filter(e=>e.type==='plugins' && Object.hasOwn(grants,e.id)).map(e=>e.id).sort();
const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-smoke-'));
try {
  const deny=path.join(home,'deny.mjs');
  fs.writeFileSync(deny,`
    import net from 'node:net';
    import child from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    function reject(){process.exit(85);}
    net.Socket.prototype.connect=net.Server.prototype.listen=globalThis.fetch=reject;
    for(const name of ['spawn','exec','fork','execFile','spawnSync','execSync','execFileSync'])child[name]=reject;
    syncBuiltinESMExports();
  `);
  const env={HOME:home,USERPROFILE:home,TMPDIR:home,TEMP:home,TMP:home,TZ:'UTC'};
  for (const k of ['PATH','SystemRoot','WINDIR']) if (process.env[k]) env[k]=process.env[k];
  const run=spawnSync(process.execPath,['--import',pathToFileURL(deny).href,'main.mjs','--offline'],{
    cwd:root,encoding:'utf8',timeout:20000,env,
    input:'/status\n/life\n/remember smoke-10\n/memory\n/forget\n/memory\n/exit\n',
  });
  if (run.error || run.status!==0 || /TURN_FAILED/.test(run.stderr)) {
    throw Error('SMOKE_FAILED '+(run.error?.code??run.status)+' '+run.stderr.trim());
  }
  const rows=run.stdout.trim().split('\n').map(line=>JSON.parse(line).text);
  const state=JSON.parse(rows[0]),life=JSON.parse(rows[1]);
  const active=state.plugins.filter(p=>p.state==='active').map(p=>p.id).sort();
  if (state.loadErrors.length || state.plugins.some(p=>p.faults || p.timers) ||
      active.join(',')!==expected.join(',') || rows.length!==6 || life.enabled===false ||
      rows[3]!=='smoke-10' || rows[5]!=='暂无记录。') throw Error('SMOKE_MISMATCH');
  console.log(JSON.stringify({ok:true,active,routes:state.routeCount,life:true,memory:true}));
} finally {
  fs.rmSync(home,{recursive:true,force:true,maxRetries:3});
}
