import {readOwners} from '../plugin-policy.mjs';

const policy=new Map(Object.entries({
  'GET /api/voice/packs':'voice','GET /api/voice/packs/cloud-config':'voice','GET /api/voice/packs/cloud-stats':'voice',
  ...Object.fromEntries(['install','activate','sample','start','stop','remove','restore','cancel','enable','test',
    'import','import-inspect','import-cancel','import-delete-source','import-delete-backup','clean','cloud-config']
    .map(name=>['POST /api/voice/packs/'+name,'voice'])),
  ...Object.fromEntries(Object.entries(readOwners).map(([route,id])=>['GET '+route,id])),
  'GET /api/bili/prompt-preview':'bili',
  'POST /api/bili/memory/refresh':'bili',
  'POST /api/bili/dynamics/poll':'bili',
  'POST /api/bili/share-now':'bili',
  'GET /api/wake-call/status':'wake-call',
  'GET /api/dream/candidates':'diary-dream',
  'POST /api/dream/schedule':'diary-dream',
  'POST /api/dream/review':'diary-dream',
  'POST /api/diary/trigger':'diary-dream',
  'POST /api/dream/run':'diary-dream',
  'POST /api/socialV2/local-work/wish':'local-work',
  'POST /api/socialV2/selfie/take':'selfie',
  'GET /api/gsv/status':'voice','POST /api/gsv/start':'voice','POST /api/gsv/stop':'voice',
  'GET /api/voice/list':'voice',
  'GET /api/voice/rules':'voice',
  'POST /api/voice/rules':'voice',
  'POST /api/voice/tts-check':'voice',
  'POST /api/communication/decide':'voice','POST /api/communication/dispatch':'voice',
  'POST /api/communication/interrupt':'voice',
}));

// Call isolated handlers with a fresh envelope and a fixed route. Extensions
// receive neither the socket nor any header supplied by the caller.
export async function operation(core,method,path,body={},signal) {
  const url=new URL(path,'http://127.0.0.1');
  if (method==='GET' && path.split('?')[0]==='/api/bili/prompt-preview') path=url.pathname;
  if (method==='GET' && path.split('?')[0]==='/api/voice/packs/cloud-config' && path.includes('?')) {
    if (url.searchParams.size!==1 || !url.searchParams.get('id')) throw Error('BAD_REQUEST');
    path=url.pathname;
  }
  const pluginId=policy.get(method+' '+path);
  if (!pluginId || !core.host.listRoutes().some(r=>r.pluginId===pluginId && r.method===method && r.path===path))
    throw Error('UNKNOWN_OPERATION');
  if (path==='/api/socialV2/selfie/take' && !core.host.getPluginInstance(pluginId)?.pictures) throw Error('UNKNOWN_OPERATION');
  const proof=()=>({ok:true});
  let response;
  const req={method,headers:{}};
  const request={req,signal,url,
    res:{get headersSent(){return !!response;}},
    readBody:async()=>structuredClone(body),
    sendJson:(data,status=200)=>{response??={data,status};},
  };
  await core.host.handleHttpRoute(request,{ownerRouteAuth:proof,consoleRouteAuth:proof});
  if (!response) throw Error('NO_OPERATION_RESULT');
  return response;
}
