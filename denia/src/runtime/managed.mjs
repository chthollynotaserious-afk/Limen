import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {dataPath} from '../paths.mjs';
import {localModel} from '../model.mjs';

function limit(n,min,max) {
  if (!Number.isInteger(n) || n<min || n>max) throw Error('MODEL_RUNTIME_CONFIG');
  return n;
}
function regular(file) {
  if (!path.isAbsolute(file) || fs.realpathSync(file)!==file || !fs.lstatSync(file).isFile()) throw Error('MODEL_RUNTIME_FILE');
  return file;
}
async function hash(file,signal) {
  const h=createHash('sha256');
  for await (const chunk of fs.createReadStream(file,{signal})) h.update(chunk);
  return h.digest('hex');
}
function request(socketPath,route,options={}) {
  return new Promise((resolve,reject)=>{
    const req=http.request({socketPath,path:route,signal:options.signal,headers:options.headers,method:options.method??'GET'},res=>{
      const ok=res.statusCode===200;
      if (!ok || !options.body) res.resume();
      resolve({ok,status:res.statusCode,body:res});
    });
    req.on('error',reject);
    req.end(options.body);
  });
}

async function launch(cfg,file,signal) {
  signal.throwIfAborted();
  const binary=regular(cfg.executable);
  fs.accessSync(binary,fs.constants.X_OK);
  const model=regular(file);
  const threads=limit(cfg.threads??1,1,16),context=limit(cfg.context??8192,1024,131072);
  const startMs=limit(cfg.startTimeoutMs??120000,1000,600000);
  const args=['--offline','-m',model,'-a','denia','-t',String(threads),'-tb',String(threads),
    '-np','1','-ngl','0','-c',String(context)];
  if (cfg.compatibility==='classic') args.push('--no-webui','--reasoning-budget','0');
  else if (cfg.compatibility!=='basic') args.push('--no-ui','--reasoning','off');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-model-'));
  const socket=path.join(home,'local.sock');
  if (Buffer.byteLength(socket)>102) {fs.rmdirSync(home);throw Error('MODEL_SOCKET_PATH');}
  args.push('--host',socket);
  const child=spawn(binary,args,{stdio:'ignore',cwd:home,windowsHide:true,
    env:{HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin',TZ:'UTC',OMP_NUM_THREADS:String(threads),
      LD_LIBRARY_PATH:path.dirname(binary)}});
  let exited=false,closing,active=0,idle;
  const done=new Promise(resolve=>{
    const finish=()=>{exited=true;resolve();};
    child.once('error',finish);
    child.once('exit',finish);
  });
  function close() {
    if (!closing) closing=(async()=>{
      if (!exited) {
        child.kill('SIGTERM');
        const timer=setTimeout(()=>{if (!exited) child.kill('SIGKILL');},3000);
        try {await done;} finally {clearTimeout(timer);}
      }
      fs.rmSync(home,{recursive:true,force:true,maxRetries:3});
    })();
    return closing;
  }
  try {
    const live=AbortSignal.any([signal,AbortSignal.timeout(startMs)]);
    while (true) {
      live.throwIfAborted();
      if (exited) throw Error('MODEL_RUNTIME_EXIT');
      try {
        const state=await request(socket,'/health',{signal:AbortSignal.any([live,AbortSignal.timeout(1500)])});
        if (state.ok) break;
      } catch {live.throwIfAborted();}
      await delay(150,undefined,{signal:live});
    }
    if (!fs.lstatSync(socket).isSocket()) throw Error('MODEL_SOCKET_MISSING');
    const invoke=localModel({endpoint:'http://127.0.0.1/v1/chat/completions',name:'denia',
      maxTokens:cfg.maxTokens??512,timeoutMs:cfg.timeoutMs??120000,temperature:cfg.temperature,thinking:false,schemaMode:cfg.schemaMode??"llama"},
      (_,opts)=>request(socket,'/v1/chat/completions',opts));
    return {
      alive:()=>!exited && !closing,
      async chat(m,o) {
        if (closing || exited) throw Error('MODEL_RUNTIME_EXIT');
        active++;
        try {return await invoke(m,o);}
        finally {if (--active===0) idle?.();}
      },
      async drain() {
        if (active) await new Promise(resolve=>{idle=resolve;});
        await close();
      },
      close,
    };
  } catch (err) {await close();throw err;}
}

