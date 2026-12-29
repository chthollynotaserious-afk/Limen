// Parse ESM without evaluating untrusted module initializers. In addition to
// static imports, include literal import() and createRequire() dependencies.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {isBuiltin} from 'node:module';
import {fileURLToPath} from 'node:url';
import {inventory,root} from './plugins.mjs';

const kind=file=>file.match(/^src\/(?:plugins|addons)\/[^/]+/)?.[0];
const isolated=/^src\/(?:runtime|plugin-host)\/|^src\/(?:core|services|plugin-policy|console|onebot)\.mjs$/;
// Fixed installation paths and active service fallbacks undermine an
// otherwise clean import graph. The OAuth redirect is a browser callback,
// not an HTTP service called by Denia.
export function inheritedDependency(from,source) {
  let text=source;
  if (/\bDENIA_(?:STATE_DIR|SEALED_FILE|MEMORY_DB|VISION_USAGE_FILE|LOCAL_WORKER_URL)\b/.test(text))
    return 'INHERITED_PROFILE_OVERRIDE';
  if (/^src\/plugins\/gmail\/gmail-(oauth|service)\.mjs$/.test(from))
    text=text.replaceAll('http://127.0.0.1:45871/','<oauth-redirect>');
  if (/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}\b/i.test(text)) return 'FIXED_LOCAL_SERVICE';
  if (/\/(?:(?:srv|opt)\/[\w.-]+|home\/[\w.-]+\/[\w.-]+|__[\w-]+_cloud__)\b|(?<![\\\w])[A-Z]:[\\/][\w.-]+[\\/]/i.test(text)) return 'INHERITED_PATH';
  if (/\bsystemctl\b|(?:DENIA_)?DSH_(?:URL|PORT|TOKEN|HOME)\b|(?:env|config|cfg)\.dsh\b|\/api\/dsh\//i.test(text)) return 'LEGACY_SERVICE';
}
export function boundary(from,to) {
  const source=kind(from),target=kind(to);
  if (from.startsWith('../lifesim/')) {
    return to.startsWith('../lifesim/') ? undefined : 'LIFESIM_EXTERNAL_IMPORT';
  }
  if (['src/life.mjs','src/life-features.mjs','src/public-world.mjs','src/lifesim-fact-reader.mjs'].includes(from) &&
      to.startsWith('../lifesim/src/')) return;
  if (target && target!==source) return source?'CROSS_PLUGIN_IMPORT':'EAGER_PLUGIN_IMPORT';
  if (source && isolated.test(to)) return 'HOST_IMPLEMENTATION_IMPORT';
  if (to.startsWith('../') || to.startsWith('scripts/') || to.startsWith('tests/') ||
      /(^|\/)bridge(?:\/|\.(?:mjs|js)$)/i.test(to)) return 'LEGACY_OR_EXTERNAL_IMPORT';
  if (from.startsWith('src/plugin-host/') && !to.startsWith('src/plugin-host/') &&
      !to.startsWith('src/ports/')) return 'HOST_DOMAIN_IMPORT';
  if (/^src\/(?:core|runtime\/.*)\.mjs$/.test(from) && /^src\/(?:onebot|console|channels\/(?:endpoints|phone|admin|mcp|operations))\.mjs$/.test(to)) {
    return 'CONCRETE_TRANSPORT_IMPORT';
  }
}
export async function audit(base=root) {
  if (!vm.SourceTextModule) throw new Error('Use npm run check or node --experimental-vm-modules');
  const {entries,errors}=await inventory(base);
  const pkg=JSON.parse(fs.readFileSync(path.join(base,'package.json'),'utf8'));
  const files=['main.mjs','limen.mjs',...(fs.existsSync(path.join(base,'preview.mjs'))?['preview.mjs']:[]),...['src','../lifesim/src'].flatMap(dir=>fs.readdirSync(path.join(base,dir),{recursive:true})
    .map(name=>dir+'/'+name.split(path.sep).join('/')).filter(name=>/\.(js|mjs)$/.test(name)))].sort();
  for (const rel of ['src/io/speech-onnx.py',...entries.map(x=>'src/'+x.type+'/'+x.id+'/manifest.json')]) {
    const file=path.join(base,rel);
    if (!fs.existsSync(file)) continue;
    const failure=inheritedDependency(rel,fs.readFileSync(file,'utf8'));
    if (failure) errors.push(rel+' '+failure);
  }
  let edges=0;
  const external=new Set();
  for (const from of files) {
    const full=path.join(base,from);
    const source=fs.readFileSync(full,'utf8');
    const inherited=inheritedDependency(from,source);
    if (inherited) errors.push(from+' '+inherited);
    let module;
    try {module=new vm.SourceTextModule(source,{identifier:from});}
    catch (error) {errors.push(from+' SYNTAX '+error.message);continue;}
    const dependencies=new Set(module.dependencySpecifiers);
    for (const match of source.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*(?:,|\))/g)) {
      dependencies.add(match[1]);
    }
    for (const match of source.matchAll(/\blifeSimModuleUrl\(['"]([^'"]+)['"]\)/g)) {
      dependencies.add('../../lifesim/'+match[1]);
    }
    for (const specifier of dependencies) {
      if (isBuiltin(specifier)) continue;
      if (!specifier.startsWith('.')) {
        external.add(specifier);
        if (!Object.hasOwn(pkg.dependencies,specifier)) errors.push(from+' UNDECLARED '+specifier);
        continue;
      }
      edges++;
      const to=path.posix.normalize(path.posix.join(path.posix.dirname(from),specifier));
      const reason=boundary(from,to);
      if (reason) errors.push([from,reason,to].join(' '));
      else if (!fs.lstatSync(path.join(base,to),{throwIfNoEntry:false})?.isFile()) errors.push(from+' MISSING '+to);
    }
  }
  return {files:files.length,edges,plugins:entries.filter(e=>e.type==='plugins').length,
    addons:entries.filter(e=>e.type==='addons').length,dependencies:[...external].sort(),errors};
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const result=await audit();
  console.log(JSON.stringify(result,null,2));
  if (result.errors.length) process.exitCode=1;
}
