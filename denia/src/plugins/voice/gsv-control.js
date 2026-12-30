// A separately configured, single-engine control endpoint owns its process.
// Denia never selects a process, a service name, or an OS command.
import {randomUUID} from 'node:crypto';
import {endpoint} from '../../io/local-client.mjs';

export function createGsvController({
  config, state, now=Date.now, currentSignal,
}) {
  const {engineControl,idleMinutes=20,maxSelfStartsPerHour=6,minAvailableMb=3600}=config;
  if (!engineControl) {
    const disabled=async()=>({ok:false,code:'GSV_UNAVAILABLE',error:'语音合成控制服务未接入。'});
    return Object.freeze({available:false,start:disabled,ensureStarted:disabled,stop:disabled,
      status:async()=>({available:false,active:'unavailable',portOpen:false,idleMinutes}),
      tickIdle:async()=>({action:'none',reason:'unavailable'})});
  }
  const call=endpoint(engineControl);
  const key=config.stateFileName??'gsv-control.json';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/.test(key)||key==='pack-selection.json') throw Error('INVALID_CONTROL_STATE');
  const previous=state.readJson(key);
  const record=previous?.version===2 && previous.endpoint===engineControl.endpoint?
    previous:{version:2,endpoint:engineControl.endpoint,selfStarts:[],lease:null};
  const save=()=>state.writeJsonAtomic(key,record);
  const request=async(action,lease=record.lease,extra={})=>{
    const signal=currentSignal();
    const result=await call({action,requestId:randomUUID(),lease,...extra},{signal,limit:8192});
    signal.throwIfAborted();
    if (result?.ok!==true) throw Error('ENGINE_CONTROL_FAILED');
    return result;
  };
  const status=async()=>{
    const raw=await request('status');
    const active=['active','inactive','activating'].includes(raw.active)?raw.active:'unknown';
    const nonnegative=v=>Number.isSafeInteger(v)&&v>=0?v:null;
    return {available:true,active,portOpen:active==='active'&&raw.ready===true,
      rssMb:nonnegative(raw.rssMb),availableMb:nonnegative(raw.availableMb),
      idleMinutes,idleSeconds:nonnegative(raw.idleSeconds),busy:raw.busy!==false,
      owned:!!record.lease && record.lease===raw.lease,
      lastAutoStopAt:record.lastAutoStopAt??null};
  };
  let busy=false;
  async function exclusive(fn) {
    if (busy) return {ok:false,code:'ENGINE_BUSY'};
    busy=true;
    try {return await fn();}
    catch {return {ok:false,code:'ENGINE_UNCONFIRMED'};}
    finally {busy=false;}
  }
  const start=({actor='owner'}={})=>exclusive(async()=>{
    const current=await status();
    if (current.portOpen) return {ok:true,already:true};
    if (current.active!=='inactive') return {ok:false,code:'ENGINE_BUSY'};
    if (actor==='self') {
      if ((current.availableMb??0)<minAvailableMb) return {ok:false,code:'ENGINE_MEMORY'};
      record.selfStarts=record.selfStarts.filter(t=>now()-t<3600000);
      if (record.selfStarts.length>=maxSelfStartsPerHour) return {ok:false,code:'TTS_RATE_LIMITED'};
      record.selfStarts.push(now());
    }
    record.lease=randomUUID();
    save();
    const result=await request('start');
    return result.lease===record.lease && result.ready===true?
      {ok:true}:{ok:false,code:'ENGINE_UNCONFIRMED'};
  });
  // The adapter must check the lease and the idle cutoff again atomically.
  async function shutdown(automatic) {
    const current=await status();
    if (current.active==='inactive') return {ok:true,already:true,action:'none'};
    if (!current.owned) return {ok:false,code:'ENGINE_NOT_OWNED',action:'none'};
    if (automatic && (current.busy||!current.portOpen||!(current.idleSeconds>=idleMinutes*60)))
      return {ok:true,action:'none'};
    const result=await request('stop',record.lease,{ifIdleSeconds:automatic?idleMinutes*60:0});
    if (result.lease!==record.lease || result.stopped!==true) throw Error('ENGINE_UNCONFIRMED');
    if (automatic) record.lastAutoStopAt=now();
    record.lease=null;
    save();
    return {ok:true,action:'stopped'};
  }
  return Object.freeze({available:true,start,ensureStarted:start,status,stop:()=>exclusive(()=>shutdown(false)),
    tickIdle:async()=>record.lease?exclusive(()=>shutdown(true)):{ok:true,action:'none'}});
}
