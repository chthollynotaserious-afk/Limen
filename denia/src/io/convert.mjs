import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {once} from 'node:events';

// Tools receive bytes on stdin and constants as positional arguments. No
// shell, names from uploads, network protocols or inherited service secrets.
export async function convert(tool,args,buffer,signal,limit=512*1024,timeoutMs=18000) {
  if (!['pdftotext','tesseract','ffmpeg','ffprobe','whisper-cli','espeak-ng','speech-onnx'].includes(tool)) throw Error('UNKNOWN_CONVERTER');
  if (!Array.isArray(args) || !args.every(arg=>typeof arg==='string'&&!arg.includes('\0')) ||
      !Buffer.isBuffer(buffer)||buffer.length>8388608 || !Number.isInteger(limit)||limit<1||limit>8388608 ||
      !Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>180000) throw Error('CONVERSION_INPUT');
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'denia-convert-'));
  try {
    const live=AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]);
    live.throwIfAborted();
    const env={PATH:process.env.PATH,HOME:tmp,TMPDIR:tmp,TEMP:tmp,TMP:tmp,OMP_THREAD_LIMIT:'1'};
    for (const key of ['SystemRoot','WINDIR','TESSDATA_PREFIX']) if (process.env[key]) env[key]=process.env[key];
    if (tool==='speech-onnx') {
      if (args.length!==3 || !['sensevoice','melo'].includes(args[0])) throw Error('CONVERSION_INPUT');
      tool=process.platform==='win32'?'python':'python3';
      args=['-I','-B',fileURLToPath(new URL('./speech-onnx.py',import.meta.url)),...args];
      Object.assign(env,{OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1',MKL_NUM_THREADS:'1'});
    }
    const child=spawn(tool,args,{cwd:tmp,env,stdio:['pipe','pipe','ignore'],windowsHide:true});
    const kill=()=>child.kill('SIGKILL');
    live.addEventListener('abort',kill,{once:true});
    let total=0;
    const parts=[];
    child.stdin.on('error',()=>{});
    child.stdout.on('data',chunk=>{
      total+=chunk.length;
      if (total>limit) kill();
      else parts.push(chunk);
    });
    try {
      const done=once(child,'close');
      child.stdin.end(buffer);
      const [status]=await done;
      live.throwIfAborted();
      if (status!==0 || !total || total>limit) throw Error('CONVERSION_FAILED');
      return Buffer.concat(parts);
    } finally {live.removeEventListener('abort',kill);}
  } finally {fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});}
}
