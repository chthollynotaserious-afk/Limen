import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {parseArgs} from 'node:util';
import {loopback} from './model.mjs';
import {DATA_ROOT} from './paths.mjs';

function initialProfile() {
  // Safe interactive defaults. Restrict the profile to the installed subset,
  // never enable a newly discovered plugin based solely on its presence.
  const plugins={};
  const local={
    voice:{},'diary-dream':{manual:true},'local-work':{},nlr:{},
    personality:{style:true},tasks:{},'memory-book':{},perception:{},stickers:{},
    desktop:{features:['read','write','word']},workspace:{create:true,capture:true,revisions:true},
    world:{allowChanges:true,factMemory:'live'},affect:{reports:true},purpose:{},
  };
  for (const [id,settings] of Object.entries(local)) {
    if (['plugins','addons'].some(group=>fs.existsSync(new URL('./'+group+'/'+id+'/manifest.json',import.meta.url))))
      plugins[id]={enabled:true,...settings};
  }
  return {adminPort:0,adminSettings:true,adminMaintenance:true,adminPlugins:Object.keys(plugins),life:true,evolution:true,
    background:false,pluginCommands:true,pluginControl:true,plugins};
}

export function prepareWorkbench(file) {
  let args;
  try {
    ({values:args}=parseArgs({options:{workbench:{type:'boolean'},endpoint:{type:'string'},name:{type:'string'},
      server:{type:'string'},gguf:{type:'string'},compatibility:{type:'string'}}}));
  } catch {throw Error('WORKBENCH_ARGUMENTS');}
  const exists=fs.existsSync(file);
  if (exists&&Object.keys(args).length>1) throw Error('WORKBENCH_ALREADY_CONFIGURED');
  const welcome=workbenchWelcome(file,'Denia');
  if (!exists) {
    const config=initialProfile();
    localModelSettings(config,args);
    if ((config.managedModel||config.model) && config.plugins['local-work']) config.plugins['local-work'].useRouter=true;
    fs.writeFileSync(file,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600,flush:true});
  }
  return welcome;
}

// Both products use the same explicit loopback and managed-model checks.
export function localModelSettings(config,args) {
  if (args.endpoint!==undefined||args.name!==undefined) {
    if (!args.name?.trim()||args.name.length>128||/[\x00-\x1f]/.test(args.name)||
        ['server','gguf','compatibility'].some(key=>Object.hasOwn(args,key))) throw Error('WORKBENCH_ARGUMENTS');
    let endpoint;
    try {endpoint=loopback(args.endpoint,'http:');} catch {throw Error('WORKBENCH_ENDPOINT');}
    config.model={name:args.name,endpoint,timeoutMs:180000};
  } else if (args.server!==undefined||args.gguf!==undefined||args.compatibility!==undefined) {
    if (process.platform==='win32') throw Error('MODEL_UNIX_SOCKET_REQUIRED');
    if (!args.server||!path.isAbsolute(args.server)||!args.gguf||!/^[\w.-]+\.gguf$/i.test(args.gguf)||
        !['basic','classic','modern',undefined].includes(args.compatibility)||
        !fs.lstatSync(path.join(DATA_ROOT,'models',args.gguf),{throwIfNoEntry:false})?.isFile() ||
        !fs.lstatSync(args.server,{throwIfNoEntry:false})?.isFile()) throw Error('WORKBENCH_MODEL');
    try {
      fs.accessSync(args.server,fs.constants.X_OK);
      if (fs.realpathSync(args.server)!==args.server || fs.realpathSync(path.join(DATA_ROOT,'models',args.gguf))!==
          path.join(DATA_ROOT,'models',args.gguf)) throw Error('MODEL_RUNTIME_FILE');
    } catch {throw Error('WORKBENCH_MODEL');}
    config.managedModel={executable:args.server,modelFile:args.gguf,compatibility:args.compatibility??'modern',
      context:4096,maxTokens:384,timeoutMs:280000};
  }
}

export function workbenchWelcome(file,product) {
  const output=process.stderr;
  if (!process.env.DENIA_ADMIN_TOKEN&&!output.isTTY) throw Error('WORKBENCH_TOKEN_REQUIRED');
  const generated=!process.env.DENIA_ADMIN_TOKEN;
  if (generated) process.env.DENIA_ADMIN_TOKEN=randomBytes(32).toString('base64url');
  return port=>{
    if (!output.isTTY || !port) return;
    output.write('\n'+product+' · http://127.0.0.1:'+port+'/\n');
    if (generated) output.write('本次管理令牌  '+process.env.DENIA_ADMIN_TOKEN+'\n');
    output.write('本机配置  '+file+'\n按 Ctrl+C 退出。\n\n');
  };
}
