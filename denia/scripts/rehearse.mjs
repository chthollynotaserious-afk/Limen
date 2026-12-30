// Run only against a completed private snapshot. Input via stdin: {owner,self}.
// No channel, real model, background tasks or dispatchers are started.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { prepare, restore, inspectDb } from './migration.mjs';

process.umask(0o077);
const summary = { stage:'input' };
function requireCheck(value) {
  if (!value) throw new Error('CHECK_FAILED');
}
async function rehearse(root) {
  const snapshot = fs.realpathSync(process.argv[2]);
  const { owner, self } = JSON.parse(fs.readFileSync(0,'utf8'));
  requireCheck([owner,self].every(n=>/^[1-9]\d{4,15}$/.test(String(n))) && String(owner)!==String(self));
  const home = path.join(root,'work');
  process.env.DENIA_HOME = home;
  process.env.HOME = process.env.USERPROFILE = root;
  net.Socket.prototype.connect = () => { throw new Error('OFFLINE'); };
  globalThis.fetch = async (_,opts) => {
    const { messages } = JSON.parse(opts.body);
    requireCheck(messages[0].role==='system' && messages[0].content.length);
    return { ok:true, json:async()=>({choices:[{message:{content:'隔离副本确认。'}}]}) };
  };
  summary.stage='prepare';
  const archive = prepare(snapshot,home);
  const { createDenia } = await import('../src/core.mjs');
  const plugins = Object.fromEntries(fs.readdirSync(new URL('../src/plugins/',import.meta.url))
    .map(id=>[id,{enabled:true}]));
  const { openEvolution } = await import('../src/evolution.mjs');
  const { openLife } = await import('../src/life.mjs');
  summary.stage='turn';
  const replies=[];
  const core = await createDenia({ continuity:true,evolution:true,plugins,onebot:{owner,self},
    background:true,pluginCommands:true,pluginControl:true,
    model:{endpoint:'http://127.0.0.1:1',name:'offline'} }, async(_,message)=>{ replies.push(message); });
  try {
    summary.plugins = core.host.status().activeCount;
    await core.receive('你真棒，我特别喜欢蓝色帆船和绿色灯塔','fixture-1');
    await core.receive('重复事件','fixture-1');
    await core.receive('/consolidate','fixture-2');
    await core.receive('/prefer 演练纸张 淡黄','fixture-3');
    await core.receive('/prefer 演练纸张 淡蓝','fixture-4');
    await core.receive('/why 演练纸张','fixture-5');
    requireCheck(replies.length===5 && replies.at(-1)==='淡黄 → 淡蓝' && summary.plugins===13 && core.reads['/api/socialV2/state']().emotion);
    await core.receive('/plugin restart voice','fixture-6');
    requireCheck(replies.at(-1)==='voice active');
    summary.integrated=true;
  } finally { await core.close(); }
  summary.stage='owner-only';
  const desktop=await createDenia({continuity:true,evolution:true,ownerBinding:{owner,self}},
    async()=>{throw Error('NO_CHANNEL');},undefined,{chat:async()=> '本地回复'});
  try {
    const timeline=desktop.reads['/api/standalone/timeline']();
    requireCheck(timeline.some(t=>t.question.includes('蓝色帆船')));
    requireCheck(await desktop.respond('跨端演练',{surface:'desktop',requestId:'desktop-check'})==='本地回复');
    summary.unplugged=true;
  } finally {await desktop.close();}
  summary.stage='restart';
  const memory = openEvolution({stateDir:path.join(home,'state'),owner:String(owner),self:String(self)});
  try {
    const found = memory.lookup('private:'+owner,'蓝色帆船');
    requireCheck(found.memory.includes('帆船') && found.association.includes('帆船'));
    requireCheck(memory.consolidate('private:'+owner)===null);
    summary.recall=true;
  } finally { memory.close(); }
  summary.stage='clock';
  const db = new DatabaseSync(path.join(home,'life.sqlite'),{readOnly:true});
  try {
    const last=()=>Date.parse(db.prepare('SELECT last_reconciled_at t FROM life_state').get().t);
    const target=last()+90*60000;
    const world=await openLife({evolve:true,schedule:false,now:()=>target});
    try {
      const signature=()=>JSON.stringify(['virtual_wallet','virtual_transactions','life_state','share_queue','life_events']
        .map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY rowid').all()));
      const first=signature();
      world.tick();
      requireCheck(last()===target && first===signature());
      summary.replaySafe=true;
    } finally { await world.close(); }
    db.prepare('ATTACH DATABASE ? AS original').run(path.join(archive,'original','life.sqlite'));
    for (const name of ['share_queue','virtual_transactions']) {
      requireCheck(!db.prepare('SELECT * FROM original.'+name+' EXCEPT SELECT * FROM main.'+name+' LIMIT 1').get());
    }
  } finally { db.close(); }
  summary.stage='routines';
  const {nightTasks}=await import('../src/plugins/diary-dream/night.mjs');
  const jobs=nightTasks();
  const {openRoutines}=await import('../src/routines.mjs');
  const {openStore}=await import('../src/store.mjs');
  const store=openStore();
  const recent=store.recent('qq:'+self+':private:'+owner,String(owner),Date.now());
  store.close();
  requireCheck(recent.length>=2);
  const futureDay=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
  let clock=Date.parse(futureDay+'T14:30:00Z');
  const generated=['今天画画了吗？',JSON.stringify({notes:recent.filter(r=>!r.isSelf).slice(-8).map(r=>r.text)}),'梦见一片海。','{"candidates":[]}'];
  let drafts=0;
  const engine=openRoutines({ getJob:k=>jobs.get(k), owner:String(owner),flags:{social:true,diary:true,dream:true,shadow:true},
    now:()=>clock, history:()=>recent.map(r=>({...r,ts:clock-7200000})),
    snapshot:()=>({activity:'rest'}),blocked:()=>false,vetoed:()=>false,
    preview:async()=>{drafts++;}, generate:async()=>generated.shift(),
    judgeName:'offline',judge:async()=>'{"touched":true,"feeling":"温暖","reason":"画画","carry":false,"mood":"keep"}' });
  try {
    const observed=await engine.observe('今天画画很开心');
    requireCheck(observed?.ran && !observed.error);
    summary.shadow=true;
    await engine.tick();
    await engine.tick();
    requireCheck(drafts===1);
    summary.drafts=drafts;
    const localHour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',hour:'2-digit',hourCycle:'h23'}).format(clock));
    clock+=(22-localHour)*3600000+600000;
    requireCheck(await engine.tick()==='diary');
    clock+=6*3600000;
    requireCheck(await engine.tick()==='dream');
    summary.night=engine.status().filter(x=>x.state==='private').length;
    requireCheck(summary.night===2 && generated.length===0);
  } finally { await engine.close(); }
  summary.stage='restore';
  for (const name of ['life.sqlite','state/memory-v2.sqlite','state/dhma-events.sqlite']) {
    requireCheck(!inspectDb(path.join(home,name)).foreignKeys);
  }
  summary.files=restore(archive,path.join(root,'restored'));
  summary.stage='done';
}
let root;
try {
  root=fs.mkdtempSync(path.join(os.tmpdir(),'denia-replay-'));
  await rehearse(root);
} catch {
  process.exitCode=1;
} finally {
  if (root) {
    try { fs.rmSync(root,{recursive:true,force:true,maxRetries:3}); }
    catch { process.exitCode=1; }
    summary.cleaned=!fs.existsSync(root);
  }
  process.stdout.write(JSON.stringify(summary)+'\n');
}
