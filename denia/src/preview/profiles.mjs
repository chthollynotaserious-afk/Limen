import {fork} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {directoryExists,limenHome,limenRole,saveProfile} from '../limen.mjs';
import {lockHome} from '../runtime/instance.mjs';
import {createTurnQueue} from '../runtime/queue.mjs';
import {inference} from './inference.mjs';

function worker(root,role) {
  const env={LIMEN_HOME:root};
  for (const k of ['HOME','USERPROFILE','SystemRoot','PATH','LANG','TZ',
    'LIMEN_MODEL_TIMEOUT_MS','LIMEN_MODEL_TOKEN','LIMEN_MODEL_ENDPOINT']) {
    if (process.env[k]) env[k]=process.env[k];
  }
  const child=fork(new URL('./role.mjs',import.meta.url),['--role',role],{
    env,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,
  });
  const requests=new Map();
  let seq=0,finished=false,stopping;
  const exited=new Promise(resolve=>{
    function finish() {
      finished=true;
      for (const {reject} of requests.values()) reject(Error('PROFILE_STOPPED'));
      requests.clear();
      resolve();
    }
    child.once('exit',finish);
    child.once('error',()=>{if (!child.pid) finish();});
  });
  child.on('message',({id,result,error})=>{
    const task=requests.get(id);
    if (!task) return;
    requests.delete(id);
    if (error) task.reject(Error(error));
    else task.resolve(result);
  });
  function call(action,input) {
    return new Promise((resolve,reject)=>{
      if (finished || stopping || !child.connected) throw Error('PROFILE_STOPPED');
      if (requests.size>=32) throw Error('TURN_REJECTED');
      const id=++seq;
      requests.set(id,{resolve,reject});
      child.send({id,action,input},error=>{
        if (error) {requests.delete(id);reject(Error('PROFILE_STOPPED'));}
      });
    });
  }
  function close() {
    return stopping??=(async()=>{
      if (finished) return;
      if (child.connected) child.disconnect();
      const force=setTimeout(()=>child.kill('SIGKILL'),3000);
      try {await exited;} finally {clearTimeout(force);}
    })();
  }
  return {role,call,close,alive:()=>!finished&&!stopping};
}

function roles(dir) {
  if (!directoryExists(dir)) return [];
  const names=[];
  for (const item of fs.readdirSync(dir,{withFileTypes:true})) {
    if (!item.isDirectory()) continue;
    try {if (limenRole(item.name)!==item.name) continue;} catch {continue;}
    const file=fs.lstatSync(path.join(dir,item.name,'limen.json'),{throwIfNoEntry:false});
    if (file?.isFile() && file.nlink===1) names.push(item.name);
  }
  return names.sort();
}
function selected(file) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile()||stat.nlink!==1||stat.size>1024) throw Error('LIMEN_UNSAFE_PATH');
  const data=JSON.parse(fs.readFileSync(file,'utf8'));
  if (data.version!==1) throw Error('LIMEN_PROFILE_MISMATCH');
  return limenRole(data.role);
}

export async function profiles() {
  const root=limenHome(),dir=path.join(root,'roles'),file=path.join(root,'preview.json');
  const ask=inference(process.env);
  directoryExists(dir); // Validate ancestors before the SQLite lock can create anything.
  const release=lockHome(root);
  const transitions=createTurnQueue();
  const lifetime=new AbortController();
  let current,approved,closing;
  const withRoles=data=>({...data,roles:roles(dir)});
  function checked(model) {
    if (model && (!approved || approved.until<Date.now() ||
        approved.endpoint!==model.endpoint || approved.name!==model.name)) throw Error('MODEL_UNTESTED');
  }
  async function activate(role,initial) {
    const exists=roles(dir).includes(role);
    if (initial) {
      checked(initial.model);
      if (exists || fs.lstatSync(path.join(dir,role),{throwIfNoEntry:false})) throw Error('ROLE_EXISTS');
    } else if (!exists) throw Error('ROLE_MISSING');
    if (current?.role===role && current.alive()) return withRoles(await current.call('state',{}));
    const next=worker(root,role);
    let state;
    try {
      state=await next.call('open',initial);
      lifetime.signal.throwIfAborted();
      saveProfile(file,{version:1,role});
    } catch(error) {await next.close();throw error;}
    const previous=current;
    current=next;
    await previous?.close();
    return withRoles(state);
  }
  async function request(action,input) {
    if (action==='probe') {
      approved=undefined;
      await ask(input,[{role:'user',content:'你好'}],{signal:lifetime.signal});
      approved={...input,until:Date.now()+600_000};
      return {ok:true};
    }
    if (action==='create'||action==='switch') {
      return transitions.enqueue(()=>activate(input.role,action==='create'?input:null));
    }
    if (action==='state' && !current) {
      return {roles:roles(dir),role:null,persona:'',personaRevision:0,model:null,
        session:'',memories:[],recall:true,rest:false};
    }
    if (action==='state' && !current.alive()) return transitions.enqueue(()=>activate(current.role));
    const target=current;
    if (!target || (action!=='state' && target.role!==input.role)) throw Error('ROLE_CHANGED');
    if (action==='model') checked(input.model);
    let result;
    try {result=await target.call(action,input);}
    finally {if (current!==target) throw Error('ROLE_CHANGED');}
    return action==='chat'||action==='cancel'?result:withRoles(result);
  }
  function close() {
    return closing??=(async()=>{
      lifetime.abort();
      try {await Promise.all([transitions.stop(),current?.close()]);}
      finally {release();}
    })();
  }
  try {
    const active=selected(file);
    if (active && roles(dir).includes(active)) await activate(active);
    return {request,close};
  } catch(error) {await close();throw error;}
}
