import {createInterface} from 'node:readline';
import {DATA_ROOT,dataPath} from './paths.mjs';
import {createDenia} from './core.mjs';
import {lockHome} from './runtime/instance.mjs';
import {openEndpoints} from './channels/endpoints.mjs';

// Transport, locking and shutdown are shared. Each entry point selects its
// startup policy and builds its configuration under the workspace lock.
export async function launch({product,workbench,serve,prepare}) {
  const codePrefix=product.toUpperCase();
  process.umask(0o077);
  const lifetime=new AbortController();
  function stop(){lifetime.abort(Error('DENIA_STOP'));}
  process.on('SIGTERM',stop);
  process.on('SIGINT',stop);

  async function main(previous) {
    const cycle=new AbortController();
    const signal=AbortSignal.any([lifetime.signal,cycle.signal]);
    let next;
    const file=dataPath('config.json');
    const {config,welcome,identity,isolatedRole}=previous??await prepare(file);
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
      core=await createDenia(config,send,undefined,{identity,isolatedRole,sendMedia,
        channel:()=>channel,signal,newWorkspace:previous?.newWorkspace});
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
          const {superviseOneBot}=await import('./onebot.mjs');
          channel=await superviseOneBot(config.onebot,receive,()=>{
            if (!signal.aborted) {process.exitCode=1;stop();}
          },{signal});
        }
        signal.throwIfAborted();
        if (serve) {
          const endpoints={...core.host.listeners(),...api.ports};
          if (!channel && !Object.keys(endpoints).length) throw Error('SERVICE_LISTENER_REQUIRED');
          welcome?.(endpoints.admin);
          process.stderr.write(codePrefix+'_ENDPOINTS '+JSON.stringify(endpoints)+'\n');
        }
        process.stderr.write(codePrefix+'_READY\n');
        await new Promise(done=>signal.addEventListener('abort',done,{once:true}));
      } else {
        lines=createInterface({input:process.stdin,crlfDelay:Infinity});
        process.stderr.write(codePrefix+'_READY\n');
        if (process.stdin.isTTY) {
          process.stdout.write(product+' · /help 查看命令，/exit 退出\n');
          if (isolatedRole) process.stdout.write('当前角色 '+isolatedRole+' · /role save '+isolatedRole+' <角色说明>\n');
        }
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
    const code=product==='Limen' && error.message==='OWNER_BINDING_MISMATCH'?'LIMEN_PROFILE_MISMATCH':
      /^(?:(?:ONEBOT_|MODEL_|WORKBENCH_|DENIA_HOME_|LIMEN_)[A-Z_0-9]+|DENIA_STOP_FAILED|SERVICE_LISTENER_REQUIRED|INVALID_START_MODE|(?:CONSOLE|ADMIN|TOOLS|APP)_CONFIG)$/.test(error.message)?error.message:codePrefix+'_START_FAILED';
    process.stderr.write((product==='Limen'?code.replace(/^DENIA_/,'LIMEN_'):code)+'\n');
    process.exitCode=1;
  } finally {
    process.off('SIGTERM',stop);
    process.off('SIGINT',stop);
  }
}
