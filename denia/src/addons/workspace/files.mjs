import {archive,table} from './archive.mjs';
import {createHash,randomBytes} from 'node:crypto';
import {safeText} from '../../sensitive.js';

export const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const textual=/\.(?:md|markdown|txt|json|csv|tsv|log|yml|yaml)$/i;
const binary=/\.(?:pdf|docx|xlsx|pptx|jpg|jpeg|png|webp|gif|wav|ogg|mp3|m4a|mp4|webm|zip)$/i;
const reserved=/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|credentials|passwords?|cookies?|tokens?|secrets?|id_rsa)(?:\.|$)/i;

function validate(path) {
  if (typeof path!=='string'||path.length>240 || path.normalize('NFC')!==path || safeText(path)!==path) throw Error('FILE_PATH');
  const parts=path.split('/');
  if (!['inbox','notes','outbox'].includes(parts[0]) || parts.length<2 || parts.length>6 ||
      parts.some(p=>!(/^[\p{L}\p{N}_][\p{L}\p{N}_.()-]{0,119}$/u.test(p)) || p.endsWith('.') || reserved.test(p)) ||
      !(textual.test(path)||binary.test(path))) throw Error('FILE_PATH');
  return path;
}
function readText(bytes) {
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if (text.includes('\0') || safeText(text)!==text) throw Error('FILE_SECRET');
  return text;
}
function sections(text) {
  const parts=[];
  for (const section of text.split(/(?=^#{1,6} +)/m)) {
    for (let i=0;i<section.length;i+=2400) parts.push(section.slice(i,i+2400));
  }
  return parts;
}

// Relative names are virtual. They never become OS paths. Bytes are stored
// in immutable content-addressed objects scoped to the owner's memory epoch.
export function openFiles(ctx) {
  const scope=ctx.service.memoryScope;
  const index=id=>id+'/index.json';
  const blob=(id,sha)=>id+'/'+sha+'.json';
  function commit({files,history},old=[]) {
    const live=new Set(files.concat(history).map(f=>f.sha));
    ctx.state.writeJsonAtomic(index(scope()),{v:2,files,history});
    for (const f of old) if (!live.has(f.sha)) ctx.state.writeJsonAtomic(blob(scope(),f.sha),null);
  }
  function read() {
    const data=ctx.state.readJson(index(scope()))??[];
    if (Array.isArray(data)) return {files:data,history:[]};
    if (data.v!==2 || !Array.isArray(data.files)||!Array.isArray(data.history)) throw Error('FILE_INDEX');
    const history=data.history.filter(f=>ctx.config.revisions&&f.expires>ctx.now());
    if (history.length!==data.history.length) commit({files:data.files,history},data.history);
    return {files:data.files,history};
  }
  const list=()=>read().files;
  const find=path=>list().find(f=>f.path===validate(path));
  function load(record) {
    const buffer=Buffer.from(ctx.state.readJson(blob(scope(),record.sha)),'base64');
    if (!buffer.length || buffer.length!==record.size || hash(buffer)!==record.sha) throw Error('FILE_CORRUPT');
    return {...record,buffer};
  }
  function get(path,revision) {
    const record=find(path);
    if (!record || (revision!==undefined && revision!==record.sha)) throw Error('FILE_STALE');
    return load(record);
  }
  function revise(db,record,reason) {
    db.files=db.files.filter(f=>f.path!==record.path);
    if (ctx.config.revisions) db.history.push({...record,id:randomBytes(8).toString('hex'),reason,
      expires:ctx.now()+ctx.config.retentionDays*86400000});
    return db.history.splice(0,Math.max(0,db.history.length-500)).concat(record);
  }
  function add(path,buffer,previous,reason) {
    validate(path);
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length>2097152) throw Error('FILE_SIZE');
    if (textual.test(path)) readText(buffer);
    const db=read();
    const old=previous?revise(db,previous,reason):[];
    if (db.files.some(f=>f.path.toLowerCase()===path.toLowerCase())) throw Error('FILE_EXISTS');
    const record={path,sha:hash(buffer),size:buffer.length,at:ctx.now(),isText:textual.test(path)};
    db.files.push(record);
    const unique=new Map(db.files.concat(db.history).map(f=>[f.sha,f.size]));
    if (db.files.length>500 || [...unique.values()].reduce((s,n)=>s+n,0)>ctx.config.maxMiB*1048576) throw Error('FILE_QUOTA');
    ctx.state.writeJsonAtomic(blob(scope(),record.sha),buffer.toString('base64'));
    commit(db,old);
    return record;
  }
  function create(path,content,previous,reason) {
    if (!ctx.config.create || typeof content!=='string' || !content.trim() || Buffer.byteLength(content)>262144 ||
        !/^(?:notes|outbox)\//.test(path) || !textual.test(path)) throw Error('FILE_CREATE_DENIED');
    if (/\.json$/i.test(path)) JSON.parse(content);
    return add(path,Buffer.from(content),previous,reason);
  }
  const sameExt=(src,dest)=>src.split('.').at(-1).toLowerCase()===dest.split('.').at(-1).toLowerCase();
  function edit({action,path,sha,content,dest}) {
    if (!ctx.config.create || !sha) throw Error('FILE_DENIED');
    const {buffer,...record}=get(path,sha);
    if (action==='move') {
      if (!sameExt(path,dest)||path.split('/')[0]!==dest.split('/')[0]||path===dest) throw Error('FILE_MOVE');
      return add(dest,buffer,record,action);
    }
    if (action==='append' && typeof content==='string') return create(path,readText(buffer)+content,record,action);
    if (action==='replace') return create(path,content,record,action);
    throw Error('FILE_ACTION');
  }
  function restore(id,dest) {
    const item=read().history.find(f=>f.id===id);
    if (!item || !ctx.config.create || !sameExt(item.path,dest) || item.path.split('/')[0]!==dest.split('/')[0] ||
        item.path.toLowerCase()===dest.toLowerCase()) throw Error('FILE_RESTORE');
    return add(dest,load(item).buffer);
  }
  function extract(path,entry,dest,sha) {
    if (!/^inbox\/.+\.zip$/i.test(path)||!/^notes\//.test(dest)||!sameExt(entry,dest)) throw Error('FILE_EXTRACT');
    return create(dest,readText(archive(get(path,sha).buffer).read(entry)));
  }
  function capture(name,encoded) {
    if (!ctx.config.capture || typeof name!=='string' || name.includes('/') || typeof encoded!=='string' ||
        encoded.length>2796204) throw Error('FILE_CAPTURE_DENIED');
    const buffer=Buffer.from(encoded,'base64');
    if (buffer.toString('base64')!==encoded) throw Error('FILE_ENCODING');
    return add('inbox/'+name,buffer);
  }
  function publish(path,dest,sha) {
    if (!ctx.config.create || !/^(?:notes|inbox)\//.test(path) || !/^outbox\//.test(dest)) throw Error('FILE_PUBLISH_DENIED');
    const {buffer}=get(path,sha);
    if (!sameExt(path,dest)||/\.zip$/i.test(path)) throw Error('FILE_EXTENSION');
    return add(dest,buffer);
  }
  function remove(path,sha) {
    const record=find(path);
    if (!record || record.sha!==sha) throw Error('FILE_STALE');
    const db=read();
    const old=revise(db,record,'remove');
    commit(db,old);
    return true;
  }
  function erase(old) {
    for (const name of ctx.state.listDir(old)) if (/^[a-f0-9]{64}\.json$/.test(name)) ctx.state.writeJsonAtomic(old+'/'+name,null);
    ctx.state.writeJsonAtomic(index(old),[]);
  }
  function inspect({path,part=1,query,action,entry,start,limit,sha}={}) {
    if (action==='history') return read().history.reverse();
    if (action==='capabilities') {
      const {create,capture,revisions,retentionDays,maxMiB}=ctx.config;
      return {roots:['inbox','notes','outbox'],create,capture,revisions,retentionDays,maxMiB,
        fileBytes:2097152,textWriteBytes:262144,maxFiles:500,archive:'zip',tables:['csv','tsv']};
    }
    if (query!==undefined) {
      if (typeof query!=='string'||!query.trim()||query.length>120) throw Error('FILE_QUERY');
      const results=[];
      for (const item of list().filter(f=>f.isText).slice(-200).reverse()) {
        const body=sections(readText(get(item.path).buffer));
        for (const [i,text] of body.entries()) {
          const pos=text.toLowerCase().indexOf(query.toLowerCase());
          if (pos!==-1) results.push({path:item.path,part:i+1,text:text.slice(Math.max(0,pos-48),pos+query.length+72)});
          if (results.length>=50) return results;
        }
      }
      return results;
    }
    if (path===undefined) return list();
    const {buffer,...info}=get(path,sha);
    if (action==='stat') return info;
    if (action==='archive') {
      if (!/^inbox\/.+\.zip$/i.test(path)) throw Error('FILE_ARCHIVE');
      const data=archive(buffer);
      if (entry===undefined) return {sha:info.sha,files:data.list()};
      const parts=sections(readText(data.read(entry)));
      if (!Number.isInteger(part)||part<1||part>parts.length) throw Error('FILE_PART');
      return {entry,sha:info.sha,text:parts[part-1],part,parts:parts.length};
    }
    if (action==='csv') {
      if (!/\.[ct]sv$/i.test(path)) throw Error('FILE_CSV');
      return table(readText(buffer),/\.tsv$/i.test(path)?'\t':',',{start,limit});
    }
    if (!info.isText) return info;
    const parts=sections(readText(buffer));
    if (!Number.isInteger(part)||part<1||part>parts.length) throw Error('FILE_PART');
    return {...info,part,parts:parts.length,text:parts[part-1],titles:parts.map((p,i)=>[i+1,p.split('\n',1)[0].slice(0,64)]).slice(0,120)};
  }
  return {create,capture,publish,remove,inspect,get,find,erase,list,edit,restore,extract};
}
