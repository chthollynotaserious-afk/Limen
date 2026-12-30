import {createHash} from 'node:crypto';
import {parseClockMinutes,normalizeCommunicationConfig} from './communication-config.js';
import {safeText} from '../../sensitive.js';

const ruleFile='communication-rules.json';
const allowed=new Set(['enabled','textFirst','explicitRequest','channels','voiceRatio','limits','dnd']);

const sections=['dnd','channels','limits','voiceRatio'];
function mergeRules(current,patch) {
  const next={...current,...patch,dryRun:true};
  for (const section of sections) {
    if (!Object.hasOwn(patch,section)) continue;
    const values=patch[section];
    if (!values || typeof values!=='object' || Array.isArray(values) ||
      Object.keys(values).some(key=>!Object.hasOwn(current[section],key))) return;
    next[section]={...current[section],...values};
  }
  const rules=normalizeCommunicationConfig(next);
  for (const [key,value] of Object.entries(patch)) {
    if (sections.includes(key)) {
      for (const [k,v] of Object.entries(value)) if (rules[key][k]!==v) return;
    } else if (rules[key]!==value) return;
  }
  if (rules.limits.minChars>rules.limits.maxChars || [rules.dnd.start,rules.dnd.end].some(v=>parseClockMinutes(v)===null)) return;
  return rules;
}

export function readRules(ctx,hasSynthesis=false) {
  // The local decision engine never gains delivery authority via stored rules.
  return normalizeCommunicationConfig({enabled:ctx.config.replyMode==='rules',...ctx.state.readJson(ruleFile),
    dryRun:true,tts:{enabled:hasSynthesis,provider:hasSynthesis?'mock':'none'}});
}

export function localControls(ports,ctx,communication) {
  const canSpeak=ctx.config.voiceDelivery===true && typeof ports.synthesize==='function' &&
    typeof ports.sendRecording==='function';
  // Only reply attempts count towards the automatic quota. Administrative
  // previews and dry runs cannot affect it. No content or target IDs on disk.
  const scope=createHash('sha256').update(String(ports.getAccountScope?.()??'local')).digest('hex').slice(0,24);
  const file='policy-'+scope+'.json';
  const history=()=>ctx.state.readJson(file)??{decisions:[],voiceAt:[]};
  const evaluate=input=>communication.decide({...input,history:history()});
  const remember=spoken=>{
    const data=history(),at=ctx.now();
    data.decisions=[...data.decisions,{at,modality:spoken?'QQ_VOICE':'TEXT'}].slice(-100);
    if (spoken) data.voiceAt=[...data.voiceAt,at].filter(t=>at-t<3600000).slice(-30);
    ctx.state.writeJsonAtomic(file,data);
  };
  async function speak(text,signal) {
    const content=text.trim();
    if (!canSpeak) return {ok:false,code:'VOICE_NOT_CONFIGURED'};
    if (!content || content.length>120 || safeText(content)!==content) return {ok:false,code:'INVALID_SPEECH'};
    signal.throwIfAborted();
    const buffer=await ports.synthesize({text:content,signal});
    signal.throwIfAborted();
    if (!Buffer.isBuffer(buffer) || !buffer.length) return {ok:false,code:'INVALID_RECORDING'};
    await ports.sendRecording(buffer);
    return {ok:true};
  }
  const consoleHandlers={
    rulesGet:({sendJson})=>sendJson({ok:true,rules:communication.getConfig(),
      mode:ctx.config.replyMode,voiceDelivery:canSpeak,attempts:history().voiceAt.filter(t=>ctx.now()-t<3600000).length}),
    async rulesPost({sendJson,readBody}) {
      const patch=await readBody();
      if (!patch || typeof patch!=='object' || Array.isArray(patch) ||
          Object.keys(patch).some(k=>!allowed.has(k)) || !communication.setConfig) {
        return sendJson({ok:false,code:'INVALID_RULES'},400);
      }
      const next=mergeRules(communication.getConfig(),patch);
      if (!next) return sendJson({ok:false,code:'INVALID_RULES'},400);
      ctx.state.writeJsonAtomic(ruleFile,next);
      communication.setConfig(next);
      sendJson({ok:true,rules:next});
    },
    ttsCheck:({sendJson})=>sendJson({
      ok:true,voiceDelivery:canSpeak,simulation:communication.status().tts,
    }),
    voiceList:({sendJson})=>sendJson({ok:true,providers:communication.status().tts?.providers??[],
      voiceDelivery:canSpeak}),
    async voiceSend({sendJson,readBody}) {
      const body=await readBody();
      if (body?.dryRun!==true || body.real===true) return sendJson({ok:false,code:'PREVIEW_ONLY'},403);
      if (typeof body.text!=='string' || !body.text.trim() || body.text.length>120) {
        return sendJson({ok:false,code:'INVALID_SPEECH'},400);
      }
      const decision=communication.decide({text:body.text,explicitVoice:true,isOwner:true,channel:'qq'});
      sendJson({ok:true,dryRun:true,decision});
    },
    packsDispatch({req,url,sendJson}) {
      if (req.method==='GET' && url.pathname==='/api/voice/packs') {
        return sendJson({ok:true,packs:[],managementAvailable:false});
      }
      return sendJson({ok:false,code:'VOICE_PACK_ADAPTER_REQUIRED'},501);
    },
  };
  return {canSpeak,speak,replyPolicy:{evaluate,remember},consoleHandlers:{...consoleHandlers,...ports.consoleHandlers}};
}
