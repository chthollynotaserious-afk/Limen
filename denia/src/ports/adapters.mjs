import { referenceSetters } from '../plugin-policy.mjs';

// Existing embedders can observe active controllers. An aborted plugin loses
// access immediately. Only its registered disposer may clear the published
// reference, and it runs before a replacement activation is allowed to start.
function referencePort(ctx,live,set) {
  let published=false;
  ctx.onDispose(()=>{
    if (!published) return;
    published=false;
    return set(null);
  });
  return async value=>{
    if (ctx.signal.aborted && value===null) return;
    live();
    if (value!==null) published=true;
    await set(value);
    if (value===null) published=false;
  };
}

export async function bindAdapter(service,adapter,ctx,signal,live) {
  const id=ctx.pluginId;
  const extra=typeof adapter==='function' ? await adapter(Object.freeze({
    id,config:ctx.config,signal:ctx.signal,onDispose:ctx.onDispose,currentSignal:live,
  })) : adapter;
  signal.throwIfAborted();
  if (!extra || typeof extra!=='object' || Array.isArray(extra)) throw new Error('INVALID_ADAPTER');
  const references=Object.hasOwn(referenceSetters,id) ? referenceSetters[id] : [];
  for (const [key,value] of Object.entries(extra)) {
    if (key in service) throw new Error('RESERVED_PLUGIN_PORT');
    if (references.includes(key)) {
      if (typeof value!=='function') throw new Error('INVALID_ADAPTER');
      service[key]=referencePort(ctx,live,value.bind(extra));
    } else {
      service[key]=typeof value==='function' ? (...args)=>{
        live();
        return value.apply(extra,args);
      } : value;
    }
  }
}
