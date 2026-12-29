// Optional Windows companion. Remote actions carry a few fixed application
// names only. All executable locations and pins come from the local operator.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';

const driver=fileURLToPath(new URL('./windows.py',import.meta.url));
const deny=()=>{throw Error('DESKTOP_NATIVE_DENIED');};
const check=ok=>{if (!ok) deny();};
const programs=new Set(['arknights','maa','pet']);
const types=new Set(['open_app','close_app','watch_app','watch_status','arknights_daily']);
const actions=new Set(['inspect','launch','dismiss','update','play','start','close']);
const safePath=s=>typeof s==='string'&&/^[a-z]:\\[^:\0\r\n"]+\.exe$/i.test(s)&&path.win32.normalize(s)===s;

function nativeDriver(spec) {
  check(process.platform==='win32' && safePath(spec.python) && /^python(?:3(?:\.\d+)?)?\.exe$/i.test(path.basename(spec.python)));
  check(fs.realpathSync.native(spec.python).toLowerCase()===spec.python.toLowerCase());
  const env=Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','LOCALAPPDATA','APPDATA','USERPROFILE','ProgramData',
    'ProgramFiles','ProgramFiles(x86)','HOMEDRIVE','HOMEPATH','COMPUTERNAME','USERNAME','USERDOMAIN']
    .filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  env.PATH=path.join(env.SystemRoot,'System32')+';'+env.SystemRoot;
  return async function run({app,action,handle,signal}) {
    check(programs.has(app)&&actions.has(action));
    signal.throwIfAborted();
    const request={app,action,handle,...spec[app]};
    const response=await new Promise((resolve,reject)=>{
      const proc=spawn(spec.python,['-I','-B',driver],{env,windowsHide:true,stdio:['pipe','pipe','ignore'],
        signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
      let output='';
      proc.on('error',reject);
      proc.stdin.on('error',()=>{});
      proc.stdout.on('data',chunk=>{
        output+=chunk.toString('utf8');
        if (output.length>2048) proc.kill();
      });
      proc.once('close',code=>code===0&&output.length<2048?resolve(output):reject(Error('NATIVE_UNAVAILABLE')));
      proc.stdin.end(JSON.stringify(request));
    });
    return JSON.parse(response);
  };
}

export function windowsSession(spec,{driver:execute,wait=signal=>delay(750,undefined,{signal})}={}) {
  if (!spec) return null;
  check(Object.keys(spec).every(k=>['python','arknights','maa','pet','allowUpdates'].includes(k)) &&
    (spec.allowUpdates===undefined || typeof spec.allowUpdates==='boolean'));
  const configured=[...programs].filter(key=>Object.hasOwn(spec,key));
  check(configured.length>0 && configured.includes('arknights')===configured.includes('maa'));
  for (const key of configured) {
    const item=spec[key];
    check(item&&Object.keys(item).length===2&&safePath(item.path)&&/^[a-f0-9]{64}$/.test(item.sha256));
  }
  check(new Set(configured.map(k=>spec[k].path.toLowerCase())).size===configured.length);
  const runDriver=execute??nativeDriver(spec),opened=new Map(),daily=new Map();
  async function run({task,type,params,expiresAt},external) {
    const app=params?.app;
    check(configured.includes(app)&&Object.keys(params).length===1&&types.has(type));
    check(expiresAt>Date.now() && (type!=='arknights_daily'||app==='arknights'));
    const signal=AbortSignal.any([external,AbortSignal.timeout(Math.max(1,expiresAt-Date.now()))]);
    async function step(name,action) {
      signal.throwIfAborted();
      const current=opened.get(name);
      if (action==='launch') check(!current);
      else check(current?.task===task);
      const value=await runDriver({app:name,action,handle:current?.handle,signal});
      signal.throwIfAborted();
      check(value?.ok===true && ['running','closed','busy','idle'].includes(value.state));
      if (action==='launch') {
        check(value.state!=='closed'&&Number.isSafeInteger(value.handle?.pid)&&value.handle.pid>0&&
          Number.isFinite(value.handle.created)&&value.handle.created>0);
        opened.set(name,{task,handle:value.handle});
      }
      if (value.state==='closed') opened.delete(name);
      return value;
    }
    async function launch(name) {
      if (opened.has(name)) {
        const item=opened.get(name);
        if (item.task!==task) {
          // A new task may observe closure but must never seize a live window.
          const result=await runDriver({app:name,action:'inspect',handle:item.handle,signal});
          signal.throwIfAborted();
          check(result?.ok===true&&result.state==='closed');
          opened.delete(name);
        } else if ((await step(name,'inspect')).state!=='closed') return;
      }
      await step(name,'launch');
    }
    async function start(name,button) {
      const invoked=new Set();
      for (let attempt=0;attempt<32;attempt++) {
        const result=await step(name,'inspect');
        check(result.state!=='closed');
        if (name==='maa' && result.state==='busy') {check(invoked.has('start'));return;}
        const control=result.control;
        if (control==='update' && !spec.allowUpdates) deny();
        if (control && control!=='waiting' && !invoked.has(control)) {
          check(control===button||control==='dismiss'||control==='update');
          invoked.add(control);
          await step(name,control);
          if (control==='play') return;
        }
        await wait(signal);
      }
      deny();
    }
    if (type==='arknights_daily') {
      for(const [key,until] of daily) if (Date.now()>until) daily.delete(key);
      check(!daily.has(task));
      daily.set(task,Date.now()+86400000);
      await launch('arknights');
      await start('arknights','play');
      await launch('maa');
      await start('maa','start');
      return {state:'busy',message:'已观察到 MAA 开始执行预设。完成状态另行核对。'};
    }
    if (type==='open_app') {
      await launch(app);
      return {state:'running',message:'已启动授权程序 '+app};
    }
    const value=await step(app,type==='close_app'?'close':'inspect');
    if (type==='close_app') check(value.state==='closed');
    return {state:value.state,message:app+' · '+({running:'运行中',idle:'已停下',busy:'任务执行中',closed:'已关闭'})[value.state]};
  }
  return {run,handles:app=>configured.includes(app),close:()=>opened.clear()};
}
