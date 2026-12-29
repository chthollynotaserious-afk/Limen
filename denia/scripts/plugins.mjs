// Static inventory. Do not import any entry point, even when inspecting
// a broken installation. Listing works without an account or model.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {discoverPlugins} from '../src/plugin-host/loader.mjs';
import {evaluateCapabilities} from '../src/plugin-host/capabilities.mjs';
import {validatePluginConfig} from '../src/plugin-host/schema.mjs';
import {grants,addonGrants,sensitive} from '../src/plugin-policy.mjs';

export const root=fileURLToPath(new URL('../',import.meta.url));
export async function inventory(base=root) {
  const entries=[],errors=[],ids=new Set();
  for (const type of ['plugins','addons']) {
    const dir=path.join(base,'src',type);
    const {discovered,loadErrors}=await discoverPlugins(dir);
    for (const {id,reason} of loadErrors) errors.push(type+'/'+id+' '+reason);
    for (const {manifest,dir:folder} of discovered) {
      const {id,version,ports=[],capabilities}=manifest;
      if (ids.has(id)) errors.push(id+' DUPLICATE_ID');
      ids.add(id);
      if (!fs.lstatSync(path.join(folder,'index.mjs'),{throwIfNoEntry:false})?.isFile()) {
        errors.push(id+' INVALID_ENTRY');
      }
      const allowed=Object.hasOwn(grants,id)?grants[id]:Object.hasOwn(addonGrants,id)?addonGrants[id]:[];
      if (ports.some(port=>!allowed.includes(port))) errors.push(id+' SERVICE_PORT_DENIED');
      if (!evaluateCapabilities(capabilities,{allowSensitive:sensitive[id]}).ok) errors.push(id+' CAPABILITY_DENIED');
      if (manifest.stateSubdir && manifest.stateSubdir!==id) errors.push(id+' INVALID_NAMESPACE');
      if (type==='plugins' && Object.hasOwn(grants,id) &&
          !validatePluginConfig(id,manifest.configSchema,{enabled:true}).ok) errors.push(id+' INVALID_DEFAULTS');
      entries.push({type,id,version,ports,capabilities});
    }
  }
  return {entries,errors};
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const result=await inventory();
  if (process.argv.includes('--json')) console.log(JSON.stringify(result,null,2));
  else {
    for (const item of result.entries) console.log([item.type,item.id,item.version,item.ports.join(',')||'-'].join('\t'));
    for (const error of result.errors) console.error(error);
  }
  if (result.errors.length) process.exitCode=1;
}
