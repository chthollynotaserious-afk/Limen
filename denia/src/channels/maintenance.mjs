import {randomBytes} from 'node:crypto';

const routes=new Map([['/api/restart','restart'],['/api/workspace/reset','workspace']]);

// This object is local to the authenticated administration listener. A
// reload can only target the current --serve instance and has no PID input.
export function localMaintenance(owner,settings,reopen) {
  let ticket,accepted=false;
  return (route,method,body,res,sendJson)=>{
    if (!routes.has(route)) return false;
    if (!reopen) throw Error('SETTINGS_DISABLED');
    if (method!=='POST' || !body || typeof body!=='object' || Array.isArray(body) ||
        Object.keys(body).some(k=>!['confirm','code'].includes(k))) throw Error('BAD_REQUEST');
    const action=routes.get(route);
    const {stopping,queue}=owner.view('health');
    if (accepted || stopping || queue) throw Error('MAINTENANCE_BUSY');
    const current=settings.snapshot();
    if (!Object.keys(body).length) {
      ticket={action,code:randomBytes(16).toString('hex'),revision:current.version,expires:Date.now()+60000};
      sendJson({ok:true,data:{...ticket,confirmationRequired:true}});
      return true;
    }
    const last=ticket;
    ticket=null;
    if (!last || last.action!==action || last.expires<=Date.now() || body.confirm!==true ||
        body.code!==last.code || current.version!==last.revision) throw Error('CONFIRM_REQUIRED');
    accepted=true;
    // Finish the acknowledgement before closing any listener. The token
    // expires with this listener even if the same port is used again.
    res.once('finish',()=>reopen({config:current.data,newWorkspace:action==='workspace'}));
    res.once('close',()=>{if (!res.writableFinished) accepted=false;});
    sendJson({ok:true,data:{accepted:true,action}},202);
    return true;
  };
}
