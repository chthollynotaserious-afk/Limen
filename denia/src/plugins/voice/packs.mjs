import {offlinePack,cleanOffline,unusedOffline} from './offline-pack.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {speechProvider} from './speech.mjs';
import {endpoint} from '../../io/local-client.mjs';
import {safeText} from '../../sensitive.js';

const key='pack-selection.json';
const date=()=>new Date().toISOString().slice(0,10);
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ticket=()=>randomUUID().slice(0,8);
const error=code=>{throw Error(code);};

// Profile installation pins a configured, trusted provider. Requests cannot
// specify executable code, a model path, service address or credential.
export function attachPacks(ctx,ports) {
  const {packs}=ctx.config;
  if (!packs?.length || ports.consoleHandlers?.packsDispatch) return ports;
  const catalog=new Map();
  for (const spec of packs) {
    const {id,name,provider,control}=spec;
    if (catalog.has(id) || name!==safeText(name)) throw Error('INVALID_PACK');
    const assets=spec.offlineSha256?offlinePack(ctx.state,spec):null;
    catalog.set(id,{id,name,hash:hash(spec),assets,digest:spec.offlineSha256,
      speak:assets?.speak??speechProvider(provider),
      control:control && endpoint(control),limit:spec.dailyChars,protocol:provider.protocol});
  }
  const data=ctx.state.readJson(key)??{version:1,installed:{},active:null,running:false,usage:{},limits:{}};
  if (data.version!==1 || !data.installed || !data.usage || !data.limits) throw Error('INVALID_PACK_STATE');
  data.assets??={};
  const snapshot=()=>structuredClone({installed:data.installed,active:data.active,assets:data.assets});
  const installed=id=>catalog.has(id) && data.installed[id]===catalog.get(id).hash;
  const active=()=>installed(data.active)?data.active:null;
  const save=()=>ctx.state.writeJsonAtomic(key,data);
  let draft,busy=false,operation,copy;
  const list=()=>[...catalog.values()].map(({id,name,protocol,control,limit,assets,digest})=>({id,name,protocol,managed:!!control,
    ...(assets?{offline:true,staged:assets.staged(),sha256:digest}:{}),
    installed:installed(id),active:active()===id,running:active()===id && data.running,limit:Math.min(data.limits[id]??limit,limit),maximum:limit,
    chars:data.usage[id]?.day===date()?data.usage[id].chars:0}));
  const keep=()=>new Set([...Object.values(data.assets),...Object.values(data.backup?.assets??{})]);
  const info=()=>({ok:true,managementAvailable:true,unused:unusedOffline(ctx.state,keep()),packs:list(),hasBackup:!!data.backup,active:active(),running:!!active() && data.running});
  const validate=id=>{if (!installed(id)) error('PACK_NOT_INSTALLED');return catalog.get(id);};
  async function speak({text,signal},id=active()) {
    if (!id && !data.active && ports.synthesize) return ports.synthesize({text,signal});
    if (!id || !data.running || id!==active()) error('PACK_INACTIVE');
    const spec=validate(id);
    signal?.throwIfAborted();
    if (!text?.trim() || text.length>500 || safeText(text)!==text) error('PACK_INVALID_INPUT');
    const today=date();
    if (data.usage[id]?.day!==today) data.usage[id]={day:today,chars:0,calls:0,success:0};
    const usage=data.usage[id],limit=Math.min(data.limits[id]??spec.limit,spec.limit);
    if (usage.chars+text.length>limit) error('PACK_BUDGET');
    // Account for uncertain responses before calling a potentially metered service.
    usage.chars+=text.length;
    usage.calls++;
    save();
    const audio=await spec.speak({text,signal});
    signal?.throwIfAborted();
    if (id!==active() || !data.running) error('PACK_CHANGED');
    usage.success++;
    save();
    return audio;
  }
  async function toggle(id,on,signal) {
    const spec=validate(id);
    if (id!==active()) error('PACK_INACTIVE');
    if (data.running===on) return;
    if (spec.control) {
      operation=new AbortController();
      const live=AbortSignal.any([operation.signal,signal,ctx.signal]);
      try {
        const res=await spec.control({id,action:on?'start':'stop',requestId:randomUUID()},{signal:live});
        live.throwIfAborted();
        if (!res?.ok) error('PACK_CONTROL_FAILED');
      } finally {operation=undefined;}
    }
    data.running=on;
    save();
  }
  async function perform(action,body,signal) {
    signal.throwIfAborted();
    const id=body?.id??active();
    if (action==='list' || action==='status') return info();
    if (action==='cloud-stats') return {ok:true,usage:list().map(x=>({id:x.id,chars:x.chars,limit:x.limit}))};
    if (action==='import-inspect') {
      const spec=catalog.get(id);
      if (!spec) error('PACK_UNKNOWN');
      draft=undefined;
      const meta=spec.assets?await spec.assets.inspect(signal):{};
      signal.throwIfAborted();
      draft={id,code:ticket(),expires:Date.now()+300000};
      return {ok:true,...draft,name:spec.name,...meta};
    }
    if (action==='import-delete-source') {
      const spec=catalog.get(id);
      if (!spec?.assets) error('PACK_UNKNOWN');
      await spec.assets.discard(signal,body.sha256);
      draft=undefined;return info();
    }
    if (action==='clean') {
      await cleanOffline(ctx.state,body.sha256,keep(),signal);
      return info();
    }
    if (action==='import-delete-backup') {
      delete data.backup;save();return info();
    }
    if (action==='import' || action==='install') {
      if (action==='import' && (!draft || draft.code!==body.code || draft.id!==id || draft.expires<Date.now())) error('PACK_EXPIRED');
      const spec=catalog.get(id);
      if (!spec) error('PACK_UNKNOWN');
      if (data.active===id && data.running && active()) error('PACK_BUSY');
      if (spec.assets) {
        if (action!=='import') error('PACK_INSPECTION_REQUIRED');
        draft=undefined;
        await spec.assets.install(signal);
        signal.throwIfAborted();
      }
      if (!installed(id)) data.backup=snapshot();
      if (spec.assets) data.assets[id]=spec.digest;
      else delete data.assets[id];
      if (id===data.active && !installed(id)) data.running=false;
      data.installed[id]=spec.hash;
      save();draft=undefined;
    } else if (action==='restore') {
      if (!data.backup || (data.running && active())) error('PACK_RESTORE_DENIED');
      const previous=data.backup;
      if (Object.entries(previous.installed).some(([name,revision])=>catalog.get(name)?.hash!==revision))
        error('PACK_BACKUP_CHANGED');
      Object.assign(data,previous,{running:false});
      delete data.backup;
      if (!active()) data.active=null;
      save();
    } else if (action==='remove') {
      if (!Object.hasOwn(data.installed,id)) error('PACK_UNKNOWN');
      if (id===data.active && data.running && active()) error('PACK_BUSY');
      data.backup=snapshot();
      if (id===data.active) {data.active=null;data.running=false;}
      delete data.assets[id];delete data.installed[id];save();
    } else if (action==='activate') {
      const pack=validate(id);
      if (active() && data.active!==id && data.running) error('PACK_BUSY');
      if (data.active!==id) {data.active=id;data.running=!pack.control;save();}
    } else if (['start','stop','enable'].includes(action)) {
      if (action==='enable' && typeof body.enabled!=='boolean') error('PACK_INVALID_INPUT');
      await toggle(id,action==='enable'?body.enabled:action==='start',signal);
    } else if (action==='cloud-config') {
      const spec=validate(id);
      if (body.dailyChars!==undefined) {
        if (!Number.isInteger(body.dailyChars) || body.dailyChars<0 || body.dailyChars>spec.limit) error('PACK_INVALID_BUDGET');
        data.limits[id]=body.dailyChars;save();
      }
      return {ok:true,id,dailyChars:data.limits[id]??spec.limit};
    } else if (action==='sample' || action==='test') {
      const audio=await speak({text:body.text??'你好，我是 Denia。',signal},id);
      return {ok:true,bytes:audio.length,...(action==='sample'?{audio:audio.toString('base64'),mime:'audio/wav'}:{})};
    } else error('PACK_ACTION_UNKNOWN');
    return info();
  }
  async function run(action,body,signal) {
    if (action==='cancel'||action==='import-cancel') {
      if (action==='cancel') operation?.abort();
      draft=undefined;
      copy?.abort();return {ok:true};
    }
    if (busy) error('PACK_BUSY');
    busy=true;
    copy=new AbortController();
    try {
      const live=AbortSignal.any([ctx.signal,signal??ctx.signal,copy.signal]);
      return await perform(action,body,live);
    } finally {busy=false;copy=undefined;}
  }
  async function packsDispatch({req,url,sendJson,readBody,signal}) {
    const action=url.pathname.split('/').pop();
    try {
      const data=req.method==='GET'?{id:url.searchParams?.get('id')??undefined}:await readBody();
      if (req.method==='GET' && action==='sample') return sendJson({ok:false,code:'SAMPLE_REQUIRES_POST'},405);
      sendJson(await run(action==='packs'?'list':action,data??{},signal));
    } catch(err) {
      sendJson({ok:false,code:/^PACK_[A-Z_]+$/.test(err.message)?err.message:'PACK_FAILED'},409);
    }
  }
  return {...ports,synthesize:speak,packInfo:info,managePack:run,consoleHandlers:{...ports.consoleHandlers,packsDispatch}};
}
