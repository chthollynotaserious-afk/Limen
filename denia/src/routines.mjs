import fs from 'node:fs';
import {abortable} from './abortable.mjs';
import { DatabaseSync } from 'node:sqlite';
import { dataPath, STATE_DIR } from './paths.mjs';
import { detectSecret } from './diary-store.js';
import { createEmotionAShadow } from './emotion-a-shadow.js';
import { ownerQuietUntil, ownerBusyUntil, ownerPrivateWords } from './purpose-engine.js';
import { createHiddenChecker } from './recall/sealed.mjs';
import { safeText } from './sensitive.js';

const london = new Intl.DateTimeFormat('sv-SE',{ timeZone:'Europe/London',dateStyle:'short',timeStyle:'short' });
function clean(text) {
  if (!text?.trim() || detectSecret(text) || safeText(text)!==text) throw new Error('UNSAFE_GENERATION');
  return text.trim();
}

// Delivery requires both a configured transport and explicit owner consent for this session.
export function openRoutines({ owner, flags, getJob=()=>null, getPurpose, generate, judge, judgeName, judgeTimeoutMs=60000, history, snapshot,
  blocked, vetoed, preview, deliver, socialPaused=()=>false, now = Date.now }) {
  if (['diary','dream','social'].some(k=>flags[k]===true) && !generate) throw new Error('ROUTINE_MODEL_REQUIRED');
  if (flags.shadow===true && !judge) throw new Error('SHADOW_MODEL_REQUIRED');
  if (flags.shadow===true && (!Number.isInteger(judgeTimeoutMs) || judgeTimeoutMs<1000 || judgeTimeoutMs>300000)) {
    throw new Error('JUDGE_TIMEOUT_CONFIG');
  }
  const lifetime=new AbortController();
  const hidden=createHiddenChecker({ stateDir:STATE_DIR, dbPath:dataPath('state','memory-v2.sqlite'),memoryV2:true });
  const key='private:'+owner;
  const file=dataPath('routines.sqlite');
  const db=new DatabaseSync(file);
  fs.chmodSync(file,0o600);
  db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS runs(day TEXT, kind TEXT, state TEXT, draft TEXT, PRIMARY KEY(day,kind));`);
  const shadow=flags.shadow===true ? createEmotionAShadow({
    stateDir:STATE_DIR, now, isVetoed:vetoed, config:{ enabled:true,model:judgeName, timeoutMs:judgeTimeoutMs, maxCallsPerDay:24 },
    askModel:async (prompt,{signal})=>{
      const live=AbortSignal.any([signal,lifetime.signal]);
      const schema={type:'object',properties:{touched:{type:'boolean'},feeling:{type:'string',maxLength:8},reason:{type:'string'},
        mood:{type:'string'},carry:{type:'boolean'}},required:['touched','feeling'],additionalProperties:false};
      const text=await abortable(live,()=>judge([{role:'user',content:prompt}],{signal:live,maxTokens:300,json:true,schema}));
      const parsed=JSON.parse(clean(text));
      if (typeof parsed.touched!=='boolean' || (parsed.touched && !parsed.feeling?.trim())) throw new Error('BAD_SHADOW');
      return text;
    },
  }) : null;
  let stopped=false, active, runningKind, observing, consent=false, revision=0;
  function records(at) {
    hidden.refresh();
    if (hidden.unreadable()) throw new Error('HIDDEN_RULES_UNAVAILABLE');
    return history(at).filter(r=>r.conversationKey===key && r.ts<=at && r.ts>=at-86400000 && !hidden(r));
  }
  function eligible(at, rows) {
    const words=ownerPrivateWords(rows.map(r=>({...r,time:r.ts})));
    return !socialPaused() && !blocked() && !vetoed() && words.length && !ownerQuietUntil(words,at) &&
      !ownerBusyUntil(words,at) && at-rows.at(-1).ts>=3600000 && snapshot().activity!=='sleep';
  }
  function jobStatus(kind) {
    const job=getJob(kind);
    return {registered:!!job,enabled:!stopped && !!job && !job.signal.aborted && flags[kind]===true &&
      job.enabled?.()!==false,running:runningKind===kind};
  }
  async function run(requested,external) {
    if (stopped || blocked()) return;
    const at=now(), startRevision=revision;
    const [date,time]=london.format(at).split(' ');
    const dayFor=job=>job?.cycle?.(date,time)??date;
    const claimed=(day,kind)=>db.prepare('SELECT 1 FROM runs WHERE day=? AND kind=?').get(day,kind);
    const scheduled=()=>{
      for (const kind of ['diary','dream']) {
        const job=getJob(kind);
        if (flags[kind]===true && job?.due?.(time,at) && !claimed(dayFor(job),kind)) return kind;
      }
      return time>='14:00' && time<'19:00'?'social':'';
    };
    const kind=requested??scheduled();
    if (!kind || flags[kind]!==true) return;
    const job=getJob(kind);
    if (kind!=='social' && !jobStatus(kind).enabled) return;
    const day=dayFor(job);
    if (claimed(day,kind)) return;
    const rows=records(at);
    if (!rows.length || at-rows.at(-1).ts<(job?.busyWindowMs??600000) || (kind==='social' && !eligible(at,rows))) return;
    if (!db.prepare("INSERT OR IGNORE INTO runs VALUES (?,?,'started',NULL)").run(day,kind).changes) return;
    const finish=(state,draft=null)=>db.prepare('UPDATE runs SET state=?,draft=? WHERE day=? AND kind=?').run(state,draft,day,kind);
    runningKind=kind;
    const signal=AbortSignal.any([external,job?.signal,lifetime.signal].filter(Boolean));
    const complete=async(messages,options={})=>{
      signal.throwIfAborted();
      const body=clean(await abortable(signal,()=>generate(messages,{...options,signal,purpose:'background'})));
      signal.throwIfAborted();
      return body;
    };
    try {
      if (job) {
        const result=await job.run({day,at,owner,rows,generate:complete,signal,blocked});
        finish(result);
        if (result!=='private') return;
      } else {
        const planner=getPurpose?.();
        const policy=planner?.guidance();
        if (getPurpose && (!planner || !policy || policy.held)) {finish('suppressed');return;}
        const instruction='给主人拟一条简短自然的主动问候。只用自己的日常近况，不引用私聊或日记，不催促。不适合打扰时只返回 SKIP。';
        const body=await complete([{role:'system',content:instruction},{role:'user',content:JSON.stringify({life:snapshot(),category:policy?.category})}]);
        if (stopped || blocked()) { finish('cancelled'); return; }
        const end=now();
        const [endDay,clock]=london.format(end).split(' ');
        if ((getPurpose && (planner!==getPurpose() || planner.guidance()?.held)) ||
            revision!==startRevision || body==='SKIP' || body.length>240 || day!==endDay || clock<'14:00' || clock>='19:00' ||
            !eligible(end,records(end))) { finish('suppressed'); return; }
        if (consent && flags.ownerDelivery===true && deliver) {
          finish('claimed');
          try { await abortable(signal,()=>deliver(key,body)); }
          catch { finish('unknown'); return; }
          finish('confirmed');
        } else {
          finish('preview',body);
          if (preview) await abortable(signal,()=>preview(key,body));
        }
      }
      return kind;
    } catch {
      if (signal.aborted) { finish('cancelled'); return; }
      finish('failed');
      throw new Error('ROUTINE_FAILED');
    } finally { runningKind=undefined; }
  }
  return {
    jobStatus,
    shadowSummary:()=>shadow?.usageSummary()??null,
    async trigger(kind,external) {
      if (!['diary','dream'].includes(kind) || !jobStatus(kind).enabled) return {ok:false,code:'ROUTINE_DISABLED'};
      if (active || blocked() || external?.aborted) return {ok:false,code:'BUSY'};
      active=run(kind,external).finally(()=>{active=undefined;});
      return await active===kind?{ok:true,kind}:{ok:false,code:'NOT_DUE_OR_ALREADY_CLAIMED'};
    },
    tick() {
      if (!active && !stopped) active=run().finally(()=>{ active=undefined; });
      return active;
    },
    inbound() { revision++; },
    enable(value) {
      consent=value===true && flags.social===true && flags.ownerDelivery===true && typeof deliver==='function';
      revision++;
      return consent;
    },
    drafts:()=>db.prepare("SELECT day,draft FROM runs WHERE kind='social' AND state='preview' AND draft IS NOT NULL ORDER BY day DESC LIMIT 7").all(),
    async observe(text) {
      if (stopped || vetoed()) return;
      hidden.refresh();
      if (hidden.unreadable() || hidden.isTextHidden(text,key,now())) return;
      if (flags.dream && jobStatus('dream').enabled) getJob('dream')?.observe?.(text,now());
      if (!shadow||observing) return;
      observing=shadow.opportunity({convKey:key,experience:safeText(text)}).finally(()=>{ observing=undefined; });
      return observing;
    },
    status:()=>db.prepare('SELECT day,kind,state FROM runs ORDER BY day DESC LIMIT 12').all(),
    async close(forget=false) {
      stopped=true;
      lifetime.abort();
      await Promise.allSettled([active,observing]);
      if (forget) db.exec("UPDATE runs SET draft=NULL WHERE kind='social'");
      db.close();
    },
  };
}
