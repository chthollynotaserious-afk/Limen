import {guestShares} from './model-shares.mjs';
import {preferredRoutes} from './model-preferences.mjs';
import {localModel} from '../model.mjs';
import {abortable} from '../abortable.mjs';

const purposes=['owner','guest','background','voice','tools','web','desktop','shadow','phone','worker','agent','polish'];
const name=id=>typeof id==='string' && /^[a-z][a-z0-9_-]{0,39}$/.test(id);
function bounded(value,min,max) {
  if (!Number.isInteger(value) || value<min || value>max) throw Error('MODEL_ROUTING_CONFIG');
  return value;
}

// Reserve capacity before dispatch. An interrupted process leaves its estimate
// charged for this UTC day. Only the provider's completed receipt can reduce it.
export function usageLedger(db,scope='') {
  // Limits belong to the installation, usage details to one owner.
  db.exec(`CREATE TABLE IF NOT EXISTS inference_accounts (scope TEXT NOT NULL,
    day TEXT NOT NULL,provider TEXT NOT NULL,purpose TEXT NOT NULL,requests INTEGER DEFAULT 0,
    successes INTEGER DEFAULT 0,failures INTEGER DEFAULT 0,reserved INTEGER DEFAULT 0,
    tokens INTEGER DEFAULT 0,elapsed INTEGER DEFAULT 0,
    PRIMARY KEY(scope,day,provider,purpose)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS inference_requests (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,day TEXT NOT NULL,provider TEXT NOT NULL,
      purpose TEXT NOT NULL,status TEXT NOT NULL,tokens INTEGER NOT NULL,elapsed INTEGER NOT NULL DEFAULT 0,
      estimated INTEGER NOT NULL DEFAULT 1,inputTokens INTEGER,outputTokens INTEGER,scope TEXT NOT NULL DEFAULT '');
    CREATE INDEX IF NOT EXISTS account_day ON inference_accounts(day);`);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA table_info(inference_requests)').all().some(c=>c.name==='scope'))
      db.exec("ALTER TABLE inference_requests ADD COLUMN scope TEXT NOT NULL DEFAULT ''");
    // Preserve earlier, unattributed charges without exposing receipts.
    if (db.prepare('PRAGMA table_info(inference_usage)').all().length)
      db.exec("INSERT INTO inference_accounts SELECT '',* FROM inference_usage; DROP TABLE inference_usage;");
    db.exec(`CREATE INDEX IF NOT EXISTS account_requests ON inference_requests(scope,seq);
      CREATE INDEX IF NOT EXISTS account_request_day ON inference_requests(scope,day);
      UPDATE inference_requests SET status='interrupted' WHERE status='pending'; COMMIT;`);
  } catch (error) {db.exec('ROLLBACK');throw error;}
  const fields='seq,at,day,provider,purpose,status,tokens,elapsed,estimated,inputTokens,outputTokens';
  const snapshot=day=>db.prepare(`SELECT day,provider,purpose,requests,successes,failures,reserved,tokens,elapsed
    FROM inference_accounts WHERE scope=? AND day=? ORDER BY provider,purpose`).all(scope,day);
  const reserve=db.prepare(`INSERT INTO inference_accounts(scope,day,provider,purpose,requests,reserved) VALUES(?,?,?,?,1,?)
    ON CONFLICT(scope,day,provider,purpose) DO UPDATE SET requests=requests+1,reserved=reserved+excluded.reserved`);
  const settle=db.prepare(`UPDATE inference_accounts SET successes=successes+?,failures=failures+?,
    tokens=tokens+?,reserved=reserved-?,elapsed=elapsed+? WHERE scope=? AND day=? AND provider=? AND purpose=?`);
  const append=db.prepare(`INSERT INTO inference_requests(scope,at,day,provider,purpose,status,tokens)
    VALUES (?,?,?,?,?,'pending',?)`);
  const update=db.prepare(`UPDATE inference_requests SET status=?,tokens=?,elapsed=?,estimated=?,inputTokens=?,outputTokens=?
    WHERE seq=?`);
  const aggregate=`COUNT(*) requests,COALESCE(SUM(tokens),0) tokens,COALESCE(SUM(elapsed),0) elapsed,
    COALESCE(SUM(estimated),0) estimated,COALESCE(SUM(status='success'),0) successes,
    COALESCE(SUM(status='failure'),0) failures,COALESCE(SUM(status IN ('pending','interrupted')),0) pending`;
  function report(kind,{day=new Date().toISOString().slice(0,10),limit=60}={}) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isInteger(limit)||limit<1||limit>500) throw Error('BAD_REQUEST');
    switch (kind) {
      case 'daily':return db.prepare(`SELECT provider,purpose,${aggregate} FROM inference_requests
        WHERE scope=? AND day=? GROUP BY provider,purpose ORDER BY provider,purpose`).all(scope,day);
      case 'series':return db.prepare(`SELECT day,${aggregate} FROM inference_requests
        WHERE scope=? AND day<=? GROUP BY day ORDER BY day DESC LIMIT ?`).all(scope,day,limit).reverse();
      case 'recent':return db.prepare(`SELECT ${fields} FROM inference_requests WHERE scope=? ORDER BY seq DESC LIMIT ?`).all(scope,limit);
      case 'turns':return db.prepare(`SELECT ${fields} FROM inference_requests WHERE scope=? AND day=? ORDER BY seq DESC LIMIT ?`).all(scope,day,limit);
      case 'summary':return {day,...db.prepare(`SELECT ${aggregate} FROM inference_requests WHERE scope=? AND day=?`).get(scope,day),
        budget:snapshot(day),historyLimit:20000};
      default:throw Error('BAD_REQUEST');
    }
  }
  return {snapshot,report,reset:()=>db.prepare("DELETE FROM inference_requests WHERE scope=? AND status!='pending'").run(scope).changes,
    begin(day,id,purpose,estimate,globalLimit,providerLimit,calls,at=Date.now()) {
    let seq;
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows=db.prepare('SELECT provider,tokens,reserved,requests FROM inference_accounts WHERE day=?').all(day);
      const total=rows=>rows.reduce((n,x)=>n+x.tokens+x.reserved,0);
      const own=rows.filter(x=>x.provider===id);
      if (total(rows)+estimate>globalLimit || total(own)+estimate>providerLimit ||
          own.reduce((n,x)=>n+x.requests,0)>=calls) throw Error('MODEL_BUDGET');
      reserve.run(scope,day,id,purpose,estimate);
      seq=append.run(scope,at,day,id,purpose,estimate).lastInsertRowid;
      if (seq%100===1) db.prepare("DELETE FROM inference_requests WHERE seq<=? AND status!='pending'").run(seq-19900);
      db.exec('COMMIT');
    } catch (err) {db.exec('ROLLBACK');throw err;}
    let closed=false;
    return (ok,tokens,ms,receipt)=>{
      if (closed) return;
      closed=true;
      const count=n=>Number.isSafeInteger(n)&&n>=0?n:null;
      db.exec('BEGIN IMMEDIATE');
      try {
        settle.run(+ok,+!ok,tokens,estimate,ms,scope,day,id,purpose);
        update.run(ok?'success':'failure',tokens,ms,+!receipt,count(receipt?.prompt_tokens),count(receipt?.completion_tokens),seq);
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK');throw err; }
    };
  }};
}

