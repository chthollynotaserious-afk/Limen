import {roomAdmin} from './room-admin.mjs';
import fs from 'node:fs';
import {localMaintenance} from './maintenance.mjs';
import {listenPrivate} from './local-http.mjs';
import {operation} from './operations.mjs';
import {inspectPermissions} from '../runtime/access.mjs';
import {readJsonBody} from '../io/body.mjs';
import {inlineChat,picture,recording} from './phone.mjs';
import {safeText} from '../sensitive.js';
import {settingsStore} from '../runtime/settings.mjs';

const assets=product=>Object.fromEntries([
  ['/','index.html','text/html'],['/app.js','client.mjs','text/javascript'],['/style.css','style.css','text/css'],
  ['/access.mjs','access.mjs','text/javascript'],
  ['/stickers.mjs','stickers.mjs','text/javascript'],
  ['/messaging.mjs','messaging.mjs','text/javascript'],
  ['/records.mjs','records.mjs','text/javascript'],
  ['/desktop.mjs','desktop.mjs','text/javascript'],
  ['/files.mjs','files.mjs','text/javascript'],
  ['/conversation.mjs','conversation.mjs','text/javascript'],
  ['/communication.mjs','communication.mjs','text/javascript'],
  ['/microphone.mjs','microphone.mjs','text/javascript'],['/pcm-worklet.mjs','pcm-worklet.mjs','text/javascript'],
].map(([key,file,type])=>{
  const body=fs.readFileSync(new URL('../ui/'+file,import.meta.url));
  return [key,{type,body:key==='/'?Buffer.from(body.toString().replaceAll('{{product}}',product)):body}];
}));
const paths=new Map(Object.entries({
  '/manage/security':'security','/manage/harden':'harden','/manage/overview':'overview','/manage/view':'view','/manage/change':'change',
  '/manage/settings':'settings','/manage/command':'command','/manage/chat':'chat',
  '/manage/media':'media','/manage/video':'video','/manage/voice':'voice','/manage/diary':'diary','/manage/configure':'configure',
}));
const scrub=object=>JSON.parse(JSON.stringify(object,(key,value)=>{
  if (/^(?:token|password|secret|cookie|authorization|credentials|apiKey|configPath|filePath|credentialsPath)$/i.test(key))
    return undefined;
  return typeof value==='string' && !/^(?:audio|bytes)$/.test(key)?safeText(value):value;
}));
const errors={
  MAINTENANCE_BUSY:409,CONFIRM_REQUIRED:428,UNKNOWN_COMMAND:404,UNKNOWN_OPERATION:404,UNKNOWN_VIEW:404,
  COMMAND_UNAVAILABLE:409,CHAT_UNAVAILABLE:503,SETTINGS_STALE:409,SETTINGS_CONFLICT:409,SETTINGS_DISABLED:403,
  SETTINGS_DENIED:403,SETTINGS_PLUGIN:400,SETTINGS_FILE:400,UPDATE_REJECTED:409,DUPLICATE_EVENT:409,DIARY_DISABLED:404,
  BAD_REQUEST:400,INLINE_DENIED:403,TURN_REJECTED:429,MODEL_COOLDOWN:503,MODEL_BUDGET:429,MODEL_UNAVAILABLE:503,
  VOICE_TIMEOUT:504,CANCELLED:409,NO_SPEECH:422,MEDIA_UNAVAILABLE:404,BAD_MEDIA:400,BAD_AUDIO:400,
};
export function listenAdmin(core,config,service) {
  const settings=settingsStore(config,core.owner.restrict);
  const {owner,reads}=core;
  const role=owner.view('role');
  const isolatedRole=role.isolated?role.active:undefined;
  const reopen=config.adminMaintenance===true?service?.reopen:null;
  const maintenance=localMaintenance(owner,settings,reopen);
  const overview=()=>({
    isolatedRole,
    version:reads['/api/socialV2/owner/version']().version,
    activity:owner.view('activity'),alerts:owner.view('notices').filter(r=>!r.muted&&!r.seen).length,
    health:owner.view('health'),profile:reads['/api/socialV2/state'](),
    speech:!!(core.host.getStatusHook('voice')?.audioCalls && core.host.getStatusHook('perception')?.speech),
    status:owner.view('status'),sessions:owner.view('sessions'),
    models:reads['/api/providers/status'](),routines:reads['/api/standalone/routines'](),
    surfaces:Object.fromEntries(['app','tools','console','admin'].map(k=>[k,config[k+'Port']!==undefined])),
    authorized:Object.entries(config.plugins??{}).filter(([,cfg])=>cfg.enabled===true).map(([id])=>id),
    drafts:reads['/api/standalone/social-drafts'](),
  });
  const mutations=new Set(['change','configure','harden']);
  const notifications=new Map([['/api/notice/timeout','timeout'],['/api/notify/owner','notify'],
    ['/api/socialV2/limit-mute','mute'],['/api/memory-card/notify','capacity']]);
  async function handle(name,body,signal) {
    if (mutations.has(name) && body.confirm!==true) throw Error('CONFIRM_REQUIRED');
    switch (name) {
      case 'overview':return overview();
      case 'view':return owner.view(body.name,body.params);
      case 'change':return owner.change(body.name,body.params,signal);
      case 'security':return inspectPermissions(config);
      case 'harden':return inspectPermissions(config,true);
      case 'settings':return {...settings.inspect(),maintenance:!!reopen};
      case 'configure':return settings.update(body);
      case 'diary':return owner.diary(body);
      case 'command':return owner.command(body.text,{signal,source:'web',confirm:body.confirm,requestId:body.requestId});
      case 'chat':return inlineChat(core,body,signal,'web');
      case 'voice':return core.audio(body,{signal,surface:'web'});
      case 'video': {
        const {image,...record}=await owner.video(body,signal);
        return image?{...record,bytes:image.toString('base64')}:record;
      }
      case 'media': {
        const input=body.audio?recording(body.audio):picture(body.image);
        const result=await owner.perceive([input],signal);
        if (!result || result.failed) throw Error('MEDIA_UNAVAILABLE');
        return result;
      }
    }
  }
  return listenPrivate({port:service?.adminPort??config.adminPort,token:process.env.DENIA_ADMIN_TOKEN,kind:'ADMIN',assets:assets(isolatedRole?'Limen':'Denia')},
    async({req,res,signal,sendJson})=>{
      const method=req.method,route=req.url;
      if (!['GET','POST'].includes(method)) return sendJson({ok:false},405);
      const named=paths.get(route),isApi=route.startsWith('/api/');
      if (!named && !isApi) return sendJson({ok:false},404);
      if (named && method!=='POST' && !['overview','settings','security'].includes(named)) return sendJson({ok:false},405);
      let body={};
      if (method==='POST') {
        try {body=await readJsonBody(req,['voice','media','chat'].includes(named)?5242880:named==='change'?3000000:65536);}
        catch (err) {return sendJson({ok:false,code:'BAD_BODY'},err.message==='BODY_LIMIT'?413:400);}
      }
      try {
        if (isApi) {
          if (maintenance(route,method,body,res,sendJson)) return;
          if (method==='GET' && Object.hasOwn(reads,route)) return sendJson({ok:true,data:scrub(reads[route]())});
          if (method==='POST' && body.confirm!==true) throw Error('CONFIRM_REQUIRED');
          if (method==='GET' && route==='/api/socialV2/claude-wake/status')
            return sendJson({ok:true,data:scrub(owner.view('worker'))});
          if (method==='POST' && ['/api/socialV2/claude-wake/stop','/api/socialV2/claude-wake/resume'].includes(route)) {
            if (Object.keys(body).some(k=>k!=='confirm')) throw Error('BAD_REQUEST');
            const action=route.endsWith('/stop')?'stop':'resume';
            const {reply}=await owner.command('/worker '+action,{confirm:true,signal,source:'web'});
            return sendJson({ok:true,reply:safeText(reply),paused:owner.view('worker').paused});
          }
          const roomResult=await roomAdmin(owner,route,method,body,signal);
          if (roomResult) return sendJson({ok:true,...scrub(roomResult)});
          if (method==='POST' && route==='/api/social/flush') {
            const {confirm,key,...extra}=body;
            if (Object.keys(extra).length || key!==undefined && (typeof key!=='string'||
                !owner.view('rooms').some(room=>room.key===key))) throw Error('BAD_REQUEST');
            const {reply}=await owner.command('/social flush'+(key?' '+key:''),{confirm,signal,source:'web'});
            return sendJson({ok:true,data:{reply}});
          }
          if (route==='/api/socialV2/activity') {
            if (method==='GET') return sendJson({ok:true,...owner.view('activity')});
            const params=body.params??body;
            if (!params || typeof params!=='object'||typeof params.paused!=='boolean'||
                Object.keys(body).some(k=>!['confirm',body.params?'params':'paused'].includes(k))||
                body.params&&Object.keys(body.params).some(k=>k!=='paused')) throw Error('BAD_REQUEST');
            return sendJson({ok:true,...owner.setActivity(params.paused,signal)});
          }
          if (method==='GET' && route.split('?')[0]==='/api/socialV2/dua/status') {
            const q=new URL(route,'http://127.0.0.1').searchParams;
            const data=owner.view('updates',{query:q.get('query')??'',status:q.get('status')??'all',includeSummary:q.get('summary')==='1',
              ...(q.has('limit')?{limit:Number(q.get('limit'))}:{})});
            return sendJson({ok:true,...scrub(data)});
          }
          if (method==='GET' && route.split('?')[0]==='/api/memory/cross-events') {
            const q=new URL(route,'http://127.0.0.1').searchParams;
            const filters={limit:q.has('limit')?Number(q.get('limit')):50,source:q.get('source')??undefined,query:q.get('query')??''};
            return sendJson({ok:true,items:scrub(owner.view('cross-events',filters))});
          }
          if (method==='GET' && route==='/api/socialV2/capture/prompt')
            return sendJson({ok:true,data:scrub(owner.view('capture'))});
          if (method==='POST' && route==='/api/socialV2/capture/inbound') {
            const {confirm,...params}=body;
            return sendJson({ok:true,data:scrub(await owner.change('capture',params.params??params,signal))});
          }
          if (method==='POST' && route==='/api/greeting/test') {
            const args=body.params??{};
            if (Object.keys(body).some(k=>!['confirm','params'].includes(k)) || !args || typeof args!=='object' ||
                Array.isArray(args) || Object.keys(args).some(k=>k!=='code') ||
                ('code' in args && (typeof args.code!=='string' || !/^[a-f0-9]{16}$/.test(args.code)))) throw Error('BAD_REQUEST');
            const action=args.code?'test-send '+args.code:'test';
            const {reply}=await owner.command('/room morning '+action,{signal,source:'web',confirm:true});
            return sendJson({ok:true,data:{reply:safeText(reply),accepted:reply==='早安问候已由通道受理。'}});
          }
          if (method==='POST' && notifications.has(route)) {
            const params=body.params??body;
            const action=notifications.get(route);
            const data=await owner.change('notice',{...params,action},signal);
            return sendJson({ok:true,data:scrub(data)});
          }
          if (method==='POST' && ['/api/tokens/reset','/api/socialV2/tool-log/clear'].includes(route)) {
            const action=route==='/api/tokens/reset'?'reset-usage':'clear-tools';
            return sendJson({ok:true,data:await owner.change(action,{},signal)});
          }
          const result=await operation(core,method,route,body.params??{},signal);
          return sendJson(scrub(result.data),result.status);
        }
        const data=await handle(named,body,signal);
        if (named==='voice' && data.audio) {
          const {audio,...rest}=data;
          return sendJson({ok:true,data:{...scrub(rest),audio}});
        }
        return sendJson({ok:true,data:scrub(data)});
      } catch(error) {
        const code=Object.hasOwn(errors,error?.message)?error.message:'ADMIN_OPERATION_FAILED';
        return sendJson({ok:false,code},errors[code]??500);
      }
    });
}
