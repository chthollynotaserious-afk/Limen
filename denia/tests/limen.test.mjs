import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {localServer} from './fixture.mjs';

const app=fileURLToPath(new URL('../',import.meta.url));
const roleDir=(env,role='local')=>path.join(env.LIMEN_HOME??path.join(env.HOME,'.limen'),'roles',role);
function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'limen-'));
  const legacy=['ordinary','workbench','.denia-standalone','.denia-workbench','.denia-sandbox','life']
    .map(name=>path.join(home,name));
  for (const dir of legacy) {
    fs.mkdirSync(dir);
    for (const name of ['config.json','denia.sqlite','sealed.json']) fs.writeFileSync(path.join(dir,name),randomUUID());
  }
  const snapshot=()=>legacy.map(dir=>fs.readdirSync(dir).sort().map(name=>{
    const file=path.join(dir,name),stat=fs.lstatSync(file);
    return [name,stat.mode,stat.mtimeMs,fs.readFileSync(file,'utf8')];
  }));
  const before=snapshot();
  t.after(()=>{
    try {assert.deepEqual(snapshot(),before);}
    finally {fs.rmSync(home,{recursive:true,force:true,maxRetries:3});}
  });
  return {HOME:home,USERPROFILE:home,PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,
    TMP:legacy[1],TEMP:legacy[1],TMPDIR:legacy[1],DENIA_HOME:legacy[0],DENIA_WORKBENCH_HOME:legacy[1],
    DENIA_ADMIN_TOKEN:randomUUID(),DENIA_SERVICE_TEST:randomUUID(),DENIA_ONEBOT_TOKEN:randomUUID(),
    DENIA_SEALED_FILE:path.join(legacy[0],'sealed.json'),DENIA_LIFESIM_WORLD_AUTHORITY:'1',
    LIFESIM_DB:path.join(legacy[5],'denia.sqlite')};
}

async function cli(env,args=[],lines=[],{fail,cwd=app,entry=['limen.mjs']}={}) {
  const child=spawn(process.execPath,[...entry,...args],{env,cwd,timeout:12000});
  let out='',err='';
  child.stdout.on('data',chunk=>{out+=chunk;});
  child.stderr.on('data',chunk=>{err+=chunk;});
  const closed=once(child,'close');
  child.stdin.end([...lines,'/exit',''].join('\n'));
  const [code,signal]=await closed;
  assert.equal(signal,null);
  assert(!err.includes(env.DENIA_ADMIN_TOKEN));
  if (fail) {
    assert.equal(code,1);
    assert.match(err,fail);
    assert.equal(out,'');
    return;
  }
  assert.equal(code,0,err);
  if (entry[0]==='limen.mjs') assert.match(err,/LIMEN_READY/);
  assert.doesNotMatch(err,/TURN_FAILED|ENDPOINTS/);
  return out.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line).text);
}

async function workbench(t,env,role,extra=[],mode='--workbench') {
  const token=randomUUID();
  const child=spawn(process.execPath,['limen.mjs',mode,'--role',role,...extra],
    {cwd:app,env:{...env,LIMEN_ADMIN_TOKEN:token},stdio:['ignore','pipe','pipe'],timeout:20000});
  const ended=once(child,'close');
  t.after(()=>{if (child.exitCode===null) child.kill('SIGKILL');});
  let out='',err='',port;
  child.stdout.on('data',chunk=>{out+=chunk;});
  child.stderr.on('data',chunk=>{err+=chunk;});
  const lines=createInterface({input:child.stderr});
  for await (const line of lines) {
    if (line.startsWith('LIMEN_ENDPOINTS ')) {
      const ports=JSON.parse(line.slice('LIMEN_ENDPOINTS '.length));
      assert.deepEqual(Object.keys(ports),['admin']);
      port=ports.admin;
    }
    if (line==='LIMEN_READY') break;
  }
  assert.ok(port,err);
  const url='http://127.0.0.1:'+port;
  const html=await (await fetch(url)).text();
  assert.match(html,/<title>Limen/);
  assert(!html.includes(token) && !html.includes(role));
  async function call(name,body,status=200,credential=token) {
    const res=await fetch(url+'/manage/'+name,{method:body?'POST':'GET',body:JSON.stringify(body),
      headers:{authorization:'Bearer '+credential,'content-type':'application/json'}});
    assert.equal(res.status,status,name);
    return (await res.json()).data;
  }
  await call('overview',undefined,403,env.DENIA_ADMIN_TOKEN);
  const info=await call('overview');
  assert.equal(info.isolatedRole,role);
  assert.equal(info.status.activeCount,0);
  assert.deepEqual(info.authorized,[]);
  return {call,async stop() {
    child.kill('SIGTERM');
    assert.deepEqual(await ended,[0,null]);
    assert.equal(out,'');
    assert(!err.includes(token) && !err.includes(env.DENIA_ADMIN_TOKEN));
  }};
}