// Only processes spawned by this instance are stopped. Versions are immutable,
// with an atomic local selection and an inference check before each switch.
export async function openManaged(cfg,startup) {
  if (process.platform==='win32') throw Error('MODEL_UNIX_SOCKET_REQUIRED');
  if (!cfg || !['classic','modern','basic',undefined].includes(cfg.compatibility) ||
      typeof cfg.modelFile!=='string' || !/^[\w.-]+\.gguf$/i.test(cfg.modelFile)) throw Error('MODEL_RUNTIME_CONFIG');
  const versions=dataPath('models','approved');
  const base=dataPath('models',cfg.modelFile);
  regular(base);
  fs.mkdirSync(versions,{mode:0o700,recursive:true});
  if (fs.realpathSync(versions)!==versions) throw Error('MODEL_STORE');
  const pointer=path.join(versions,'current.json');
  const life=new AbortController();
  const identify=(value)=>{
    if (value==='base') return base;
    if (!/^[a-f0-9]{64}$/.test(value)) throw Error('MODEL_SELECTION_INVALID');
    return path.join(versions,value+'.gguf');
  };
  let selection={active:'base',previous:null,source:cfg.modelFile};
  if (fs.existsSync(pointer)) {
    selection=JSON.parse(fs.readFileSync(regular(pointer),'utf8'));
    if (selection.source!==cfg.modelFile) throw Error('MODEL_BASE_MISMATCH');
  }
  async function check(value,signal) {
    const source=regular(identify(value));
    if (value!=='base' && await hash(source,signal)!==value) throw Error('MODEL_CHECKSUM');
    return source;
  }
  const initial=startup?AbortSignal.any([startup,life.signal]):life.signal;
  let server=await launch(cfg,await check(selection.active,initial),initial);
  let operation,restart,restarts=0,lastTry=0;
  const retired=new Set();
  async function chat(m,o={}) {
    life.signal.throwIfAborted();
    if (!server.alive()) {
      if (operation || cfg.recover===false || (!restart && Date.now()-lastTry<30000)) throw Error('MODEL_RUNTIME_EXIT');
      if (!restart) {
        lastTry=Date.now();
        restart=(async()=>{
          await server.close();
          server=await launch(cfg,await check(selection.active,life.signal),life.signal);
          restarts++;
        })().finally(()=>{restart=null;});
      }
      await restart;
    }
    return server.chat(m,o);
  }
  async function change(candidate,signal) {
    const live=AbortSignal.any([life.signal,signal??life.signal]);
    let next,temp;
    try {
      const id=candidate?.artifactSha256??selection.previous;
      if (!id || id===selection.active || candidate && id==='base') throw Error('MODEL_NO_CHANGE');
      const dest=identify(id);
      if (candidate && !fs.existsSync(dest)) {
        temp=path.join(versions,'.'+randomUUID()+'.tmp');
        await fs.promises.copyFile(regular(candidate.modelPath),temp,fs.constants.COPYFILE_EXCL);
        fs.chmodSync(temp,0o600);
        if (await hash(temp,live)!==id) throw Error('MODEL_CHECKSUM');
        live.throwIfAborted();
        fs.renameSync(temp,dest);
        temp=null;
      }
      next=await launch(cfg,await check(id,live),live);
      await next.chat([{role:'user',content:'请只回复“就绪”。'}],{signal:live,maxTokens:64});
      live.throwIfAborted();
      const updated={active:id,previous:selection.active,source:cfg.modelFile};
      temp=path.join(versions,'.'+randomUUID()+'.tmp');
      fs.writeFileSync(temp,JSON.stringify(updated),{mode:0o600,flag:'wx',flush:true});
      fs.renameSync(temp,pointer);temp=null;
      selection=updated;
      const old=server;
      server=next;next=null;
      const cleanup=old.drain().finally(()=>retired.delete(cleanup));
      retired.add(cleanup);
      cleanup.catch(()=>{});
      return {ok:true,backupPath:selection.previous,managed:true};
    } catch {
      return {ok:false,stage:'local-validation',error:'独立模型未通过载入或推理校验，当前版本保留。'};
    } finally {
      if (temp) fs.rmSync(temp,{force:true});
      await next?.close();
    }
  }
  function update(candidate,signal) {
    if (operation || restart || life.signal.aborted) return Promise.resolve({ok:false,error:'模型正在切换或停止。'});
    operation=change(candidate,signal).finally(()=>{operation=null;});
    return operation;
  }
  return {chat,maxTokens:cfg.maxTokens??512,
    status:()=>({ready:server.alive(),version:selection.active.slice(0,12),rollback:!!selection.previous,
      switching:!!operation,restarts}),
    deployModel:({candidate},signal)=>update(candidate,signal),rollback:signal=>update(null,signal),
    async close() {
      life.abort();
      await Promise.allSettled([operation,restart,...retired]);
      await server.close();
    },
  };
}