export function modelRouter(settings,ledger,{managed,preferences,permitsGuest,managedIdentity,log=()=>{},now=Date.now}={}) {
  if (!settings || !Array.isArray(settings.providers) || settings.providers.length>12 ||
      !settings.routes || typeof settings.routes!=='object' || Array.isArray(settings.routes)) throw Error('MODEL_ROUTING_CONFIG');
  const entries=new Map();
  const unlimited=Number.MAX_SAFE_INTEGER;
  function add(spec,run) {
    if (!name(spec.id) || entries.has(spec.id)) throw Error('MODEL_PROVIDER_ID');
    const daily=bounded(spec.dailyTokens??unlimited,0,unlimited);
    const calls=bounded(spec.dailyCalls??unlimited,0,unlimited);
    const cap=bounded(spec.maxTokens??1024,1,32768);
    entries.set(spec.id,{run,daily,calls,cap,failures:0,retryAt:0,pending:0});
  }
  if (managed) add({id:'managed',maxTokens:managed.maxTokens},managed.chat);
  for (const spec of settings.providers) {
    if (!spec?.endpoint) throw Error('MODEL_PROVIDER_CONFIG');
    add(spec,localModel(spec));
  }
  const routes=structuredClone(settings.routes);
  for (const [purpose,ids] of Object.entries(routes)) {
    if (!purposes.includes(purpose) || !Array.isArray(ids) || !ids.length || new Set(ids).size!==ids.length ||
        !ids.every(id=>entries.has(id))) throw Error('MODEL_ROUTE');
  }
  if (!routes.owner) throw Error('MODEL_OWNER_REQUIRED');
  const shares=guestShares(settings,preferences?.shares,permitsGuest,managedIdentity);
  const choices=preferredRoutes(routes,settings,preferences);
  const limit=bounded(settings.dailyTokens??unlimited,0,unlimited);
  const window=bounded(settings.cooldownMs??60000,0,3600000);
  const threshold=bounded(settings.failuresBeforeCooldown??2,1,50);
  const deadline=bounded(settings.deadlineMs??300000,1000,900000);
  const daily=()=>new Date(now()).toISOString().slice(0,10);
  const cost=text=>Buffer.byteLength(text,'utf8');
  async function chat(messages,options={}) {
    const purpose=options.purpose??'owner';
    if (!purposes.includes(purpose)) throw Error('MODEL_UNKNOWN_ROUTE');
    options.signal?.throwIfAborted();
    const mix=purpose==='guest'?shares.order(options.guestKey):undefined;
    const order=mix??routes[purpose]??routes.owner;
    const timeout=AbortSignal.timeout(deadline);
    const live=options.signal?AbortSignal.any([timeout,options.signal]):timeout;
    const input=cost(JSON.stringify(messages))+32;
    let last;
    for (const id of order) {
      live.throwIfAborted();
      const p=entries.get(id);
      const maxTokens=Math.min(p.cap,options.maxTokens??p.cap);
      bounded(maxTokens,1,32768);
      if (p.retryAt>now()) {last??=Error('MODEL_COOLDOWN');continue;}
      let settle;
      try {settle=ledger.begin(daily(),id,purpose,input+maxTokens,limit,p.daily,p.calls,now());}
      catch (err) {if (err.message!=='MODEL_BUDGET') throw err;log('MODEL_BUDGET');last=err;continue;}
      const at=now();
      let tokens,receipt;
      ++p.pending;
      try {
        const result=await abortable(live,()=>p.run(messages,{...options,signal:live,maxTokens,reasoningEffort:choices.effortFor(routes[purpose]?purpose:'owner',id),
          onUsage:(count,info)=>{if (Number.isSafeInteger(count) && count>0) {tokens=count;receipt=info??{};}}}));
        live.throwIfAborted();
        settle(true,tokens??input+cost(result),Math.max(0,now()-at),receipt);
        p.retryAt=0;p.failures=0;
        return result;
      } catch (err) {
        settle(false,tokens??input+maxTokens,Math.max(0,now()-at),receipt);
        if (!options.signal?.aborted) log(timeout.aborted||err.name==='TimeoutError'?'MODEL_TIMEOUT':'MODEL_UNAVAILABLE');
        live.throwIfAborted();
        if (++p.failures>=threshold) p.retryAt=now()+window;
        last=err;
      } finally {--p.pending;}
    }
    if (last?.message==='MODEL_COOLDOWN') log('MODEL_COOLDOWN');
    throw last??Error('MODEL_UNAVAILABLE');
  }
  return {chat,shares,prefer:choices.prefer,pin:choices.pin,follow:choices.follow,shadow:routes.shadow?((m,o)=>chat(m,{...o,purpose:'shadow'})):null,
    status:()=>({routes:structuredClone(routes),pins:choices.status(),day:daily(),dailyTokens:limit===unlimited?null:limit,
      providers:[...entries].map(([id,p])=>({id,efforts:[...choices.efforts(id)],pending:p.pending,failures:p.failures,retryAt:p.retryAt||null})),
      usage:ledger.snapshot(daily()),managed:managed?.status()})};
}