test('Limen resolves both data roots before imports and keeps offline notes separate',async t=>{
  const env=fixture(t);
  const regular=await cli(env,[],['/role','/role show','/profile','/life','/status','/remember alpha-note']);
  assert.equal(regular[0],'* local');
  assert.match(regular[1],/空白/);
  assert.deepEqual(JSON.parse(regular[2]),{migrated:false});
  assert.deepEqual(JSON.parse(regular[3]),{enabled:false});
  assert.equal(JSON.parse(regular[4]).activeCount,0);
  assert.equal((await cli(env,['--offline'],['/memory','/remember beta-note']))[0],'暂无记录。');
  assert.deepEqual(await cli(env,[],['/memory']),['alpha-note']);
  assert.deepEqual(await cli(env,['--offline'],['/memory']),['beta-note']);
  const probe=`
    import {selectLimen} from './src/limen.mjs';
    selectLimen();
    const {DATA_ROOT}=await import('./src/paths.mjs');
    const {lifeData}=await import('../lifesim/src/paths.mjs');
    const {resolveSealedFile}=await import('./src/recall/sealed.mjs');
    console.log(JSON.stringify({text:[DATA_ROOT,lifeData('life.sqlite'),resolveSealedFile()]}));
  `;
  for (const mode of [[],['--workbench'],['--offline']]) {
    const [paths]=await cli(env,mode,[],{entry:['--input-type=module','-e',probe,'--','probe']});
    const root=path.join(env.HOME,'.limen',mode[0]==='--offline'?'offline':'roles','local');
    assert.equal(paths[0],root);
    for (const file of paths.slice(1)) assert(file.startsWith(root+path.sep),file);
  }
  await cli(env,['--workbench'],[],{fail:/WORKBENCH_TOKEN_REQUIRED/});
});

test('a new character chats through the loopback model, survives restart and never inherits another role',async t=>{
  const env=fixture(t);
  env.LIMEN_HOME=path.join(env.HOME,'profiles');
  const {base,calls}=await localServer(t,item=>({choices:[{message:{content:'reply-'+item.data.messages.at(-1).content}}]}));
  const model=['--endpoint',base+'/chat','--name','test-model'];
  const a=['--role','星河'],b=['--role','晴空'];
  const first=await cli(env,[...a,...model],['/role save 星河 Observe the night sky','/remember note-one','turn-one']);
  assert.equal(first.at(-1),'reply-turn-one');
  assert.equal(calls.length,1);
  assert.equal(calls[0].data.messages[0].content,'Observe the night sky');
  assert.match(JSON.stringify(calls[0].data),/note-one/);
  assert.equal(calls[0].headers.authorization,undefined);
  const other=await cli(env,[...b,...model],['/role show','/memory','/recall turn-one','blank-turn',
    '/role save 晴空 Study clouds','/remember note-two','turn-two']);
  assert.match(other[0],/空白/);
  assert.equal(other[1],'暂无记录。');
  assert.doesNotMatch(other[2],/turn-one/);
  assert.equal(other.at(-1),'reply-turn-two');
  assert.equal(calls[2].data.messages[0].content,'Study clouds');
  assert.doesNotMatch(JSON.stringify(calls.slice(1).map(c=>c.data)),/night sky|note-one|turn-one|Denia|主人/);
  const resumed=await cli(env,a,['/role list','/role show','/memory','/recall turn-one','next-turn']);
  assert.deepEqual(resumed.slice(0,3),['* 星河','Observe the night sky','note-one']);
  assert.match(resumed[3],/turn-one → reply-turn-one/);
  assert.equal(resumed[4],'reply-next-turn');
  assert.equal(calls.length,4);
  assert.deepEqual(calls[3].data.messages.slice(-3).map(m=>m.content),['turn-one','reply-turn-one','next-turn']);
  assert.doesNotMatch(JSON.stringify(calls[3].data),/clouds|note-two|turn-two|blank-turn/);
  for (const role of ['星河','晴空']) {
    const dir=roleDir(env,role);
    const data=fs.readFileSync(path.join(dir,'limen.json'),'utf8');
    assert.deepEqual(JSON.parse(data),{version:1,role,endpoint:base+'/chat',name:'test-model'});
    if (process.platform!=='win32') for (const name of ['','limen.json','denia.sqlite'])
      assert.equal(fs.statSync(path.join(dir,name)).mode&0o077,0);
  }
});

