// Run the packaged suite in a clean profile without inherited account keys,
// production paths or proxy settings. Explicit filenames work on cmd.exe too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const targets=fs.readdirSync(path.join(root,'tests')).filter(f=>f.endsWith('.test.mjs') &&
  (!process.argv.includes('--life') || /^(?:life-facts|life-recall|world|public-world)\./.test(f)))
  .sort().map(f=>path.join('tests',f));
if (!targets.length) throw Error('NO_TEST_FILES');
const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-tests-'));
try {
  const runtime={};
  for (const k of ['PATH','SystemRoot','ComSpec','PATHEXT','WINDIR']) if (process.env[k]) runtime[k]=process.env[k];
  const child=spawnSync(process.execPath,['--test','--test-concurrency=1',...targets],{
    cwd:root,stdio:'inherit',env:{...runtime,TZ:'UTC',HOME:home,USERPROFILE:home,
      DENIA_HOME:path.join(home,'data'),TMPDIR:home,TEMP:home,TMP:home},
  });
  if (child.error) throw child.error;
  process.exitCode=child.status??1;
} finally {
  fs.rmSync(home,{recursive:true,force:true,maxRetries:3});
}
