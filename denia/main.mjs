import fs from 'node:fs';
import {createInterface} from 'node:readline';
import {DATA_ROOT,dataPath} from './src/paths.mjs';
import {createDenia} from './src/core.mjs';
import {grants} from './src/plugin-policy.mjs';
import {lockHome} from './src/runtime/instance.mjs';
import {openEndpoints} from './src/channels/endpoints.mjs';

process.umask(0o077);
const lifetime=new AbortController();
function stop(){lifetime.abort(Error('DENIA_STOP'));}
process.on('SIGTERM',stop);
process.on('SIGINT',stop);

const workbench=process.argv.includes('--workbench');
let welcome;
async function main(previous) {
  const cycle=new AbortController();
  const signal=AbortSignal.any([lifetime.signal,cycle.signal]);
  let next;
  const file=dataPath('config.json');
  const offline=process.argv.includes('--offline'),serve=workbench || process.argv.includes('--serve');
  if (serve && offline) throw Error('INVALID_START_MODE');
  if (workbench&&!previous) {
    const {prepareWorkbench}=await import('./src/workbench.mjs');
    welcome=prepareWorkbench(file);
  }
  const config=previous?.config??(offline?{
    life:true,plugins:Object.fromEntries(Object.keys(grants)
      .filter(id=>fs.existsSync(new URL('./src/plugins/'+id+'/manifest.json',import.meta.url)))
      .map(id=>[id,{enabled:true}])),
  }:fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{});
  if (workbench && config.adminPort===undefined) throw Error('ADMIN_CONFIG');
  let channel,lines,api,core,closing;
  const send=async (key,text)=>{
    signal.throwIfAborted();
    if (config.onebot && channel) return channel.send(key,text);
    if (config.onebot || serve) throw Error('NO_DELIVERY_CHANNEL');
    process.stdout.write((process.stdin.isTTY?text:JSON.stringify({text}))+'\n');
  };
  const receive=(id,text,key,media,metadata)=>core.receive(text,id,key,media,metadata).catch(()=>{
    if (!signal.aborted) process.stderr.write('TURN_FAILED\n');
  });
  const sendMedia=config.onebot?.media?(key,item)=>channel.sendMedia(key,item):undefined;
  const close=()=>closing??=(async()=>{
    lines?.close();
    channel?.close();
    const results=await Promise.allSettled([api?.close(),core?.close()]);
    if (results.some(item=>item.status==='rejected')) throw Error('DENIA_STOP_FAILED');
  })();
  const abort=()=>{lines?.close();core?.close().catch(()=>{});};
  signal.addEventListener('abort',abort,{once:true});
  try {
    core=await createDenia(config,send,undefined,{sendMedia,channel:()=>channel,signal,newWorkspace:previous?.newWorkspace});
    signal.throwIfAborted();
    const service=serve&&config.adminMaintenance===true?{
      adminPort:previous?.adminPort,
      reopen:request=>{
        if (!api || signal.aborted) return;
        next={...request,adminPort:api.ports.admin};
        cycle.abort(Error('DENIA_RELOAD'));
      },
    }:undefined;
    api=await openEndpoints(core,config,service);
    signal.throwIfAborted();
    if (config.onebot || serve) {
      if (config.onebot) {
        const {superviseOneBot}=await import('./src/onebot.mjs');
        channel=await superviseOneBot(config.onebot,receive,()=>{
          if (!signal.aborted) {process.exitCode=1;stop();}
        },{signal});
      }
      signal.throwIfAborted();
      if (serve) {
        const endpoints={...core.host.listeners(),...api.ports};
        if (!channel && !Object.keys(endpoints).length) throw Error('SERVICE_LISTENER_REQUIRED');
        if (!previous) welcome?.(endpoints.admin);
        process.stderr.write('DENIA_ENDPOINTS '+JSON.stringify(endpoints)+'\n');
      }
      process.stderr.write('DENIA_READY\n');
      await new Promise(done=>signal.addEventListener('abort',done,{once:true}));
    } else {
      lines=createInterface({input:process.stdin,crlfDelay:Infinity});
      process.stderr.write('DENIA_READY\n');
      if (process.stdin.isTTY) process.stdout.write('Denia · /help 查看命令，/exit 退出\n');
      for await (const line of lines) {
        if (line==='/exit' || signal.aborted) break;
        await receive(undefined,line);
      }
    }
  } catch(error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener('abort',abort);
    await close();
  }
  return next;
}
try {
  const release=lockHome(DATA_ROOT);
  try {
    let next;
    do {next=await main(next);} while (next && !lifetime.signal.aborted);
  } finally {release();}
} catch(error) {
  const code=/^(?:(?:ONEBOT_|MODEL_|WORKBENCH_|DENIA_HOME_)[A-Z_0-9]+|DENIA_STOP_FAILED|SERVICE_LISTENER_REQUIRED|INVALID_START_MODE|(?:CONSOLE|ADMIN|TOOLS|APP)_CONFIG)$/.test(error.message)?error.message:'DENIA_START_FAILED';
  process.stderr.write(code+'\n');
  process.exitCode=1;
} finally {
  process.off('SIGTERM',stop);
  process.off('SIGINT',stop);
}
