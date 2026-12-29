// Minimal API client for tests. No credentials or user profiles are inherited.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../',import.meta.url));
export function temporaryHome() {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'limen-preview-'));
  return {home,remove:()=>fs.rmSync(home,{recursive:true,force:true})};
}

async function within(promise,ms) {
  let timer;
  try {
    return await Promise.race([promise,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('Preview process timed out')),ms);
    })]);
  } finally {clearTimeout(timer);}
}

export function cleanEnv(home,options={}) {
  const env={HOME:home,USERPROFILE:home,TMPDIR:home,TMP:home,TEMP:home,
    LIMEN_HOME:path.join(home,'data'),...options};
  for (const k of ['PATH','SystemRoot','WINDIR','LANG','PATHEXT','ComSpec']) {
    if (process.env[k]) env[k]=process.env[k];
  }
  return env;
}

export function launch(home,options={},args=[]) {
  const env=cleanEnv(home,options);
  const child=spawn(process.execPath,['denia/preview.mjs',...args],{
    cwd:root,env,stdio:['ignore','pipe','pipe'],windowsHide:true,
  });
  let output='';
  for (const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>output+=chunk);
  const done=once(child,'close');
  async function exit() {
    try {return await within(done,10000);}
    finally {if (child.exitCode===null && !child.signalCode) child.kill('SIGKILL');}
  }
  return {child,exit,logs:()=>output};
}

export async function start(home,options={},args=[]) {
  const {child,exit,logs}=launch(home,options,args);
  try {
    const line=await within(Promise.race([
      once(child.stdout,'data').then(([chunk])=>chunk.toString()),
      once(child,'exit').then(()=>{throw Error('Preview exited before it was ready');}),
    ]),15000);
    const match=/^LIMEN_READY (http:\/\/127\.0\.0\.1:\d+)\/\n$/.exec(line);
    assert(match);
    const origin=match[1];
    const ready=await fetch(origin+'/ready');
    assert.deepEqual(await ready.json(),{ok:true});
    const page=await fetch(origin+'/');
    assert.equal(page.status,200);
    const cookie=page.headers.getSetCookie()[0];
    assert(cookie.includes('HttpOnly') && cookie.includes('SameSite=Strict'));
    await page.body.cancel();
    async function post(action,body={},headers={}) {
      const response=await fetch(origin+'/api/'+action,{
        method:'POST',redirect:'error',
        headers:{origin,cookie:cookie.split(';')[0],'x-limen':'1','content-type':'application/json',...headers},
        body:JSON.stringify(body),signal:AbortSignal.timeout(195000),
      });
      return {status:response.status,data:await response.json()};
    }
    async function ok(action,body) {
      const {status,data}=await post(action,body);
      assert.equal(status,200,action+' '+(data.error??'unexpected response'));
      return data;
    }
    let stopped;
    async function stop() {
      return stopped??=(async()=>{
        child.kill('SIGTERM');
        const [code,signal]=await exit();
        if (process.platform==='win32') assert(code===0 || signal==='SIGTERM');
        else assert.deepEqual([code,signal],[0,null]);
        await assert.rejects(fetch(origin+'/ready',{signal:AbortSignal.timeout(2000)}));
      })();
    }
    return {post,ok,origin,stop,logs};
  } catch(error) {
    child.kill('SIGTERM');
    await exit();
    throw error;
  }
}
