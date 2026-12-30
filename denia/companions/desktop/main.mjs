import fs from 'node:fs';
import path from 'node:path';
import {serve} from './service.mjs';

process.umask(0o077);
try {
  const home=process.env.DENIA_DESKTOP_HOME;
  if (!home||!path.isAbsolute(home)) throw Error('DESKTOP_HOME');
  const file=path.join(home,'config.json');
  const options=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
  if (!options||Object.keys(options).some(k=>!['port','headless','pages','windows','allowLocalPower'].includes(k))) throw Error('DESKTOP_CONFIG');
  const app=await serve({...options,home,token:process.env.DENIA_SERVICE_DESKTOP});
  const stop=()=>app.close().catch(()=>{process.exitCode=1;});
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
  console.info('DENIA_DESKTOP_READY http://127.0.0.1:'+app.port+'/action');
} catch {
  console.error('DESKTOP_INIT_FAILED');
  process.exitCode=1;
}
