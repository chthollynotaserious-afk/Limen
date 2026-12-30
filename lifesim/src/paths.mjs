import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';

// Resolve packaged defaults relative to this module and private state relative
// to the selected profile. LifeSim remains independently importable.
const config=fileURLToPath(new URL('../config/',import.meta.url));
const home=process.argv.includes('--offline')?path.join(os.homedir(),'.denia-sandbox'):
  process.argv.includes('--workbench')?path.resolve(process.env.DENIA_WORKBENCH_HOME||path.join(os.homedir(),'.denia-workbench')):
  path.resolve(process.env.DENIA_HOME||path.join(os.homedir(),'.denia-standalone'));
export const lifeAsset=name=>path.join(config,name);
export const lifeData=name=>path.join(home,name);
