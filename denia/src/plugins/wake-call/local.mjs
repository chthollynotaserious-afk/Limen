import fs from 'node:fs';
import {convert} from '../../io/convert.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {endpoint} from '../../io/local-client.mjs';
import {readJsonBody} from '../../io/body.mjs';
import {safeText} from '../../sensitive.js';
import {ACK_EVENTS,fireKey,nextFireAt,validateWakeText,zoneFor} from './wake-core.mjs';
import {readRecording,readSchedule,readReadyManifest,KEY_RE} from './wake-store.mjs';

// Packet durations work for non-seekable MP3s too. A missing probe is
// represented explicitly, never as an invented playback duration.
async function duration(audio,signal) {
  try {
    const output=await convert('ffprobe',['-v','error','-protocol_whitelist','pipe','-f','mp3',
      '-show_entries','packet=duration_time','-of','csv=p=0','-i','pipe:0'],audio,signal,256*1024,5000);
    const seconds=output.toString('ascii').trim().split('\n').reduce((sum,s)=>sum+Number(s.split(',')[0]),0);
    const ms=Math.round(seconds*1000);
    return Number.isSafeInteger(ms)&&ms>0?ms:null;
  } catch {return null;}
}

export function localWake(ctx,ports) {
  const cfg=ctx.config.generation;
  if (cfg?.protocol==='voice' && (cfg.endpoint || cfg.tokenEnv || !ports.renderWake)) throw Error('WAKE_GENERATOR');
  async function synthesize({input},{signal,limit}) {
    const live=AbortSignal.any([signal,AbortSignal.timeout(cfg.timeoutMs)]);
    const buffer=await ports.renderWake(input,live);
    live.throwIfAborted();
    if (!Buffer.isBuffer(buffer) || buffer.length<=44 || buffer.toString('ascii',0,4)!=='RIFF' ||
        buffer.toString('ascii',8,12)!=='WAVE') throw Error('INVALID_SPEECH_AUDIO');
    return convert('ffmpeg',['-nostdin','-loglevel','error','-threads','1','-protocol_whitelist','pipe','-f','wav',
      '-i','pipe:0','-t','90','-map_metadata','-1','-ac','1','-ar','24000','-c:a','libmp3lame','-b:a','96k',
      '-threads','1','-f','mp3','pipe:1'],buffer,live,limit,15000);
  }
  const service=cfg && (cfg.protocol==='voice'?synthesize:endpoint(cfg));
  const state=ctx.state;
  const dir=state.dir;
  const busy=new Set();
  const retry=new Map();
  const windowMs=ctx.config.fallbackWindowMs??1200000;
  function schedule(after=ctx.now()) {
    const data=readSchedule(dir);
    return data.alarms.flatMap(alarm=>{
      const tz=zoneFor(alarm,data.tz);
      const at=nextFireAt(alarm,after,tz);
      if (!at) return [];
      const key=fireKey(at,tz);
      return [{key,alarm,at,tz}];
    });
  }
  function scheduled(key) {
    const now=ctx.now();
    // During the grace period a daily alarm can also have a clip for tomorrow.
    return [now,now-windowMs].some(t=>schedule(t).some(x=>x.key===key));
  }
  function list() {
    const now=ctx.now();
    const future=schedule(now);
    const recent=schedule(now-windowMs).filter(x=>x.at<=now);
    return [...future,...recent].map(item=>({...item,ready:!!readReadyManifest(dir,item.key)}))
      .filter(item=>item.at>now || item.ready);
  }
  async function generate({at,tz,alarm,signal}) {
    const key=fireKey(at,zoneFor(alarm,tz));
    if (!service || !KEY_RE.test(key)) return {ok:false};
    if (readReadyManifest(dir,key)) return {ok:true};
    if (busy.has(key) || retry.get(key)>ctx.now()) return {ok:false};
    busy.add(key);
    const live=signal?AbortSignal.any([signal,ctx.signal]):ctx.signal;
    try {
      const text=cfg.text.replaceAll('{time}',alarm.time);
      if (!validateWakeText(text).ok || text!==safeText(text)) throw Error('WAKE_TEXT');
      const audio=await service({model:cfg.model,voice:cfg.voice,input:text,response_format:'mp3'},
        {signal:live,raw:true,limit:2000000});
      live.throwIfAborted();
      if (audio.length<32 || !(audio.toString('ascii',0,3)==='ID3' || (audio[0]===255 && (audio[1]&224)===224))) {
        throw Error('INVALID_WAKE_AUDIO');
      }
      const sha256=createHash('sha256').update(audio).digest('hex');
      const durationMs=await duration(audio,live);
      live.throwIfAborted();
      if (!scheduled(key)) return {ok:false};
      fs.mkdirSync(state.resolvePath('clips'),{mode:0o700,recursive:true});
      const temp=state.resolvePath('clips/'+randomUUID()+'.tmp');
      try {
        fs.writeFileSync(temp,audio,{flag:'wx',mode:0o600});
        fs.renameSync(temp,state.resolvePath('clips/'+key+'.mp3'));
      } finally {fs.rmSync(temp,{force:true});}
      state.writeJsonAtomic('clips/'+key+'.json',{key,text,at,tz,format:'mp3',size:audio.length,sha256,durationMs});
      retry.delete(key);
      const old=state.listDir('clips').filter(n=>/^\d{8}-\d{4}\.json$/.test(n)).sort().slice(0,-32);
      for (const file of old) if (!scheduled(file.slice(0,-5))) {
        fs.rmSync(state.resolvePath('clips/'+file),{force:true});
        fs.rmSync(state.resolvePath('clips/'+file.replace('.json','.mp3')),{force:true});
      }
      return {ok:true};
    } catch {retry.set(key,ctx.now()+1800000);return {ok:false};}
    finally {busy.delete(key);}
  }
  async function tick(signal) {
    if (!service) return;
    for (const item of schedule()) await generate({...item,signal});
  }
  async function listen() {
    if (ctx.config.wakePort===undefined) return;
    await ports.listenWake(async({req,res,sendJson})=>{
      if (req.method==='GET' && req.url==='/wake/schedule') return sendJson({ok:true,alarms:list()});
      if (req.method==='GET' && req.url==='/v1/wake/next') {
        const serverTimeMs=ctx.now();
        const first=schedule(serverTimeMs).sort((a,b)=>a.at-b.at)[0];
        if (!first) return sendJson({ok:true,serverTimeMs,next:null});
        const {key,at:fireAtMs}=first;
        const m=readReadyManifest(dir,key);
        const clip=m?{url:'/v1/wake/clip/'+key,sha256:m.sha256,bytes:m.bytes,durationMs:m.durationMs}:null;
        return sendJson({ok:true,serverTimeMs,next:{key,fireAtMs,clip}});
      }
      const clip=req.url.match(/^\/(?:wake\/clips|v1\/wake\/clip)\/(\d{8}-\d{4})$/);
      if (req.method==='GET' && clip && scheduled(clip[1])) {
        const file=readRecording(dir,clip[1]);
        if (!file) return sendJson({ok:false},404);
        res.writeHead(200,{'content-type':'audio/mpeg','content-length':file.audio.length,
          'cache-control':'no-store','x-content-type-options':'nosniff',connection:'close'});
        return res.end(file.audio);
      }
      if (req.method==='POST' && ['/wake/ack','/v1/wake/ack'].includes(req.url)) {
        let data;
        try {data=await readJsonBody(req,1024);} catch(e){return sendJson({ok:false},e.message==='BODY_LIMIT'?413:400);}
        const {key,event}=data;
        if (typeof key!=='string' || !KEY_RE.test(key) || !ACK_EVENTS.includes(event) || !scheduled(key) || !readReadyManifest(dir,key)) {
          return sendJson({ok:false},400);
        }
        const seen=state.readJson('receipts.json')??{};
        const id=key+'-'+event;
        if (!Object.hasOwn(seen,id)) {
          seen[id]=ctx.now();
          state.appendJsonl('ack.jsonl',{key,event,at:ctx.now()});
          state.writeJsonAtomic('receipts.json',Object.fromEntries(Object.entries(seen).slice(-500)));
        }
        return sendJson({ok:true});
      }
    });
  }
  return {generate:service?generate:undefined,tick,listen};
}