test('workbench and CLI share one role and reject cross-profile operations on both paths',async t=>{
  const env=fixture(t);
  const {base,calls}=await localServer(t,()=>({choices:[{message:{content:'web-result'}}]}));
  const role='工作角色';
  const first=await workbench(t,env,role,['--endpoint',base+'/chat','--name','fixture']);
  const view=(name,params)=>first.call('view',{name,params});
  const change=(params,status)=>first.call('change',{name:'role',params,confirm:true},status);
  const blank=await view('role');
  assert.equal(blank.active,role);
  assert.equal(blank.body,'');
  assert.deepEqual(blank.items,[role]);
  assert.doesNotMatch(blank.prompt,/Denia|主人/);
  await change({action:'save',name:role,body:'',revision:0});
  const scoped=await change({action:'save',name:role,body:'## voice [v1]\nold-mode',revision:1});
  assert.equal(scoped.canRollback,true);
  const restored=await change({action:'rollback',name:role,revision:2});
  assert.equal(restored.body,'');
  assert.doesNotMatch(scoped.prompt,/old-mode|Denia|主人/);
  await change({action:'save',name:role,body:'web instructions',revision:3});
  for (const edit of [
    {action:'use',name:'default'},{action:'rename',name:role,body:'other'},
    {action:'save',name:'other',body:'foreign'},{action:'save',name:role,body:'stale',revision:1},
  ]) await change(edit,409);
  assert.equal(await view('role',{name:'other'}),null);
  await first.call('command',{text:'/remember web-note',confirm:true});
  assert.equal((await first.call('chat',{text:'web-input'})).reply,'web-result');
  assert.equal(calls[0].data.messages[0].content,'web instructions');
  assert.match(calls[0].data.messages[1].content,/web-note/);
  await cli(env,['--role',role],[],{fail:/LIMEN_HOME_BUSY/});
  await first.stop();

  const rows=await cli(env,['--role',role],['/role use default','/role save other foreign',
    '/role list','/role show','/recall web-input','/memory']);
  assert.deepEqual(rows.slice(2),['* '+role,'web instructions','web-input → web-result','web-note']);
  const second=await workbench(t,env,role,[],'--serve');
  const turns=await second.call('view',{name:'timeline'});
  assert.deepEqual(turns.map(r=>[r.question,r.answer]),[['web-input','web-result']]);
  await second.stop();
  await cli(env,['--role',role],['/forget']);
  const after=await cli(env,['--role',role],['/role list','/role show','/memory','/recall web-input']);
  assert.equal(after[0],'* '+role);
  assert.match(after[1],/空白/);
  assert.doesNotMatch(after.join(' '),/web-note|web-input|web-result|instructions/);
});

test('unsafe locations, implicit migration, mixed modes and non-local model settings fail closed',async t=>{
  const env=fixture(t);
  for (const [args,fail] of [
    [['--role','../other'],/LIMEN_ROLE_INVALID/],
    [['--role','default'],/LIMEN_ROLE_INVALID/],
    [['--role','A','--role','B'],/LIMEN_ARGUMENTS/],
    [['--workbench','--offline'],/LIMEN_ARGUMENTS/],
    [['--offline','--name','model'],/LIMEN_ARGUMENTS/],
    [['--endpoint','http://192.0.2.1/chat','--name','remote'],/WORKBENCH_ENDPOINT/],
  ]) await cli(env,args,[],{fail});
  for (const home of [env.DENIA_HOME,env.DENIA_WORKBENCH_HOME,path.join(env.DENIA_HOME,'child'),path.join(env.HOME,'.denia-sandbox')]) {
    await cli({...env,LIMEN_HOME:home},[],[],{fail:/LIMEN_HOME_CONFLICT/});
  }
  await cli({...env,LIMEN_HOME:'relative'},[],[],{fail:/LIMEN_HOME_INVALID/});
  const root=roleDir(env,'old');
  fs.mkdirSync(root,{recursive:true});
  fs.writeFileSync(path.join(root,'config.json'),'{}');
  await cli(env,['--role','old'],[],{fail:/LIMEN_PROFILE_MISMATCH/});
  assert.deepEqual(fs.readdirSync(root),['config.json']);
  for (const [name,entry] of [['copy','denia.sqlite'],['packed','prepared'],['imported','continuity'],['mismatch','limen.json']]) {
    const dir=roleDir(env,name);
    fs.mkdirSync(dir);
    if (entry==='prepared' || entry==='continuity') fs.mkdirSync(path.join(dir,entry));
    else fs.writeFileSync(path.join(dir,entry),JSON.stringify({role:'different',version:1}));
    await cli(env,['--role',name],[],{fail:/LIMEN_PROFILE_MISMATCH/});
  }
  if (process.platform!=='win32') {
    const link=path.join(env.HOME,'link');
    fs.symlinkSync(env.DENIA_HOME,link);
    await cli({...env,LIMEN_HOME:link},[],[],{fail:/LIMEN_UNSAFE_PATH/});
    for (const name of ['state','denia.sqlite','limen.json']) {
      const key='linked'+name.split('.')[0],dir=roleDir(env,key);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir,'limen.json'),JSON.stringify({version:1,role:key}));
      if (name==='limen.json') fs.unlinkSync(path.join(dir,name));
      fs.symlinkSync(name==='state'?env.DENIA_HOME:path.join(env.DENIA_HOME,'config.json'),path.join(dir,name));
      await cli(env,['--role',key],[],{fail:/LIMEN_UNSAFE_PATH/});
    }
  }
});

