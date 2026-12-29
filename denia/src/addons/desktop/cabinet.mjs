import {safeText} from '../../sensitive.js';
import {wordDocument,editDocument,openDocument} from './word.mjs';

const error=()=>{throw Error('DESKTOP_FILE');};
const parent=path=>path.includes('/')?path.slice(0,path.lastIndexOf('/')):'.';
function clean(name,dir=false) {
  if (dir && (name===undefined||name==='.')) return '.';
  if (typeof name!=='string'||name.length>180||name.normalize('NFC')!==name||safeText(name)!==name||
      name.split('/').length>5||name.split('/').some(s=>!(/^[\p{L}\p{N}][\p{L}\p{N}_.()-]{0,89}$/u.test(s))||
      s.endsWith('.')||/^(con|prn|aux|nul|com\d|lpt\d|cookies?|credentials?|passwords?|tokens?|secrets?)(\.|$)/i.test(s))||
      (!dir&&!/\.(?:md|txt|json|csv|docx)$/i.test(name))) error();
  return name;
}
const nameTaken=(data,name)=>[...Object.keys(data.files),...data.dirs].some(s=>s.toLowerCase()===name.toLowerCase());
const read=(data,name)=>{
  if (!Object.hasOwn(data.files,clean(name))) error();
  return Buffer.from(data.files[name],'base64');
};
function save(data,name,buffer,append=false) {
  clean(name);
  if (!data.dirs.includes(parent(name)) || !buffer.length || buffer.length>524288 ||
      (append?!Object.hasOwn(data.files,name):nameTaken(data,name))) error();
  if (!/\.docx$/i.test(name)) {
    const text=new TextDecoder('utf-8',{fatal:true}).decode(buffer);
    if (safeText(text)!==text || text.includes('\0')) error();
  }
  data.files[name]=buffer.toString('base64');
  if (Object.keys(data.files).length>100 || Object.values(data.files).reduce((n,s)=>n+s.length,0)>5592408) error();
}
const describe=data=>Object.keys(data.files).map(path=>({path,size:Buffer.byteLength(data.files[path],'base64')}));
export const cabinet=ctx=>{
  const key=scope=>scope+'/cabinet.json';
  const load=()=>ctx.state.readJson(key(ctx.service.memoryScope()))??{files:{},dirs:['.'],word:null};
  const commit=data=>ctx.state.writeJsonAtomic(key(ctx.service.memoryScope()),data);
  function run(op,args) {
    const data=load(),[name,...tail]=args;
    const content=tail.join(' ');
    if (op==='ls' && !tail.length) {
      const path=clean(name,true);
      if (!data.dirs.includes(path)) error();
      return [...data.dirs.filter(s=>s!=='.'&&parent(s)===path).map(s=>s+'/'),
        ...describe(data).filter(f=>parent(f.path)===path).map(f=>f.path+' · '+f.size+' B')].join('\n').slice(0,3500)||'空目录。';
    }
    if (op==='read'&&tail.length<=1 && !/\.docx$/i.test(name)) {
      const page=Number(tail[0]??1);
      if (!Number.isInteger(page)||page<1) error();
      return read(data,name).toString('utf8').slice((page-1)*2800,page*2800)||'已读到末尾。';
    }
    if (op==='mkdir'&&!tail.length) {
      clean(name,true);
      if (nameTaken(data,name)||!data.dirs.includes(parent(name))||data.dirs.length>=50) error();
      data.dirs.push(name);
    } else if (op==='move' && tail.length===1) {
      if (clean(name).split('.').at(-1)!==clean(content).split('.').at(-1)) error();
      const old=read(data,name);
      delete data.files[name];
      save(data,content,old);
    } else if (['write','append'].includes(op) && content && !/\.docx$/i.test(name)) {
      const chunk=Buffer.from(content.replaceAll('\\n','\n'));
      if (chunk.length>32768) error();
      const append=op==='append';
      save(data,name,append?Buffer.concat([read(data,name),chunk]):chunk,append);
    } else if (op==='export' && !tail.length) {
      const file=ctx.service.saveDocument(name.split('/').at(-1),read(data,name));
      return '已保存到工作区 '+file.path;
    } else if (op==='import' && tail.length===1) {
      const dest=clean(content);
      if (name.split('.').at(-1)!==dest.split('.').at(-1)) error();
      const bytes=ctx.service.openDocument(name);
      // Recompose imported Word files as plain, editable documents.
      save(data,dest,/\.docx$/i.test(dest)?wordDocument(openDocument(dest,bytes)):bytes);
    } else if (op==='word_open' && !tail.length && name) {
      data.word=name==='new'?[]:openDocument(name,read(data,name));
    } else if (op==='word_read' && !tail.length && Array.isArray(data.word)) {
      const start=Number(name??1)-1;
      if (!Number.isInteger(start)||start<0) error();
      return data.word.slice(start,start+30).map((p,i)=>`${start+i+1} [${p.style}] ${p.text}`).join('\n').slice(0,3000)||'空白文档。';
    } else if (op==='word_save' && !tail.length && Array.isArray(data.word) && /\.docx$/i.test(name)) {
      save(data,name,wordDocument(data.word));
    } else if (op.startsWith('word_') && Array.isArray(data.word)) data.word=editDocument(data.word,op,args);
    else error();
    commit(data);
    return '已完成 '+op+'。';
  }
  return {run,list:()=>describe(load()),reset:scope=>ctx.state.writeJsonAtomic(key(scope),null),
    download:path=>({name:clean(path).split('/').at(-1),bytes:read(load(),path).toString('base64')})};
};
