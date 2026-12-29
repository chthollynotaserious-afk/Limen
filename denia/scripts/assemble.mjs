// Build a runtime from a clean source distribution. No account data,
// node_modules, Git metadata, tests, or unselected plugin code is copied.
import fs from 'node:fs';
import path from 'node:path';
import {inventory,root} from './plugins.mjs';
import {audit} from './check-boundaries.mjs';

const [output,...ids]=process.argv.slice(2);
if (!output) throw Error('Usage: npm run assemble -- <new-directory> [plugin-id ...]');
const {entries,errors}=await inventory();
if (errors.length) throw Error('INSTALLATION_INVALID '+errors.join(', '));
const selected=new Set(ids);
if (selected.size!==ids.length || ids.some(id=>!entries.some(e=>e.id===id))) {
  throw Error('DUPLICATE_OR_UNKNOWN_PLUGIN');
}
const source=path.resolve(root,'..');
const target=path.resolve(output);
const parent=fs.realpathSync(path.dirname(target));
const actual=path.join(parent,path.basename(target));
for (const protectedDir of [path.join(root,'src'),path.join(source,'lifesim')]) {
  const rel=path.relative(fs.realpathSync(protectedDir),actual);
  if (!rel || (!rel.startsWith('..'+path.sep) && rel!=='..' && !path.isAbsolute(rel))) {
    throw Error('DESTINATION_INSIDE_SOURCE');
  }
}
const files=[];
function include(rel) {
  const file=path.join(source,rel);
  const stat=fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink!==1) throw Error('INVALID_SOURCE_FILE '+rel);
  files.push([file,rel]);
}
function sources(rel) {
  const dir=path.join(source,rel);
  if (!fs.lstatSync(dir).isDirectory()) throw Error('INVALID_SOURCE_DIRECTORY');
  for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    if (entry.name.startsWith('.') || entry.name==='node_modules') continue;
    if (['denia/src/plugins','denia/src/addons'].includes(rel) && !selected.has(entry.name)) continue;
    const item=rel+'/'+entry.name;
    if (entry.isSymbolicLink()) throw Error('SOURCE_LINK '+item);
    if (entry.isDirectory()) sources(item);
    else if (/\.(mjs|js)$/.test(entry.name) || entry.name==='manifest.json' ||
        ['denia/src/io/speech-onnx.py','denia/src/ui/index.html','denia/src/ui/style.css'].includes(item)) include(item);
  }
}
for (const rel of ['denia/src','lifesim/src','denia/examples/ping']) sources(rel);
for (const file of ['main.mjs','limen.mjs','package-lock.json','LICENSE','docs/PLUGINS.md','docs/CHANNELS.md',
  'scripts/plugins.mjs','scripts/check-boundaries.mjs','scripts/smoke.mjs']) include('denia/'+file);
include('denia/docs/RUNTIME.md');
include('denia/THIRD_PARTY.md');
include('denia/RULES.md');
include('lifesim/LICENSE');
include('denia/scripts/migration.mjs');
include('denia/scripts/check-config.mjs');
include('denia/docs/MIGRATION.md');
// Helper scripts are shipped in the same overlay as their optional module.
// No unconditional imports of a missing module in a minimal installation.
if (selected.has('voice')) include('denia/scripts/stage-voice.mjs');
if (selected.has('selfie')) {
  include('denia/scripts/run-visual-worker.mjs');
  include('denia/scripts/visual-worker.mjs');
}

for (const file of ['home.fixture','quota','shop.catalogue','world.fixture','wardrobe']) include('lifesim/config/'+file+'.json');

// mkdir without recursive mode refuses every existing destination.
fs.mkdirSync(target,{mode:0o700});
try {
  for (const [file,rel] of files) {
    const dest=path.join(target,rel);
    fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700});
    fs.copyFileSync(file,dest,fs.constants.COPYFILE_EXCL);
  }
  const guide=fs.readFileSync(path.join(target,'denia/docs/RUNTIME.md'),'utf8');
  fs.writeFileSync(path.join(target,'denia/README.md'),guide.replaceAll('](PLUGINS.md)','](docs/PLUGINS.md)')
    .replaceAll('](CHANNELS.md)','](docs/CHANNELS.md)').replaceAll('](../LICENSE)','](LICENSE)').replaceAll('](MIGRATION.md)','](docs/MIGRATION.md)'),{flag:'wx',mode:0o600});
  for (const dir of ['denia','lifesim']) {
    const rel=dir+'/package.json';
    const pkg=JSON.parse(fs.readFileSync(path.join(source,rel),'utf8'));
    if (dir==='denia') {
      const {start,limen,offline,serve,workbench,mcp,plugins,config,check,smoke}=pkg.scripts;
      pkg.scripts={start,limen,offline,serve,workbench,mcp,plugins,config,check,smoke,verify:'npm run check && npm run smoke'};
    } else delete pkg.scripts;
    fs.writeFileSync(path.join(target,rel),JSON.stringify(pkg,null,2)+'\n',{flag:'wx',mode:0o600});
  }
  const result=await audit(path.join(target,'denia'));
  if (result.errors.length || result.plugins+result.addons!==selected.size) {
    throw Error('INVALID_ASSEMBLY '+result.errors.join(', '));
  }
  console.log(JSON.stringify({ok:true,modules:ids,...result}));
} catch(error) {
  fs.rmSync(target,{recursive:true,force:true,maxRetries:3});
  throw error;
}
