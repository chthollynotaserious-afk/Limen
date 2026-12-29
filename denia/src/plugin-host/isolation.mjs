// Native plugins share a process. Cancellation is cooperative. Retained
// callbacks and host ports also check a per-activation signal.
import { AsyncLocalStorage } from 'node:async_hooks';

export const DEFAULT_PHASE_TIMEOUTS_MS = Object.freeze({
  create: 5000, start: 10000, stop: 5000, tick: 190000,
  route: 15000, command: 10000, promptHook: 2000, outboundHook: 15000,
});

const invocation = new AsyncLocalStorage();
export function currentSignal(lifetime) {
  const call = invocation.getStore();
  return call && lifetime ? AbortSignal.any([call,lifetime]) : call ?? lifetime;
}

export async function runIsolated({
  pluginId, phase, fn, timeoutMs, log = () => {}, fallback, onError, signal,
}) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs : DEFAULT_PHASE_TIMEOUTS_MS[phase] ?? 10000;
  const deadline = new AbortController();
  const combined = signal ? AbortSignal.any([deadline.signal,signal]) : deadline.signal;
  let timer, onAbort;
  try {
    combined.throwIfAborted();
    const cancel = new Promise((_,reject) => {
      onAbort = () => reject(combined.reason);
      combined.addEventListener('abort',onAbort,{once:true});
      timer = setTimeout(() => deadline.abort(new Error('PLUGIN_TIMEOUT')),ms);
    });
    const task = invocation.run(combined,async () => fn(combined));
    const value = await Promise.race([cancel,task]);
    return { ok:true,value,timedOut:false,error:null };
  } catch (error) {
    const timedOut = deadline.signal.aborted;
    const message = error?.message ?? String(error);
    if (!signal?.aborted) {
      try { log(`[plugin:${pluginId}][${phase}] ${timedOut ? 'timeout' : 'failed'}`); } catch {}
      try { onError?.({pluginId,phase,error,timedOut,message}); } catch {}
    }
    return { ok:false, value:fallback, timedOut,error };
  } finally {
    clearTimeout(timer);
    if (onAbort) combined.removeEventListener('abort',onAbort);
    // Startup callbacks own long-lived resources through ctx.signal. Other
    // invocations lose borrowed ports as soon as their return value settles.
    if (!['create','start'].includes(phase)) deadline.abort(new Error('PLUGIN_CALL_ENDED'));
  }
}
