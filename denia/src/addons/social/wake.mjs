import {absoluteTime} from '../../io/calendar.mjs';
import {wakePatch} from '../../io/room-wake.mjs';
import {validate} from '../../io/tool-schema.mjs';

export function wakeState(data,now) {
  const current=data.wake??{};
  const asleep=current.mode==='diving' && (current.infinite || current.until>now);
  return {...current,mode:asleep?'diving':'active',batchWindowMs:current.batchWindowMs??0,
    triggers:current.triggers??{}};
}
export function acknowledge(data,throughSeq=data.seq??0) {
  if (!Number.isSafeInteger(throughSeq)||throughSeq<0||throughSeq>(data.seq??0)) return false;
  if (throughSeq<(data.readThrough??0)) return true;
  if (throughSeq && !data.messages.some(row=>row.seq===throughSeq)) return false;
  data.readThrough=throughSeq;
  data.unread=Math.min(data.unread,data.messages.filter(row=>!row.isSelf&&row.seq>throughSeq).length);
  return true;
}
export function setWake(data,input,now) {
  const bad='未更改唤醒配置。请检查模式、时间、触发条件和已读序号。';
  let patch;
  try {
    patch=['active','diving'].includes(input)?{config:{mode:input}}:JSON.parse(input);
    if (!patch?.config) patch={config:patch};
  } catch {return bad;}
  if (!validate(wakePatch,patch)) return bad;
  const {config:cfg,throughSeq}=patch;
  if (!Object.keys(cfg).length || cfg.batchWindowMs&&cfg.batchWindowMs<1000 ||
      cfg.sleepMs!==undefined && cfg.sleepUntil!==undefined) return bad;
  const current=wakeState(data,now);
  const scheduled=cfg.sleepUntil!==undefined||cfg.sleepMs!==undefined;
  const mode=cfg.mode??(scheduled||cfg.infinite!==undefined?'diving':current.mode);
  if (mode==='active'&&(scheduled||cfg.infinite===true)||cfg.infinite===true&&scheduled) return bad;
  let until;
  if (mode==='diving') {
    const infinite=cfg.infinite??(!scheduled && (current.mode!=='diving'||current.infinite));
    if (!infinite) {
      until=cfg.sleepUntil!==undefined?absoluteTime(cfg.sleepUntil):
        cfg.sleepMs!==undefined?now+cfg.sleepMs:current.until;
      if (!(until>now&&until<=now+366*86400000)) return bad;
    }
  }
  if (throughSeq!==undefined && !acknowledge(data,throughSeq)) return bad;
  data.wake={mode,infinite:mode==='diving'&&!until,until,
    triggers:{...current.triggers,...(mode!==current.mode?{anyMessage:undefined}:{}),...cfg.triggers},batchWindowMs:cfg.batchWindowMs??current.batchWindowMs};
  return mode==='active'?'已恢复活跃。':'已进入潜水模式。'+(until?'截止 '+new Date(until).toISOString():'由所选条件触发。');
}

export function shouldWake(data,input,now,roll) {
  const state=wakeState(data,now);
  const t=state.triggers;
  if (input.poke) return t.poke===true;
  if (state.mode==='active' ? (data.wake?.mode==='diving'||t.anyMessage!==false) : t.anyMessage===true) return true;
  if (t.atMention!==false && (input.realAt || (input.replyTo&&data.messages.some(
    m=>m.isSelf && m.external===input.replyTo)))) return true;
  if (t.nameMention&&input.nameMention) return true;
  if (t.speakerIds?.includes(input.userId)) return true;
  const body=[...(input.batch??[]),input.text].join('\n').toLowerCase();
  if (t.keywords?.some(key=>body.includes(key.toLowerCase()))) return true;
  if (t.question && /[?？]|[吗呢嘛么][。！!~～]*$|怎么|为什么|有没有|能不能|请问|是否/.test(body)) return true;
  return roll<(t.probability??0);
}
