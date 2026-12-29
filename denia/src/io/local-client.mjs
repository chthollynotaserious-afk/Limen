import {loopback} from '../model.mjs';

// No ambient credentials, redirects, cookies or proxy headers. Never trust a
// URL returned by a model, an attachment or an external service.
export function endpoint(spec) {return makeClient(spec);}

// Network plugins can additionally select a source fixed by trusted local
// configuration. No address originating in search results is ever followed.
export function fixedHttps(spec,approved) {
  const url=new URL(spec.endpoint);
  if (url.protocol!=='https:' || url.username || url.password || url.hash || url.port ||
      !approved(url)) throw Error('SERVICE_DESTINATION_DENIED');
  return makeClient(spec,url.href);
}

function makeClient(spec,fixed) {
  if (!spec || typeof spec!=='object' || Array.isArray(spec)) throw Error('INVALID_ENDPOINT');
  const url=fixed??loopback(spec.endpoint,'http:');
  const timeout=spec.timeoutMs??60000;
  if (!Number.isInteger(timeout) || timeout<100 || timeout>300000) throw Error('INVALID_DEADLINE');
  const env=spec.tokenEnv;
  if (env!==undefined && (typeof env!=='string' || !/^DENIA_SERVICE_[A-Z0-9_]{1,64}$/.test(env))) {
    throw Error('INVALID_SERVICE_CREDENTIAL');
  }
  const secret=env && process.env[env];
  if (env && (!secret || !/^[!-~]{8,512}$/.test(secret) ||
      ['DENIA_VISUAL_TOKEN','DENIA_CALL_TOKEN','DENIA_ONEBOT_TOKEN','DENIA_CONSOLE_TOKEN','DENIA_ADMIN_TOKEN','DENIA_APP_TOKEN','DENIA_TOOLS_TOKEN','DENIA_WAKE_TOKEN']
        .some(name=>process.env[name]===secret))) throw Error('MISSING_SERVICE_CREDENTIAL');
  return async function call(value,{signal,raw=false,limit=1048576,headers={},query={},method='POST'}={}) {
    const dest=new URL(url);
    for (const [k,v] of Object.entries(query)) dest.searchParams.set(k,v);
    const bytes=Buffer.isBuffer(value),form=value instanceof FormData || value instanceof URLSearchParams;
    const deadline=AbortSignal.timeout(timeout);
    const live=signal?AbortSignal.any([signal,deadline]):deadline;
    const response=await fetch(dest,{method,signal:live,redirect:'error',headers:{
      ...(form || method==='GET'?{}:{'content-type':bytes?'application/octet-stream':'application/json'}),
      ...headers,...(secret?{authorization:'Bearer '+secret}:{}),
    },body:method==='GET'?undefined:bytes||form?value:JSON.stringify(value)});
    if (!response.ok || Number(response.headers.get('content-length'))>limit) {
      await response.body?.cancel();
      throw Error(response.ok?'SERVICE_TOO_LARGE':'SERVICE_HTTP_'+response.status);
    }
    const parts=[];
    let total=0;
    if (response.body) for await (const part of response.body) {
      total+=part.length;
      if (total>limit) throw Error('SERVICE_TOO_LARGE');
      parts.push(part);
    }
    live.throwIfAborted();
    const body=Buffer.concat(parts,total);
    if (raw) return body;
    try {return JSON.parse(body.toString('utf8'));}
    catch {throw Error('INVALID_SERVICE_RESPONSE');}
  };
}
