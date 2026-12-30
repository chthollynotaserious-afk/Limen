// Dry check. Never import a plugin entry, initialize the user's data store,
// load credentials, probe a network service or spawn an executable.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {root,inventory} from './plugins.mjs';
import {validatePluginConfig,inspectTopLevelConfig} from '../src/plugin-host/schema.mjs';
import {identityFor} from '../src/channels/identity.mjs';
import {createQQPolicy} from '../src/channels/qq-events.mjs';
import {mediaPolicy} from '../src/channels/media.mjs';
import {validateToolSettings} from '../src/channels/tools/index.mjs';
import {modelRouter} from '../src/runtime/inference.mjs';
import {loopback,localModel} from '../src/model.mjs';

const plain=x=>x && typeof x==='object'&&!Array.isArray(x);
const flags=['adminSettings','adminAccess','adminMaintenance','background','pluginCommands','pluginControl',
  'life','evolution','continuity','publicOutdoors'];
const modelSpec=({tokenEnv,...spec})=>{
  if (tokenEnv!==undefined&&!/^DENIA_SERVICE_[A-Z0-9_]{1,64}$/.test(tokenEnv)) throw Error();
  return spec;
};
export async function inspect(config) {
  if (!plain(config)) throw Error('CONFIG_OBJECT');
  const {entries,errors:installation}=await inventory();
  const errors=[],warnings=[],requiredTokens=[],enabled=[];
  const issue=(kind,name)=>errors.push({kind,...(name?{name}:{})});
  function attempt(kind,check) {
    try {check();} catch {issue(kind);}
  }
  if (installation.length) issue('INVALID_INSTALLATION');
  const top=inspectTopLevelConfig(config,{pluginManifests:entries});
  if (top.unknownTopLevelKeys.length) issue('UNKNOWN_TOP_LEVEL_KEY');
  if (config.plugins!==undefined&&!plain(config.plugins)) issue('INVALID_PLUGINS');
  for (const name of flags) if (config[name]!==undefined&&typeof config[name]!=='boolean') issue('INVALID_FLAG',name);
  if (!['strict','isolate',undefined].includes(config.pluginFailure)) issue('INVALID_PLUGIN_POLICY');
  if (config.adminPlugins!==undefined && (!Array.isArray(config.adminPlugins) ||
      config.adminPlugins.some(id=>!Object.hasOwn(config.plugins??{},id)))) issue('INVALID_ADMIN_PLUGINS');
  for (const [id,value] of Object.entries(config.plugins??{})) {
    const entry=entries.find(e=>e.id===id);
    if (!entry) {issue('MISSING_MODULE',/^[a-z0-9-]{1,48}$/.test(id)?id:undefined);continue;}
    if (!plain(value)) {issue('INVALID_MODULE',id);continue;}
    if (value.enabled!==true && value.enabled!==undefined && value.enabled!==false) issue('INVALID_FLAG',id);
    if (value.enabled!==true) continue;
    enabled.push(id);
    const manifest=JSON.parse(fs.readFileSync(path.join(root,'src',entry.type,id,'manifest.json'),'utf8'));
    const status=validatePluginConfig(id,manifest.configSchema,value);
    if (!status.ok) issue('INVALID_MODULE_SETTINGS',id);
    if (status.warnings.length) warnings.push({kind:'MODULE_WARNINGS',name:id,count:status.warnings.length});
  }
  const selected=id=>enabled.includes(id)?config.plugins[id]:{};
  const ports=new Set();
  for (const [name,port] of Object.entries({
    ADMIN:config.adminPort,APP:config.appPort,CONSOLE:config.consolePort,TOOLS:config.toolsPort,
    CALL:selected('voice').callPort,WAKE:selected('wake-call').wakePort,VISUAL:selected('selfie').generation?.workerPort,
  })) {
    if (port===undefined) continue;
    if (!Number.isInteger(port)||port<0||port>65535) issue('INVALID_PORT',name);
    else if (port!==0 && ports.has(port)) issue('PORT_CONFLICT',name);
    else ports.add(port);
    requiredTokens.push('DENIA_'+name+'_TOKEN');
  }
  attempt('INVALID_IDENTITY',()=>identityFor(config));
  if (config.onebot) {
    requiredTokens.push('DENIA_ONEBOT_TOKEN');
    attempt('INVALID_CHANNEL',()=>{
      loopback(config.onebot.endpoint,'ws:');
      createQQPolicy(config.onebot);
      mediaPolicy(config.onebot.media);
    });
  }
  if (config.continuity&&(!config.onebot&&!config.ownerBinding||config.persona||config.background&&!config.evolution))
    issue('PROFILE_CONFIG_MISMATCH');
  if (config.routines && (!config.evolution||!plain(config.routines))) issue('ROUTINES_REQUIRE_EVOLUTION');
  if ((config.routines?.diary||config.routines?.dream)&&!enabled.includes('diary-dream')) issue('DIARY_MODULE_REQUIRED');
  if (config.tools!==undefined) attempt('INVALID_TOOL_SETTINGS',()=>validateToolSettings(config.tools));
  if (config.model && (config.managedModel||config.routing)) issue('AMBIGUOUS_MODEL');
  if (config.model) attempt('INVALID_MODEL',()=>localModel(modelSpec(config.model)));
  if (config.shadowModel) attempt('INVALID_SHADOW',()=>localModel(modelSpec(config.shadowModel)));
  const managed=config.managedModel;
  if (managed && (!plain(managed)||!path.isAbsolute(String(managed.executable))||
      !/^[\w.-]+\.gguf$/i.test(managed.modelFile)||![undefined,'classic','modern','basic'].includes(managed.compatibility)))
    issue('INVALID_MANAGED_MODEL');
  if (config.routing) attempt('INVALID_ROUTING',()=>{
    modelRouter({...config.routing,providers:config.routing.providers.map(modelSpec)},null,{managed});
  });
  if (selected('local-work').useRouter && !(config.model||managed||config.routing)) issue('ROUTER_REQUIRED','local-work');
  if (['diary','dream','social'].some(k=>config.routines?.[k]===true) && !config.model && !managed && !config.routing)
    issue('ROUTINE_MODEL_REQUIRED');
  if (selected('selfie').localWorkerEndpoint!==undefined)
    attempt('INVALID_LOCAL_WORKER',()=>loopback(selected('selfie').localWorkerEndpoint,'http:'));
  if (config.routines?.shadow && !config.shadowModel&&!config.routing?.routes?.shadow) issue('SHADOW_MODEL_REQUIRED');
  if (enabled.includes('world') && (!config.evolution||config.life===false)) issue('EVOLUTION_REQUIRED','world');
  if (config.adminMaintenance && config.adminPort===undefined) warnings.push({kind:'ADMIN_DISABLED'});
  return {ok:!errors.length,enabled,requiredTokens,warnings,errors};
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  try {
    const [input,extra]=process.argv.slice(2);
    if (!input || extra) throw Error();
    const file=path.resolve(input),stat=fs.lstatSync(file);
    if (!stat.isFile()||stat.size>1048576) throw Error();
    const report=await inspect(JSON.parse(fs.readFileSync(file,'utf8')));
    console.log(JSON.stringify(report,null,2));
    if (!report.ok) process.exitCode=1;
  } catch {
    console.error('无法检查配置。请指定一个有效的 JSON 文件，例如 node scripts/check-config.mjs examples/standalone.json');
    process.exitCode=2;
  }
}
