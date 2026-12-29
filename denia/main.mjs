import fs from 'node:fs';
import {launch} from './src/launch.mjs';
import {grants} from './src/plugin-policy.mjs';

const workbench=process.argv.includes('--workbench');
const offline=process.argv.includes('--offline');
const serve=workbench || process.argv.includes('--serve');

await launch({product:'Denia',workbench,serve,async prepare(file) {
  if (serve && offline) throw Error('INVALID_START_MODE');
  let welcome;
  if (workbench) {
    const {prepareWorkbench}=await import('./src/workbench.mjs');
    welcome=prepareWorkbench(file);
  }
  const config=offline?{
    life:true,plugins:Object.fromEntries(Object.keys(grants)
      .filter(id=>fs.existsSync(new URL('./src/plugins/'+id+'/manifest.json',import.meta.url)))
      .map(id=>[id,{enabled:true}])),
  }:fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
  return {config,welcome};
}});
