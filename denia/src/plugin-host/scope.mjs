import { createLocalInferencePort, createOwnStatePort } from './capabilities.mjs';
import { runIsolated, currentSignal } from './isolation.mjs';

// One scope per activation, including failed starts. Never reuse it on restart.
export function createScope(rec, {stateDir, now, log, isBusy, timeouts, materials, fetchImpl, registry}) {
  const {id:pluginId,manifest,config,granted} = rec;
  const controller = new AbortController();
  const {signal} = controller;
  const timers = new Set();
  const cleanups = [];
  const staged=new Set();
  function onDispose(fn) {
    currentSignal(signal).throwIfAborted();
    if (typeof fn !== 'function') throw new Error('INVALID_DISPOSER');
    cleanups.push(fn);
  }
  function schedule(fn,ms,repeat) {
    currentSignal(signal).throwIfAborted();
    if (typeof fn !== 'function' || !Number.isInteger(ms) || ms < 0 || ms > 2147483647) {
      throw new Error('INVALID_PLUGIN_TIMER');
    }
    let handle, busy = false;
    const cancel = () => { clearTimeout(handle); staged.delete(arm); timers.delete(cancel); };
    const run = async () => {
      if (!repeat) cancel();
      if (busy || signal.aborted || rec.state !== 'active') return;
      busy = true;
      try {
        await runIsolated({pluginId,phase:'tick',fn,signal,log,
          timeoutMs:manifest.timeouts?.tick ?? timeouts.tick,onError:()=>rec.faults++});
      } finally { busy = false; }
    };
    const arm=()=>{
      handle = repeat ? setInterval(run,ms) : setTimeout(run,ms);
      handle.unref();
    };
    timers.add(cancel);
    if (rec.state==='active') arm();
    else staged.add(arm);
    return cancel;
  }
  async function buildContext() {
    const ctx = {
      pluginId, signal, onDispose, now, currentSignal:()=>currentSignal(signal),
      manifest:Object.freeze({...manifest,ports:Object.freeze([...(manifest.ports??[])]),capabilities:Object.freeze([...manifest.capabilities])}),
      config:Object.freeze(structuredClone(config)),capabilities:new Set(granted),
      log:(...args)=>log(`[plugin:${pluginId}]`,...args),
      isBusy:()=>{try{return !!isBusy();}catch{return true;}},
      setTimeout:(fn,ms)=>schedule(fn,ms,false),
      setInterval:(fn,ms)=>schedule(fn,ms,true),
    };
    if (granted.has('state:own')) {
      const port = createOwnStatePort({stateDir,pluginId,stateSubdir:manifest.stateSubdir,stopFileName:manifest.stopFileName});
      ctx.state = Object.freeze(Object.fromEntries(Object.entries(port).map(([k,v])=>
        [k,typeof v === 'function' ? (...args)=>{currentSignal(signal).throwIfAborted();return v(...args);} : v])));
    }
    if (granted.has('llm:local-inference')) {
      ctx.localInference = createLocalInferencePort({baseUrl:config.modelBaseUrl, fetchImpl:(url,opts={})=>{
        const live=currentSignal(signal);
        live.throwIfAborted();
        return fetchImpl(url,{...opts,redirect:'error',signal:opts.signal ? AbortSignal.any([live,opts.signal]) : live});
      }});
    }
    const sources = {};
    const source=typeof materials==='function' && [...granted].some(cap=>cap.startsWith('materials:'))
      ? await materials() : materials;
    signal.throwIfAborted();
    for (const [cap,fn] of [['self-diary','readDiary'],['self-lifesim','readLifeFacts']]) {
      if (granted.has('materials:'+cap) && typeof source[fn]==='function') {
        sources[fn] = (...args)=>{ currentSignal(signal).throwIfAborted(); return source[fn](...args); };
      }
    }
    if (Object.keys(sources).length) ctx.materials = Object.freeze(sources);
    registry.bind(ctx,manifest,granted,timeouts);
    return ctx;
  }
  function activate() {
    signal.throwIfAborted();
    for (const arm of staged) arm();
    staged.clear();
  }
  function revoke() {
    controller.abort(new Error('PLUGIN_INACTIVE'));
    for (const cancel of timers) cancel();
    registry.purge(pluginId);
  }
  async function dispose() {
    // Begin all cleanups in reverse registration order before awaiting any.
    // A stalled adapter cannot prevent a listener or another resource closing.
    const results=await Promise.allSettled(cleanups.splice(0).reverse().map(async fn=>fn()));
    const failures=results.filter(r=>r.status==='rejected').map(r=>r.reason);
    if (failures.length) throw new AggregateError(failures,'PLUGIN_DISPOSE_FAILED');
  }
  return {signal,buildContext,activate,revoke,dispose,onDispose,timerCount:()=>timers.size};
}
