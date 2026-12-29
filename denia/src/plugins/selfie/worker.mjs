import {randomUUID} from 'node:crypto';
import {readJsonBody} from '../../io/body.mjs';
import {getImageDimensions} from '../../channels/image-size.mjs';

const actions={
  connect:['worker'],heartbeat:['lease'],claim:['lease'],release:['lease'],
  complete:['lease','id','bytes'],fail:['lease','id'],
};
const file='visual-jobs.json';
const pending=job=>job.state==='waiting'||job.state==='claimed';

// The worker receives one already approved prompt per claim. A lost reply,
// restart or expired lease never sends a claimed job to another worker.
export function visualJobs(ctx,{scope,storeImage,exists}) {
  const spec=ctx.config.generation;
  const ttl=ctx.config.leaseTtlMs??30000;
  if (spec.endpoint||spec.tokenEnv||!ctx.service.listenVisual) throw Error('INVALID_VISUAL_WORKER');
  let session;
  let state=ctx.state.readJson(file);
  if (state?.scope!==scope()) state={scope:scope(),jobs:[]};
  function save() {ctx.state.writeJsonAtomic(file,state);}
  function finish(job,outcome) {
    job.state=outcome;
    job.updated=ctx.now();
    delete job.preview;
  }
  function disconnect() {
    let changed=false;
    for (const job of state.jobs) if (job.state==='claimed') {
      finish(job,exists(job.id)?'done':'interrupted');changed=true;
    }
    session=undefined;
    if (changed) save();
  }
  function reset() {state={scope:scope(),jobs:[]};session=undefined;save();}
  function reconcile() {
    if (state.scope!==scope()) reset();
    if (session && session.expires<=ctx.now()) disconnect();
    let changed=false;
    for (const job of state.jobs) {
      if (pending(job) && ctx.now()>=job.deadline) {
        finish(job,job.state==='claimed'?'interrupted':'expired');
        changed=true;
      }
    }
    if (changed) save();
  }
  disconnect();
  const brief=({id,state,at,updated,deadline})=>({id,state,at,updated,deadline});
  function status() {
    reconcile();
    return {connected:!!session,worker:session?.worker,expires:session?.expires,jobs:state.jobs.map(brief)};
  }
  function enqueue({code,preview,scope:owner}) {
    reconcile();
    if (owner!==state.scope || state.jobs.filter(pending).length>=3) throw Error('VISUAL_BUSY');
    state.jobs.unshift({id:code,state:'waiting',preview,at:ctx.now(),updated:ctx.now(),
      deadline:ctx.now()+spec.timeoutMs,width:spec.width,height:spec.height,steps:spec.steps,model:spec.model});
    const retained=state.jobs.filter(job=>!pending(job)).slice(0,24);
    state.jobs=state.jobs.filter(job=>pending(job)||retained.includes(job));
    save();
  }
  function cancel(id) {
    reconcile();
    const job=state.jobs.find(item=>item.id===id && pending(item));
    if (!job) return false;
    finish(job,'cancelled');save();return true;
  }

  function handle(action,data,signal) {
    signal.throwIfAborted();
    reconcile();
    const fields=actions[action];
    if (Object.keys(data).length!==fields.length||
      !fields.every(k=>Object.hasOwn(data,k)&&typeof data[k]==='string')) throw Error('INVALID_INPUT');
    if (action==='connect') {
      if (!/^[a-zA-Z0-9._-]{1,40}$/.test(data.worker)||session) throw Error('ALREADY_CONNECTED');
      session={worker:data.worker,lease:randomUUID(),expires:ctx.now()+ttl};
      return {lease:session.lease,ttl};
    }
    if (!session||data.lease!==session.lease) throw Error('INVALID_LEASE');
    if (action==='heartbeat') {
      session.expires=ctx.now()+ttl;
      return {expires:session.expires,active:state.jobs.find(job=>job.state==='claimed')?.id??null};
    }
    if (action==='release') {disconnect();return {};}
    if (action==='claim') {
      if (state.jobs.some(job=>job.state==='claimed')) throw Error('ALREADY_CLAIMED');
      const job=state.jobs.findLast(job=>job.state==='waiting');
      if (!job) return {job:null};
      job.state='claimed';job.updated=ctx.now();
      save();
      const {id,preview:prompt,deadline,model,width,height,steps}=job;
      return {job:{id,prompt,deadline,model,width,height,steps}};
    }
    const job=state.jobs.find(item=>item.id===data.id&&item.state==='claimed');
    if (!job) throw Error('NO_CLAIM');
    if (action==='fail') finish(job,'failed');
    else {
      const buffer=Buffer.from(data.bytes,'base64');
      const size=getImageDimensions(buffer);
      const png=buffer.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) &&
        buffer.toString('ascii',12,16)==='IHDR' && buffer.subarray(-12).equals(Buffer.from('0000000049454e44ae426082','hex'));
      const jpeg=buffer.subarray(0,3).equals(Buffer.from('ffd8ff','hex')) && buffer.subarray(-2).equals(Buffer.from('ffd9','hex'));
      const webp=buffer.toString('ascii',0,4)==='RIFF' && buffer.toString('ascii',8,12)==='WEBP' &&
        buffer.readUInt32LE(4)+8===buffer.length;
      if (!(png||jpeg||webp)||size?.width!==job.width || size?.height!==job.height) throw Error('IMAGE_DIMENSIONS');
      storeImage({code:job.id,preview:job.preview,scope:state.scope},data.bytes,signal);
      finish(job,'done');
    }
    save();
    return {id:job.id,state:job.state};
  }
  async function listen() {
    await ctx.service.listenVisual(async({req,signal,sendJson})=>{
      const action=/^\/v1\/visual\/([a-z]+)$/.exec(req.url)?.[1];
      if (req.method!=='POST'||!Object.hasOwn(actions,action)) return sendJson({ok:false},404);
      let body;
      try {body=await readJsonBody(req,action==='complete'?3000000:2048);}
      catch {return sendJson({ok:false},400);}
      try {sendJson({ok:true,...handle(action,body,signal)});}
      catch {sendJson({ok:false,code:'VISUAL_REJECTED'},409);}
    });
  }
  return {listen,status,enqueue,cancel,reset};
}