test('Limen managed model receives only its private working directory and a disposable socket', {
  skip:process.platform==='win32',timeout:20000,
},async t=>{
  const env=fixture(t);
  const dir=path.join(roleDir(env),'models'),server=path.join(env.HOME,'fixture-server');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'sample.gguf'),'mock model');
  fs.writeFileSync(server,`#!${process.execPath}
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const arg=k=>process.argv[process.argv.indexOf(k)+1];
const socket=arg('--host'),home=process.cwd();
if (process.env.HOME!==home || process.env.TMPDIR!==home || path.dirname(socket)!==home ||
    Object.keys(process.env).some(k=>/^(?:LIMEN|DENIA|LIFESIM|DSS)_/.test(k)) ||
    fs.readFileSync(arg('-m'),'utf8')!=='mock model') process.exit(1);
fs.writeFileSync(__filename+'.home',home);
http.createServer((req,res)=>{
  req.resume();
  res.end(JSON.stringify(req.url==='/health'?{}:{choices:[{message:{content:'fixture-ok'}}]}));
}).listen(socket);
`,{mode:0o700});
  const sent=await cli(env,['--server',server,'--gguf','sample.gguf'],['hello']);
  assert.deepEqual(sent,['fixture-ok']);
  const temp=fs.readFileSync(server+'.home','utf8');
  assert(!temp.startsWith(env.DENIA_WORKBENCH_HOME+path.sep));
  assert(!fs.existsSync(temp));
  const profile=fs.readFileSync(path.join(roleDir(env),'limen.json'),'utf8');
  assert(!profile.includes(server));
  assert.match((await cli(env,[],['hello']))[0],/没有配置本地模型/);
});

test('Limen loads from an archive without npm packages, optional modules or a LifeSim installation',async t=>{
  const env=fixture(t),cwd=path.join(env.HOME,'standalone');
  fs.mkdirSync(cwd);
  for (const file of ['limen.mjs','package.json']) fs.copyFileSync(path.join(app,file),path.join(cwd,file));
  fs.cpSync(path.join(app,'src'),path.join(cwd,'src'),{recursive:true,
    filter:n=>!['plugins','addons','onebot.mjs','life.mjs','continuity.mjs','evolution.mjs'].includes(path.basename(n))});
  const rows=await cli(env,['--role','solo'],['/role save solo test','/role show','/remember quiet','/memory','/status'],{cwd});
  assert.equal(rows[1],'test');
  assert.equal(rows[3],'quiet');
  assert.equal(JSON.parse(rows[4]).activeCount,0);
});

test('a database copied from another character is rejected even under a valid profile directory',async t=>{
  const env=fixture(t);
  for (const name of ['first','second']) await cli(env,['--role',name],['/remember '+name]);
  const database=name=>path.join(roleDir(env,name),'denia.sqlite');
  fs.copyFileSync(database('first'),database('second'));
  await cli(env,['--role','second'],['/memory'],{fail:/LIMEN_PROFILE_MISMATCH/});
  assert.deepEqual(await cli(env,['--role','first'],['/memory']),['first']);
});
