// A package is exactly seven data files. Never install archives, scripts,
// dependencies, environment files or operator-selected paths through HTTP.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {meloFiles} from '../../io/speech-onnx.mjs';
import {speechProvider} from './speech.mjs';

function requireSafe(value,code='PACK_UNSAFE_FILES') {
  if (!value) throw Error(code);
}

function pathOf(dir,filename) {
  const target=path.join(dir,filename);
  const stat=fs.lstatSync(target,{throwIfNoEntry:false});
  requireSafe(stat?.isFile()&&stat.nlink===1&&stat.size>0&&stat.size<=536870912&&
    fs.realpathSync(target)===target);
  return {target,size:stat.size};
}

async function examine(dir,signal,{source=false,output}={}) {
  const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
  requireSafe(stat?.isDirectory()&&fs.realpathSync(dir)===dir);
  if (!source) requireSafe(fs.readdirSync(dir).length===meloFiles.length);
  const sum=createHash('sha256');
  let bytes=0;
  for (const name of meloFiles) {
    signal.throwIfAborted();
    const {target,size}=pathOf(dir,name);
    requireSafe(bytes+size<=768*1024*1024,'PACK_TOO_LARGE');
    const hash=createHash('sha256');
    let count=0;
    const fd=output?fs.openSync(path.join(output,name),'wx',0o600):null;
    try {
      const stream=fs.createReadStream(target,{flags:fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0),
        highWaterMark:262144,signal});
      for await (const chunk of stream) {
        signal.throwIfAborted();
        count+=chunk.length;
        requireSafe(count<=size);
        hash.update(chunk);
        if (fd!==null) fs.writeFileSync(fd,chunk);
      }
      requireSafe(count===size);
      if (fd!==null) fs.fsyncSync(fd);
      sum.update(name+'\0'+hash.digest('hex')+'\n');
      bytes+=count;
    } finally {if (fd!==null) fs.closeSync(fd);}
  }
  signal.throwIfAborted();
  return {bytes,sha256:sum.digest('hex'),files:meloFiles.length};
}

async function publish(from,to,signal,expected) {
  fs.mkdirSync(path.dirname(to),{recursive:true,mode:0o700});
  requireSafe(fs.realpathSync(path.dirname(to))===path.dirname(to));
  requireSafe(!fs.lstatSync(to,{throwIfNoEntry:false}),'PACK_ALREADY_STAGED');
  const tmp=to+'.'+randomUUID()+'.pending';
  fs.mkdirSync(tmp,{mode:0o700});
  try {
    const info=await examine(from,signal,{source:!expected,output:tmp});
    if (expected) requireSafe(info.sha256===expected,'PACK_HASH_MISMATCH');
    signal.throwIfAborted();
    fs.renameSync(tmp,to);
    return info;
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
}

// Called only by the local CLI. Staging never edits the operator's source.
export async function stageVoice(state,id,directory,signal=new AbortController().signal) {
  requireSafe(/^[a-z][a-z0-9-]{0,31}$/.test(id),'PACK_INVALID_ID');
  return publish(path.resolve(directory),state.resolvePath('import/'+id),signal);
}

export function offlinePack(state,spec) {
  const {offlineSha256:expected,id,provider}=spec;
  requireSafe(provider.protocol==='melo' && !spec.control && !provider.endpoint && !provider.tokenEnv &&
    /^[a-f0-9]{64}$/.test(expected),'PACK_INVALID_OFFLINE_CONFIG');
  const input=()=>state.resolvePath('import/'+id);
  const dest=()=>state.resolvePath('offline/'+expected);
  async function verify(dir,signal) {
    const info=await examine(dir,signal);
    requireSafe(info.sha256===expected,'PACK_HASH_MISMATCH');
    return info;
  }
  return Object.freeze({
    staged:()=>fs.existsSync(input()),
    inspect:signal=>verify(input(),signal),
    async install(signal) {
      if (!fs.existsSync(dest())) return publish(input(),dest(),signal,expected);
      await verify(input(),signal);
      return verify(dest(),signal);
    },
    async speak({text,signal}) {
      await verify(dest(),signal);
      return speechProvider(provider,dest())({text,signal});
    },
    async discard(signal,digest) {
      requireSafe(digest===expected,'PACK_CONFIRM_HASH');
      await verify(input(),signal);
      signal.throwIfAborted();
      // Only the staged copy may be deleted. Unexpected files block removal.
      for (const file of meloFiles) fs.unlinkSync(pathOf(input(),file).target);
      fs.rmdirSync(input());
    },
  });
}

export async function cleanOffline(state,digest,keep,signal) {
  requireSafe(typeof digest==='string'&&/^[a-f0-9]{64}$/.test(digest),'PACK_CONFIRM_HASH');
  requireSafe(!keep.has(digest),'PACK_IN_USE');
  const dir=state.resolvePath('offline/'+digest);
  requireSafe((await examine(dir,signal)).sha256===digest,'PACK_HASH_MISMATCH');
  signal.throwIfAborted();
  for (const file of meloFiles) fs.unlinkSync(pathOf(dir,file).target);
  fs.rmdirSync(dir);
}

export function unusedOffline(state,keep) {
  const dir=state.resolvePath('offline');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir,{withFileTypes:true})
    .filter(x=>x.isDirectory()&&/^[a-f0-9]{64}$/.test(x.name)&&!keep.has(x.name))
    .map(x=>x.name).slice(0,32);
}
