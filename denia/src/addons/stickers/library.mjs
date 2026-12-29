import {createHash} from 'node:crypto';
import {validateMedia} from '../../channels/media.mjs';
import {stickerNote,stickerActions} from '../../io/sticker-note.mjs';
import {validate} from '../../io/tool-schema.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=()=>{throw Error('INVALID_STICKER');};
const limit=524288;
export const active=item=>!item.hidden&&!item.disabled&&!item.missing;
export const summary=items=>items.map(({bytes,feedbackFor,...fields})=>({...fields,available:!!bytes&&active(fields)}));
export function stats(items) {
  const count=fn=>items.filter(fn).length;
  return {total:items.length,available:count(e=>active(e)&&!!e.bytes),favorites:count(e=>e.favorite),
    disabled:count(e=>e.disabled),hidden:count(e=>e.hidden),account:count(e=>e.source==='qq')};
}
export function setFlag(item,action) {
  if (!item||!stickerActions.includes(action)) fail();
  if (action==='favorite'||action==='unfavorite') item.favorite=action==='favorite';
  if (action==='disable'||action==='enable') item.disabled=action==='disable';
  if (action==='delete'||action==='restore') item.hidden=action==='delete';
}
export function annotate(item,patch) {
  if (!item||!validate(stickerNote,patch)||!Object.keys(patch).length) fail();
  const {preferenceFeedback,preferenceContext,...fields}=patch;
  if (preferenceContext&&!preferenceFeedback) fail();
  // Feedback is an explicit owner decision about the most recent use.
  // Repeating the same decision cannot increase the item's score.
  if (preferenceFeedback) {
    if (!item.used) fail();
    item.preference=preferenceFeedback;
    item.preferenceContext=preferenceContext;
    item.feedbackFor=item.used;
  }
  for (const key of ['tags','keywords']) if (fields[key]) fields[key]=[...new Set(fields[key].map(s=>s.trim().toLowerCase()))];
  Object.assign(item,fields);
}
export function library(ctx) {
  const scope=()=>ctx.service.memoryScope();
  const name='stickers.json';
  const load=()=>{
    const data=ctx.state.readJson(name);
    return data?.scope===scope()?data.items:[];
  };
  const save=items=>{
    if (items.length>ctx.config.limit||items.reduce((n,e)=>n+(e.bytes?.length??0),0)>8388608) fail();
    ctx.state.writeJsonAtomic(name,{scope:scope(),items});
  };
  const image=id=>load().find(item=>item.id===id&&active(item)&&item.bytes);
  const update=(id,apply)=>{
    const items=load(),item=items.find(e=>e.id===id);
    if (!item) fail();
    apply(item);save(items);
    return id;
  };
  function store(buffer,patch={}) {
    validateMedia({kind:'image',buffer},limit);
    const sha=hash(buffer),id=sha.slice(0,12);
    const items=load();
    let item=items.find(e=>e.id===id);
    if (!item) {
      item={id,tags:[],used:0,bytes:buffer.toString('base64'),created:ctx.now(),source:'local'};
      items.push(item);
    } else if (item.bytes!==buffer.toString('base64')) fail();
    if (Object.keys(patch).length) annotate(item,patch);
    save(items);
    return id;
  }
  function upload(data) {
    if (typeof data?.bytes!=='string'||data.bytes.length>699052) fail();
    const buffer=Buffer.from(data.bytes,'base64');
    if (buffer.toString('base64')!==data.bytes) fail();
    return {id:store(buffer,{tags:data.tags})};
  }

  // This cache is deliberately memory-only. Capturing a recent owner
  // attachment doesn't by itself authorize persisting or forwarding it.
  const cache=new Map();
  function drop(id) {
    const item=cache.get(id);
    item?.cancel();
    cache.delete(id);
  }
  function clear() {for (const id of cache.keys()) drop(id);}
  function capture(msg) {
    if (!ctx.config.recent || !msg.isOwner || msg.kind!=='private' || msg.inline || msg.attachments.length!==1) return;
    const {kind,buffer}=msg.attachments[0],id=String(msg.event?.message_id);
    if (kind!=='image'||buffer.length>limit||!/^[\w.-]{1,90}$/.test(id)||cache.has(id)) return;
    if (cache.size>=8) drop(cache.keys().next().value);
    const expires=ctx.now()+900000;
    cache.set(id,{id,expires,scope:scope(),sha:hash(buffer),buffer:Buffer.from(buffer),cancel:ctx.setTimeout(()=>drop(id),900000)});
  }
  function recent() {
    for (const item of cache.values()) if (item.scope!==scope()||ctx.now()>=item.expires) drop(item.id);
    return [...cache.values()].map(({id,expires,sha})=>({id,expires,sha}));
  }
  function collect(id,sha,patch) {
    if (!recent().some(i=>i.id===id&&i.sha===sha)) fail();
    const saved=store(cache.get(id).buffer,patch);
    drop(id);
    return saved;
  }
  ctx.onDispose(clear);
  return {load,save,image,update,store,upload,recent,capture,collect,clear};
}
