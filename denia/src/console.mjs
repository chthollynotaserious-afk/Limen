import {listenPrivate} from './channels/local-http.mjs';
import {pluginReads,readOwners} from './plugin-policy.mjs';
export {pluginReads};

// Only audited read operations. Never pass arbitrary controller requests to plugins.
export async function listenLocal(core,port,token=process.env.DENIA_CONSOLE_TOKEN) {
  return listenPrivate({port,token,kind:'CONSOLE',
    exclude:[process.env.DENIA_CALL_TOKEN,process.env.DENIA_ONEBOT_TOKEN]},async({req,res,sendJson})=>{
    if (req.method!=='GET') return sendJson({ok:false},405);
    const route=req.url;
    const read=Object.hasOwn(core.reads,route) && core.reads[route];
    if (read) return sendJson({ok:true,data:read()});
    if (pluginReads.includes(route) && core.host.listRoutes().some(r=>r.method==='GET' && r.path===route && r.pluginId===readOwners[route])) {
      // The host has authenticated the caller. Do not forward the credential,
      // sockets, raw request or response to an extension.
      const proof=()=>({ok:true});
      const request={req:{method:'GET',headers:{}},res:{get headersSent(){return res.headersSent;}},
        url:new URL(route,'http://127.0.0.1'),sendJson};
      await core.host.handleHttpRoute(request,{ownerRouteAuth:proof,consoleRouteAuth:proof});
    }
  });
}
