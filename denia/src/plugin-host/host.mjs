import { evaluateCapabilities } from './capabilities.mjs';
import { runIsolated } from './isolation.mjs';
import { discoverPlugins, validateManifest } from './loader.mjs';
import { inspectTopLevelConfig, resolvePluginRawConfig, validatePluginConfig } from './schema.mjs';
import { createScope } from './scope.mjs';
import { createRegistry } from './registry.mjs';
import { createDispatch } from './dispatch.mjs';

export async function createPluginHost({
  cfg={}, rawConfigFile, stateDir, pluginsDir, addonsDir, plugins=[], log=()=>{}, isBusy=()=>false,
  now=Date.now, fetchImpl=globalThis.fetch, materials={}, services={}, bindService,
  allowSensitiveCapabilities={}, allowServicePorts={}, timeouts={}, nextToken=Symbol('NEXT'),
}={}) {
  const records = new Map();
  const registry = createRegistry(records);
  const dispatch = createDispatch({registry,records,nextToken,log});
  const env = {registry,stateDir,log,isBusy,now,fetchImpl,materials,timeouts};
  const {discovered,loadErrors} = await discoverPlugins(pluginsDir,{log});

  // Add-ons are absent from the normal inventory until selected by config.
  if (addonsDir) {
    const extra=await discoverPlugins(addonsDir,{log,includeIds:new Set(Object.keys(cfg.plugins??{}))});
    loadErrors.push(...extra.loadErrors);
    discovered.push(...extra.discovered);
  }
  for (const def of [...discovered,...plugins]) {
    const manifest = def?.manifest;
    const id = manifest?.id;
    const {errors} = validateManifest(manifest);
    if (typeof def?.create !== 'function') errors.push('INVALID_FACTORY');
    if (records.has(id)) errors.push('DUPLICATE_ID');
    if (errors.length) {
      loadErrors.push({id:String(id ?? 'unknown'),reason:errors.join(', ')});
      continue;
    }
    records.set(id,{id,def,manifest,raw:resolvePluginRawConfig(cfg,manifest),
      state:'disabled',instance:null,scope:null,granted:new Set(),faults:0,reason:'enabled=false'});
  }
  inspectTopLevelConfig(rawConfigFile ?? {plugins:cfg.plugins ?? {}},{
    pluginManifests:[...records.values()].map(r=>r.manifest),log,
  });

  function invoke(rec,phase,fn,signal=rec.scope?.signal) {
    return runIsolated({pluginId:rec.id,phase,fn,signal,log,
      timeoutMs:rec.manifest.timeouts?.[phase] ?? timeouts[phase],
      onError:()=>rec.faults++});
  }
  function statusFor(id) {
    const rec = records.get(id);
    if (!rec) return null;
    return {id,version:rec.manifest.version,name:rec.manifest.name,state:rec.state,reason:rec.reason,
      capabilities:[...rec.granted],faults:rec.faults,timers:rec.scope?.timerCount() ?? 0};
  }
  function fail(rec,state,reason) {
    rec.state = state;
    rec.reason = reason;
    log(`[plugin:${rec.id}] ${reason}`);
    return {ok:false,error:reason};
  }

  async function release(rec,state) {
    const {scope,instance} = rec;
    if (!scope) return {ok:true};
    rec.state = 'stopping';
    scope.revoke();
    const stopped = typeof instance?.stop==='function'
      ? await invoke(rec,'stop',()=>instance.stop(),null) : {ok:true};
    const disposed = await invoke(rec,'stop',()=>scope.dispose(),null);
    rec.scope = rec.instance = null;
    rec.granted.clear();
    rec.reason = '';
    rec.state = state;
    if (!stopped.ok || !disposed.ok) return fail(rec,'error','STOP_FAILED');
    return {ok:true};
  }

  async function prepare(rec,raw) {
    const {manifest,id} = rec;
    let validated;
    try {raw=structuredClone(raw);} catch {return fail(rec,'rejected','INVALID_CONFIG');}
    try {
      validated = validatePluginConfig(id,manifest.configSchema,raw);
      for (const msg of validated.warnings) log(msg);
    } catch { return fail(rec,'rejected','INVALID_SCHEMA'); }
    if (!validated.ok) return fail(rec,'rejected','INVALID_CONFIG');
    if (!validated.config.enabled) {
      rec.state='disabled';
      rec.reason='enabled=false';
      return {ok:true};
    }
    const allowed = Array.isArray(allowSensitiveCapabilities) ? allowSensitiveCapabilities :
      Object.hasOwn(allowSensitiveCapabilities,id) ? allowSensitiveCapabilities[id] : [];
    const approved=Object.hasOwn(allowServicePorts,id) ? allowServicePorts[id] : [];
    if (bindService && (manifest.ports??[]).some(p=>!approved.includes(p))) {
      return fail(rec,'rejected','SERVICE_PORT_DENIED');
    }
    const check = evaluateCapabilities(manifest.capabilities,{allowSensitive:allowed});
    if (!check.ok) return fail(rec,'rejected','CAPABILITY_DENIED');
    rec.config = validated.config;
    rec.granted = check.granted;
    rec.state = 'creating';
    rec.reason = '';
    const scope = rec.scope = createScope(rec,env);
    const result = await invoke(rec,'create',async signal=>{
      const mod = rec.def.load ? await rec.def.load() : rec.def;
      signal.throwIfAborted();
      const ctx = await scope.buildContext();
      signal.throwIfAborted();
      if (Object.hasOwn(services,id)) ctx.service=services[id];
      else if (bindService) {
        ctx.service=await bindService({id,ctx,createService:mod.createService,signal});
      }
      signal.throwIfAborted();
      const instance = await mod.create(Object.freeze(ctx));
      if (signal.aborted) {
        await instance?.stop?.();
        return;
      }
      return instance;
    });
    if (!result.ok) {
      await release(rec,'error');
      return fail(rec,'error',result.timedOut?'CREATE_TIMEOUT':'CREATE_FAILED');
    }
    rec.instance = result.value ?? {};
    rec.raw=raw;
    rec.state = 'ready';
    return {ok:true};
  }

  async function activate(rec) {
    if (rec.state === 'active') return {ok:true};
    if (rec.state !== 'ready') return {ok:false,error:rec.reason || 'NOT_READY'};
    rec.state = 'starting';
    if (typeof rec.instance?.start === 'function') {
      const result = await invoke(rec,'start',()=>rec.instance.start());
      if (!result.ok) {
        await release(rec,'error');
        return fail(rec,'error',result.timedOut?'START_TIMEOUT':'START_FAILED');
      }
    }
    rec.state = 'active';
    rec.scope.activate();
    return {ok:true};
  }

  // Keep the existing two-step create/start API. Lifecycle mutations are
  // ordered, so concurrent reloads cannot install duplicate routes or timers.
  for (const rec of records.values()) await prepare(rec,rec.raw);
  let tail = Promise.resolve(), closing=false, stopTask;
  function serialize(fn) {
    if (closing) return Promise.reject(new Error('HOST_CLOSED'));
    const work = tail.then(fn);
    tail = work.catch(()=>{});
    return work;
  }
  function start() {
    return serialize(async()=>{
      const result = Object.create(null);
      for (const rec of records.values()) if (rec.state==='ready') result[rec.id]=await activate(rec);
      return result;
    });
  }
  function change(id,action,settings) {
    return serialize(async()=>{
      const rec = records.get(id);
      if (!rec) throw new Error('UNKNOWN_PLUGIN');
      if (action==='enable' && rec.state==='active') return {ok:true};
      if (action==='enable' && rec.state==='ready' && settings===undefined) return activate(rec);
      if (rec.state==='active' && typeof rec.instance?.canDisable==='function') {
        const check=await invoke(rec,'canDisable',()=>rec.instance.canDisable());
        if (!check.ok || check.value!==true) return {ok:false,error:'PLUGIN_BUSY'};
      }
      if (action==='disable') {
        const result=await release(rec,'disabled');
        if (result.ok) {rec.state='disabled';rec.reason='disabled';}
        return result;
      }
      if (action==='restart' && rec.state!=='active') throw new Error('PLUGIN_NOT_ACTIVE');
      if (settings!==undefined && (!settings || typeof settings!=='object' || Array.isArray(settings))) {
        return {ok:false,error:'INVALID_CONFIG'};
      }
      const previous=rec.raw;
      const raw = {...previous,...settings,enabled:true};
      // A bad replacement should not tear down a working instance.
      if (!validatePluginConfig(id,rec.manifest.configSchema,raw).ok) return {ok:false,error:'INVALID_CONFIG'};
      const stopped=await release(rec,'disabled');
      if (!stopped.ok) return stopped;
      async function boot(settings) {
        const result=await prepare(rec,settings);
        return result.ok ? activate(rec) : result;
      }
      const started=await boot(raw);
      if (started.ok) return started;
      rec.raw=previous;
      if (action!=='restart' || settings===undefined || closing) return started;
      // Only a settings replacement receives one recovery attempt. Both
      // generations revoke registrations and effects before the next starts.
      const recovery=await boot(previous);
      return {...started,recovered:recovery.ok};
    });
  }
  function stop() {
    if (!stopTask) {
      closing=true;
      stopTask=tail.then(async()=>{
        const result=Object.create(null);
        for (const rec of [...records.values()].reverse()) {
          if (rec.scope) result[rec.id]=await release(rec,'stopped');
        }
        return result;
      });
    }
    return stopTask;
  }
  async function tick(id='') {
    const results=Object.create(null);
    for (const rec of records.values()) {
      if ((id && rec.id!==id) || rec.state!=='active' || typeof rec.instance?.tick!=='function') continue;
      const res=await invoke(rec,'tick',()=>rec.instance.tick());
      results[rec.id]=res.ok ? res.value : {outcome:'error',timedOut:res.timedOut};
    }
    return id ? results[id] ?? {outcome:'idle'} : results;
  }
  function status() {
    const plugins=[...records.keys()].map(statusFor);
    return {plugins,activeCount:plugins.filter(p=>p.state==='active').length,
      routeCount:dispatch.listRoutes().length,loadErrors:structuredClone(loadErrors)};
  }
  return Object.freeze({
    start,stop,status,tick,...dispatch,getPluginStatus:statusFor,
    getPluginInstance(id) {
      const rec=records.get(id);
      return rec && ['active','ready'].includes(rec.state) ? rec.instance : null;
    },
    enable:(id,settings)=>change(id,'enable',settings),
    disable:id=>change(id,'disable'),
    restart:(id,settings)=>change(id,'restart',settings),
  });
}
