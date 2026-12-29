import fs from 'node:fs';
import path from 'node:path';
import {getImageDimensions} from './image-size.mjs';

const kinds=new Set(['image','file','record','video']);
export const MAX_BYTES=8*1024*1024;

// Transport-neutral media is in-memory bytes. Do not interpret a remote
// filename, HTTP URL or OneBot file token as a path on this machine.
export function mediaPolicy(config={}) {
  if (!config || typeof config!=='object' || Array.isArray(config)) throw new Error('MEDIA_CONFIG');
  for (const k of Object.keys(config)) {
    if (k==='maxBytes') continue;
    if (!kinds.has(k) || typeof config[k]!=='boolean') throw new Error('MEDIA_CONFIG');
  }
  const maxBytes=config.maxBytes??2*1024*1024;
  if (!Number.isInteger(maxBytes) || maxBytes<1 || maxBytes>MAX_BYTES) throw new Error('MEDIA_LIMIT');
  const enabled=new Set([...kinds].filter(k=>config[k]===true));
  return Object.freeze({maxBytes,enabled:k=>enabled.has(k)});
}

export function validateMedia(item,maxBytes=MAX_BYTES) {
  const {kind,buffer,name}=item??{};
  if (!kinds.has(kind) || !Buffer.isBuffer(buffer) || !buffer.length || buffer.length>maxBytes) {
    throw new Error('INVALID_MEDIA');
  }
  if (kind==='image') {
    const size=getImageDimensions(buffer);
    if (!size?.width || !size.height || size.width*size.height>24000000) throw new Error('IMAGE_DIMENSIONS');
  }
  if (kind==='file' && (typeof name!=='string' || !/^[\p{L}\p{N}_][\p{L}\p{N} _.()-]{0,119}$/u.test(name) ||
      /[. ]$/.test(name))) throw new Error('INVALID_FILE_NAME');
  return {kind,buffer,...(kind==='file'?{name}:{})};
}

// A transport may reuse or mutate a buffer immediately after submission.
// A queued turn owns a bounded snapshot.
export function copyMedia(items,policy) {
  if (!Array.isArray(items) || items.length>4) throw new Error('MEDIA_DENIED');
  let remaining=policy?.maxBytes??MAX_BYTES;
  return Array.from(items,item=>{
    if (policy && !policy.enabled(item?.kind)) throw new Error('MEDIA_DENIED');
    const clean=validateMedia(item,remaining);
    remaining-=clean.buffer.length;
    return {...clean,buffer:Buffer.from(clean.buffer)};
  });
}

export function readLocalMedia(root,filename,kind,maxBytes=MAX_BYTES) {
  if (typeof filename!=='string' || !filename || filename.includes('\\') || path.basename(filename)!==filename) {
    throw new Error('INVALID_MEDIA_PATH');
  }
  const file=path.resolve(root,filename);
  if (fs.realpathSync(file)!==file) throw new Error('MEDIA_LINK_DENIED');
  const fd=fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0) | (fs.constants.O_NONBLOCK??0));
  try {
    const stat=fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink!==1 || !stat.size || stat.size>maxBytes) throw new Error('INVALID_MEDIA_FILE');
    const buffer=Buffer.alloc(stat.size);
    if (fs.readSync(fd,buffer)!==stat.size) throw new Error('SHORT_MEDIA_READ');
    return validateMedia({kind,buffer,name:filename},maxBytes);
  } finally {fs.closeSync(fd);}
}

export function inlineMedia(segments,policy) {
  const result=[];
  let remaining=policy.maxBytes;
  for (const part of segments) {
    const kind=part?.type;
    if (!kinds.has(kind)) continue;
    if (!policy.enabled(kind) || result.length>=4) throw new Error('MEDIA_DENIED');
    const file=part.data?.file;
    const encoded=part.data?.base64 ?? (typeof file==='string' && file.startsWith('base64://')?file.slice(9):null);
    if (typeof encoded!=='string' || encoded.length>4*Math.ceil(remaining/3) ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('MEDIA_BYTES_REQUIRED');
    const buffer=Buffer.from(encoded,'base64');
    if (buffer.toString('base64')!==encoded) throw new Error('INVALID_MEDIA_ENCODING');
    result.push(validateMedia({kind,name:part.data?.name,buffer},remaining));
    remaining-=buffer.length;
  }
  return result;
}
