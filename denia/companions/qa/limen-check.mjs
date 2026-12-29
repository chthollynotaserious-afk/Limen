// Browser acceptance for a built Limen preview. No real model, account or user
// directory. Optional evidence goes only to a new folder outside the checkout.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {createServer} from 'node:http';
import {connect as tcpConnect} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

process.umask(0o077);
const root=fileURLToPath(new URL('../../../',import.meta.url));
const [folder,extra]=process.argv.slice(2);
assert(!extra,'Usage: node limen-check.mjs [new evidence directory]');
assert(fs.existsSync(path.join(root,'app/dist/index.html')),'Build app/ before running browser acceptance');
let output;
if (folder) {
  output=path.join(fs.realpathSync(path.dirname(path.resolve(folder))),path.basename(path.resolve(folder)));
  assert(!output.startsWith(root),'Choose a new directory outside the checkout');
  fs.mkdirSync(output,{mode:0o700});
}
const home=fs.mkdtempSync(path.join(os.tmpdir(),'limen-check-'));
const env={HOME:home,USERPROFILE:home,TMPDIR:home,TMP:home,TEMP:home,TZ:'UTC',LANG:'C.UTF-8'};
for (const key of ['PATH','SystemRoot','ComSpec','WINDIR','PATHEXT']) if (process.env[key]) env[key]=process.env[key];
const data=path.join(home,'data');
const sha256=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const report={test:'loopback fixture',platform:os.platform(),release:os.release(),arch:os.arch(),node:process.version,
  builtUI:sha256(path.join(root,'app/dist/index.html')),script:sha256(fileURLToPath(import.meta.url)),
  screens:[],checks:[],contrasts:[],exits:[],probeErrors:[]};
function pass(check) {report.checks.push(check);console.log('PASS',check);}
async function deadline(promise,what,ms=12000) {
  let timer;
  try {return await Promise.race([promise,new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error('Timeout: '+what)),ms);
  })]);} finally {clearTimeout(timer);}
}

const nonce=()=>randomBytes(4).toString('hex');
const roleA='星河'+nonce(),roleB='微光'+nonce(),persona='用简短的中文回答。观测站代号 '+nonce();
const prefix='观星箱编号是',question='观星箱编号是什么？',first=prefix+nonce(),corrected=prefix+nonce();
const modelName='fixture-'+nonce(),unknown='没有这条记录。';
const calls=[],errors=[],chats=[];
let invalid;
// The fixture has no answer key. It only reads the active note list received in
// a model request. A stale turn or any unsolicited history fails the test below.
const model=createServer(async(req,res)=>{
  try {
    assert.equal(req.url,'/v1/chat/completions');
    assert.equal(req.method,'POST');
    assert(!req.headers.authorization);
    let body='';
    for await (const chunk of req) body+=chunk;
    const {messages,model}=JSON.parse(body);
    assert.equal(model,modelName);
    const text=messages.at(-1).content;
    const memory=messages.filter(m=>m.role==='system').map(m=>{
      try {return JSON.parse(m.content);} catch {return null;}
    }).find(item=>Array.isArray(item?.notes));
    const match=memory?.notes.find(note=>note.startsWith(prefix));
    const reply=text===question?(match??unknown):'回声：'+text;
    calls.push({messages,memory,reply});
    if (invalid==='MODEL_TIMEOUT') return; // Deliberately wait for the client's deadline.
    if (invalid==='MODEL_HTTP_503') return res.writeHead(503).end();
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:invalid?'   ':reply}}]}));
  } catch(error) {
    errors.push(error.message);
    res.writeHead(400).end();
  }
});
let server,exited,browser,page,origin,endpoint;
const button=(name,container=page)=>container.getByRole('button',{name,exact:true});
const click=(name,container=page)=>button(name,container).click();
const field=(name,container=page)=>container.getByLabel(name,{exact:true});
const input=()=>field('对 TA 说话，回车送出');
const row=id=>page.locator('.line[data-memory-id="'+id+'"]');
const reply=id=>page.locator('.ta[data-request-id="'+id+'"]');
async function start(blockMedia) {
  server=spawn(process.execPath,['denia/preview.mjs'],{cwd:root,stdio:['ignore','pipe','pipe'],
    env:{...env,LIMEN_HOME:data,LIMEN_MODEL_TIMEOUT_MS:'3000'}});
  exited=once(server,'close');
  server.stderr.resume();
  let stdout='';
  const ready=Promise.withResolvers();
  server.stdout.on('data',bytes=>{
    stdout+=bytes;
    const url=stdout.match(/^LIMEN_READY (http:\/\/127\.0\.0\.1:\d+)\/?\r?$/m)?.[1];
    if (url) ready.resolve(url);
  });
  origin=await deadline(Promise.race([ready.promise,exited.then(()=>{throw Error('Preview exited before ready');})]),'preview');
  assert.equal((await fetch(origin+'/ready').then(r=>r.json())).ok,true);
  browser=await chromium.launch({headless:true,env,executablePath:process.env.CHROMIUM_PATH||undefined,
    args:['--disable-dev-shm-usage','--disable-background-networking']});
  report.browser='Chromium '+browser.version();
  const context=await browser.newContext({locale:'zh-CN',viewport:{width:1366,height:860},deviceScaleFactor:1,
    reducedMotion:blockMedia?'no-preference':'reduce',serviceWorkers:'block'});
  page=await context.newPage();
  page.setDefaultTimeout(11000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',req=>{if (req.url()===origin+'/api/chat') chats.push(req.postDataJSON());});
  await page.route('**/*',r=>{
    const url=r.request().url();
    if (url.startsWith(origin+'/')||/^(data|blob):/.test(url)) return r.continue();
    errors.push('Unexpected request outside the local preview');
    return r.abort();
  });
  if (blockMedia) await page.addInitScript(()=>{
    const get=HTMLCanvasElement.prototype.getContext;
    window.failedMedia={gl:0,video:0};
    HTMLCanvasElement.prototype.getContext=function(kind,...args) {
      if (kind.includes('webgl')) {window.failedMedia.gl++;return null;}
      return get.call(this,kind,...args);
    };
    HTMLMediaElement.prototype.play=async function(){
      window.failedMedia.video++;
      throw new DOMException('No playback in this test','NotSupportedError');
    };
  });
  await page.goto(origin+'/');
  assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
}
async function stop() {
  assert(browser.isConnected()&&server.exitCode===null);
  await browser.close();
  assert(!browser.isConnected());
  browser=null;
  server.kill('SIGTERM');
  const [code,signal]=await deadline(exited,'preview shutdown');
  server=null;
  assert.deepEqual([code,signal],[0,null]);
  const socket=tcpConnect({host:'127.0.0.1',port:Number(new URL(origin).port)});
  try {await assert.rejects(deadline(once(socket,'connect'),'old listener'),{code:'ECONNREFUSED'});}
  finally {socket.destroy();}
  report.exits.push({exit:code,listenerClosed:true,browserClosed:true});
}
function diskNotes(role) {
  const db=new DatabaseSync(path.join(data,'roles',role,'denia.sqlite'),{readOnly:true});
  try {
    return db.prepare(`SELECT id,text,source,revision,createdAt,role
      FROM limen_notes JOIN limen_context USING(room) WHERE undoUntil IS NULL`).all().map(rec=>({...rec}));
  } finally {db.close();}
}
async function shot(name) {
  await page.locator('.toast').waitFor({state:'hidden'});
  await page.evaluate(async()=>{
    await document.fonts.ready;
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await Promise.allSettled(document.getAnimations().filter(a=>a.effect.getComputedTiming().endTime<=3000)
        .map(a=>a.finished));
    }
  });
  const size=await page.evaluate(()=>({
    width:innerWidth,height:innerHeight,dpr:devicePixelRatio,zoom:visualViewport.scale,
    reducedMotion:matchMedia('(prefers-reduced-motion: reduce)').matches,
    overflow:[document.documentElement,...document.querySelectorAll('header,.page,.line,.home,.stage')]
      .filter(el=>el.scrollWidth>el.clientWidth+1)
      .map(el=>[el.tagName,el.className,el.scrollWidth,el.clientWidth]),
    offscreen:[...document.querySelectorAll('button,input,textarea,select')].some(el=>{
      const {left,right}=el.getBoundingClientRect();
      return left< -1 || right>innerWidth+1;
    }),
  }));
  if (size.overflow.length) errors.push('Horizontal overflow on '+name+' '+JSON.stringify(size.overflow));
  if (size.offscreen) errors.push('Offscreen control on '+name);
  report.screens.push({name,...size});
  if (output) await page.screenshot({path:path.join(output,name+'.png')});
}
async function api(action='state',body={}) {
  return page.evaluate(async({action,body})=>{
    const res=await fetch('/api/'+action,{method:'POST',headers:{'X-Limen':'1','Content-Type':'application/json'},
      body:JSON.stringify(body)});
    if (!res.ok) throw Error('State check failed '+res.status);
    return res.json();
  },{action,body});
}
async function observe(action,run,success=true) {
  const [res]=await Promise.all([page.waitForResponse(r=>r.url()===origin+'/api/'+action),run()]);
  const result=await res.json();
  assert.equal(res.ok(),success,action+' HTTP '+res.status()+' '+(result.error??''));
  return result;
}
async function speak(text) {
  await input().fill(text);
  await input().press('Enter');
}
async function menu(name) {
  if (await button('翻阅').isVisible()) await click('翻阅');
  await click(name);
}
async function back() {
  await click('回到它身边');
  await input().waitFor();
}
async function visit(name) {
  await menu(name);
  await page.getByRole('heading',{name,exact:true}).waitFor();
  assert.equal(await button('行迹').count(),0);
}
async function switchTo(role) {
  const selector=page.getByRole('combobox',{name:'切换角色',exact:true});
  await selector.waitFor();
  const state=await observe('switch',()=>selector.selectOption({value:role}));
  assert.equal(state.role,role);
  await page.waitForFunction(name=>document.querySelector('select')?.value===name,role);
}
async function connect(badResponse=false) {
  await field('服务地址').fill(endpoint);
  await field('模型名称').fill(modelName);
  if (badResponse) {
    for (const code of ['MODEL_EMPTY','MODEL_HTTP_503','MODEL_TIMEOUT']) {
      const before=calls.length;
      invalid=code;
      const failed=await observe('probe',()=>click('试连'),false);
      assert.equal(calls.length,before+1);
      assert.equal(failed.error,code);
      assert(failed.message?.length);
      await page.getByText(failed.message,{exact:false}).first().waitFor();
      assert.equal(await field('服务地址').inputValue(),endpoint);
      assert(await button('然后').isDisabled());
      report.probeErrors.push(failed);
    }
    invalid=undefined;
  }
  const before=calls.length;
  const probe=await observe('probe',()=>click('试连'));
  assert.equal(probe.ok,true);
  assert.equal(calls.length,before+1);
}
async function create(role,configure) {
  await button('走近').waitFor();
  if (configure) {
    await shot('first');
    await button('走近').focus();
    await page.keyboard.press('Enter');
  } else await click('走近');
  await field('角色名字').fill(role);
  await field('简短性情').fill(configure?persona:'');
  await click('然后');
  if (configure) {await connect(true);await click('然后');}
  else await click('先跳过');
  await click('然后');await click('然后');
  const state=await observe('create',()=>click('唤 TA'));
  assert.equal(state.role,role);
  assert.equal(state.persona,configure?persona:'');
  assert.deepEqual(state.memories,[]);
  assert.deepEqual(state.model,configure?{name:modelName,endpoint}:null);
  await input().waitFor({timeout:15000});
}

async function showReply(result) {
  const target=reply(result.requestId);
  await target.waitFor();
  assert.equal((await target.textContent()).trim(),result.reply);
}
async function contrast(stage,role,record,recall=true) {
  const previous=await api();
  const state=await observe('session',()=>menu('新对话'));
  assert.equal(state.role,role);
  assert.notEqual(state.session,previous.session);
  assert.equal(state.recall,recall);
  assert.deepEqual(state.memories,record?[record]:[]);
  assert.deepEqual((await api()).memories,state.memories);
  const before=calls.length;
  const result=await observe('chat',()=>speak(question));
  assert.equal(calls.length,before+1);
  assert.equal(result.role,role);
  assert.equal(result.session,state.session);
  assert.equal(result.requestId,chats.at(-1).requestId);
  const {memory,messages}=calls.at(-1),active=recall?record:null;
  assert.deepEqual(memory?.notes,active?[active.text]:[]);
  assert.deepEqual(memory?.noteIds,active?[active.id]:[]);
  assert.deepEqual(messages.filter(m=>m.role!=='system'),[{role:'user',content:question}]);
  const wire=JSON.stringify(messages);
  for (const fact of [first,corrected]) {
    assert.equal(wire.includes(fact.slice(prefix.length)),active?.text===fact,'stale or missing fact');
  }
  assert.equal(wire.includes(persona),role===roleA,'wrong character card');
  assert.equal(result.reply,active?.text??unknown);
  await showReply(result);
  report.contrasts.push({stage,role,session:state.session,recall,memories:state.memories,modelInput:messages,reply:result.reply});
  pass('fresh session / '+stage);
}
async function toggleRecall(on) {
  await visit('机枢');
  const state=await observe('settings',()=>page.getByRole('switch',{name:'长期记忆召回'}).click());
  assert.equal(state.recall,on);
  await back();
}
async function begin(id,text) {
  await click('不对',row(id));
  await field('修改记忆',row(id)).fill(text);
}
async function remove(id) {
  const {removed}=await observe('remove',()=>click('忘了吧',row(id)));
  assert.equal(removed.id,id);
  assert(removed.undoUntil>Date.now());
  await row(id).waitFor({state:'detached'});
}
async function undo(id) {
  const container=page.locator('[data-removed-id="'+id+'"]');
  const result=await observe('undo',()=>click('想起来',container));
  await container.waitFor({state:'detached'});
  assert(result.memories.some(item=>item.id===id));
  return result;
}

async function persistence() {
  await start(true);
  await button('走近').waitFor();
  assert.equal((await api()).role,null);
  await create(roleA,true);
  report.fallback=await page.evaluate(()=>window.failedMedia);
  assert(report.fallback.gl>0&&report.fallback.video>0);
  const initial=await observe('remember',()=>speak('记住：'+first));
  assert.equal(initial.memories.length,1);
  const [record]=initial.memories;
  assert(record.id&&record.source&&record.text===first&&record.role===roleA);
  const startReply=await observe('chat',()=>speak('本轮会话标记 '+nonce()));
  await showReply(startReply);
  assert.deepEqual(calls.at(-1).memory.noteIds,[record.id]);
  await visit('其人');
  await row(record.id).getByText(first,{exact:true}).waitFor();
  assert((await row(record.id).innerText()).includes(record.source));
  await stop();
  assert.deepEqual(diskNotes(roleA),[record]);
  pass('blank role, malformed 200 rejected, media fallback, disk note after full shutdown');

  await start(false);
  await input().waitFor();
  assert.equal(await button('走近').count(),0);
  await contrast('restart',roleA,record);
  await shot('answer');
  await toggleRecall(false);
  await contrast('recall disabled',roleA,record,false);
  await toggleRecall(true);

  await visit('其人');
  await begin(record.id,corrected);
  const edited=await observe('edit',()=>click('记下',row(record.id)));
  const [next]=edited.memories;
  assert(next.id===record.id&&next.revision>record.revision&&next.text===corrected);
  assert(next.source.includes(record.source));
  await back();
  await contrast('corrected',roleA,next);
  await visit('机枢');
  await shot('settings');
  await page.setViewportSize({width:390,height:720});
  await shot('settings-small');
  await page.setViewportSize({width:1366,height:860});
  await click('新建角色');
  await create(roleB,false);
  await visit('机枢');
  await connect();
  const saved=await observe('model',()=>click('保存模型'));
  assert.equal(saved.role,roleB);
  assert.deepEqual(saved.model,{name:modelName,endpoint});
  await back();
  await contrast('other role',roleB,null);
  await visit('机枢');
  await switchTo(roleA);
  await back();

  await visit('其人');
  await remove(next.id);
  await back();
  await contrast('deleted',roleA,null);
  await visit('其人');
  const restored=(await undo(next.id)).memories[0];
  assert(restored.id===next.id&&restored.source===next.source&&restored.text===next.text);
  await back();
  await contrast('restored',roleA,restored);
  return restored;
}

async function memoryEditing(original) {
  await visit('其人');
  const same='相同的便笺 '+nonce(),revision='修订后 '+nonce();
  for (let i=0;i<2;i++) {
    await field('新记忆').fill(same);
    await observe('remember',()=>click('记住'));
  }
  const [one,two,three]=(await api()).memories;
  assert.deepEqual(three,original);
  assert(one.text===same&&two.text===same&&one.id!==two.id);
  const ids=await page.locator('[data-memory-id]').evaluateAll(rows=>rows.map(el=>el.dataset.memoryId));
  assert.deepEqual(ids,[one.id,two.id,three.id]);
  await begin(two.id,revision);
  await remove(one.id);
  assert.equal(await field('修改记忆',row(two.id)).inputValue(),revision);
  const saved=await observe('edit',()=>click('记下',row(two.id)));
  assert.equal(saved.memories[0].id,two.id);
  assert.equal(saved.memories[0].text,revision);
  assert.deepEqual(saved.memories[1],three);
  const moved='恢复排序后 '+nonce();
  await begin(two.id,moved);
  await undo(one.id);
  const reordered=await observe('edit',()=>click('记下',row(two.id)));
  assert.deepEqual(reordered.memories.map(m=>m.text),[same,moved,three.text]);
  await shot('memories');
  await page.setViewportSize({width:390,height:720});
  await shot('memories-small');
  await remove(two.id);
  await remove(one.id);
  assert.deepEqual((await api()).memories,[three]);
  await undo(two.id);await undo(one.id);
  const records=(await api()).memories;
  assert.deepEqual(records.map(m=>[m.id,m.text]),[[one.id,same],[two.id,moved],[three.id,three.text]]);
  pass('duplicate text, edit second after deleting first, reordered undo and two deletions');

  // Change the same row through a second request while the editor is open.
  await begin(two.id,'过期草稿 '+nonce());
  const newer='新版本 '+nonce();
  const latest=await api('edit',{role:roleA,id:two.id,revision:records[1].revision,text:newer});
  const conflict=await observe('edit',()=>click('记下',row(two.id)),false);
  assert.match(conflict.error,/STALE/);
  assert.deepEqual((await api()).memories,latest.memories);
  await page.getByText(conflict.message,{exact:false}).first().waitFor();
  await click('放弃草稿');
  const deletedDraft='已删除的草稿 '+nonce();
  await begin(one.id,deletedDraft);
  const key={role:roleA,id:one.id,revision:records[0].revision};
  const {removed}=await api('remove',key);
  const deleted=await observe('edit',()=>click('记下',row(one.id)),false);
  assert.equal(deleted.error,'MEMORY_DELETED');
  await page.getByText(deleted.message,{exact:false}).first().waitFor();
  await page.getByText(deletedDraft,{exact:false}).first().waitFor();
  assert.deepEqual((await api()).memories,latest.memories.slice(1));
  const restored=await api('undo',{...key,revision:removed.revision});
  await click('放弃草稿');
  const otherDraft='另一位角色不该看见 '+nonce();
  await begin(two.id,otherDraft);
  await api('switch',{role:roleB});
  const changed=await observe('edit',()=>click('记下',row(two.id)),false);
  assert.equal(changed.error,'ROLE_CHANGED');
  await page.getByText(/角色已改变|角色已切换/).first().waitFor();
  assert.deepEqual((await api()).memories,[]);
  assert.equal(await field('修改记忆').count(),0);
  assert(!(await page.locator('body').innerText()).includes(otherDraft));
  await back();
  await visit('机枢');
  await switchTo(roleA);
  assert.deepEqual((await api()).memories,restored.memories);
  await back();
  await visit('其人');
  assert.equal(await field('修改记忆',row(two.id)).inputValue(),otherDraft);
  await click('取消',row(two.id));
  await back();
  await shot('home-small');
  await page.setViewportSize({width:1366,height:860});
  pass('stale, deleted and wrong-role drafts rejected without overwriting');
  return restored.memories;
}

// Delay a completed network response, not the core's write. In the dropped
// case the model already answered: retry must recover that one receipt.
async function intercept(text,mode,whileHeld) {
  const arrived=Promise.withResolvers(),release=Promise.withResolvers(),done=Promise.withResolvers();
  await page.route('**/api/chat',async route=>{
    try {
      const upstream=await route.fetch();
      assert(upstream.ok());
      arrived.resolve(await upstream.json());
      await release.promise;
      if (mode==='drop') await route.abort('connectionfailed');
      else await route.fulfill({response:upstream});
      done.resolve();
    } catch (error) {
      arrived.reject(error);done.resolve(error);
    }
  },{times:1});
  await speak(text);
  const result=await deadline(arrived.promise,'held response');
  assert.equal(result.reply,'回声：'+text);
  try {await whileHeld?.(result);}
  finally {release.resolve();}
  const failure=await deadline(done.promise,'released response');
  if (failure) throw failure;
  return result;
}
async function delivery() {
  const start=chats.length;
  const a='第一句 '+nonce(),b='第二句 '+nonce();
  const earlier=await intercept(a,'delay',async pending=>{
    const later=await observe('chat',()=>speak(b));
    assert.notEqual(later.requestId,pending.requestId);
    assert.equal(later.reply,'回声：'+b);
    await showReply(later);
    assert.equal(await reply(pending.requestId).count(),0);
  });
  await showReply(earlier);
  assert.deepEqual(chats.slice(start).map(r=>r.text),[a,b]);
  pass('A/B sent once, reply B rendered before reply A');

  const before=calls.length;
  const dropped=await intercept('断线 '+nonce(),'drop');
  await button('重试').waitFor();
  await visit('其人');await back();
  assert.equal(chats.length,start+3);
  const replay=await observe('chat',()=>click('重试'));
  assert.equal(replay.requestId,dropped.requestId);
  assert.equal(chats.at(-1).requestId,dropped.requestId);
  assert.equal(replay.reply,dropped.reply);
  await showReply(replay);
  assert.equal(calls.length,before+1);
  pass('page return does not resend, explicit retry recovers committed reply');

  const rest=await observe('settings',()=>menu('让它睡下'));
  assert(rest.rest);
  await button('轻轻叫醒它').waitFor();
  assert(await input().isDisabled());
  await observe('settings',()=>click('轻轻叫醒它'));
  assert.equal((await api()).rest,false);
  const late=await intercept('很迟的信 '+nonce(),'delay',async()=>{
    await visit('机枢');
    await switchTo(roleB);
    await back();
  });
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal((await api()).role,roleB);
  assert.equal(await reply(late.requestId).count(),0);
  assert(!(await page.locator('body').innerText()).includes(late.reply));
  assert.equal(chats.length,start+5);
  pass('rest, wake and late response after role switch');
}

async function multiline() {
  const upper='第一行 '+nonce(),lower='第二行 '+nonce();
  const original=upper+'\n'+lower;
  await input().fill('记住：'+upper);
  await input().press('Shift+Enter');
  await page.keyboard.insertText(lower);
  assert.equal(await input().inputValue(),'记住：'+original);
  const state=await observe('remember',()=>input().press('Enter'));
  const entry=state.memories.find(m=>m.text===original);
  assert(entry);
  await visit('其人');
  const line=row(entry.id);
  await click('不对',line);
  const editor=field('修改记忆',line);
  assert.equal(await editor.inputValue(),original);
  await editor.press('Control+End');
  await editor.press('Shift+Enter');
  await page.keyboard.insertText('尾行');
  const updated=await observe('edit',()=>editor.press('Enter'));
  const result=updated.memories.find(m=>m.id===entry.id);
  assert.equal(result.text,original+'\n尾行');
  assert.equal(result.source,entry.source);
  await observe('remove',()=>click('忘了吧',line));
  await back();
  pass('multiline notes preserve existing and newly entered line breaks');
}

async function staleTab() {
  const second=await page.context().newPage();
  try {
    await second.goto(origin);
    await second.locator('#say').waitFor();
    const stale=async(action,code)=>{
      const count=calls.length;
      const updated=await second.evaluate(async({action,role})=>{
        const res=await fetch('/api/'+action,{method:'POST',
          headers:{'X-Limen':'1','Content-Type':'application/json'},body:JSON.stringify({role})});
        if (!res.ok) throw Error('other tab failed');
        return res.json();
      },{action,role:roleA});
      const old='过期草稿 '+nonce();
      const response=await observe('chat',()=>speak(old),false);
      assert.equal(response.error,code);
      await page.getByRole('alert').filter({hasText:response.message}).waitFor();
      assert.equal(await button('重试').count(),0);
      const synced=await observe('state',()=>click('同步当前角色'));
      await input().waitFor();
      assert.equal(synced.role,roleA);
      assert.equal(synced.session,updated.session);
      assert.equal(calls.length,count);
      assert(!(await page.locator('body').innerText()).includes(old));
      const fresh=await observe('chat',()=>speak('同步后 '+nonce()));
      assert.equal(fresh.session,updated.session);
      assert.equal(fresh.role,roleA);
      assert.equal(calls.length,count+1);
      assert(!JSON.stringify(calls.at(-1).messages).includes(old));
    };
    await stale('switch','ROLE_CHANGED');
    await stale('session','SESSION_CHANGED');
    pass('two tabs recover from a role and session change without forwarding old input');
  } finally {await second.close();}
}

try {
  model.listen(0,'127.0.0.1');
  await once(model,'listening');
  endpoint='http://127.0.0.1:'+model.address().port+'/v1/chat/completions';
  const restored=await persistence();
  const expected=await memoryEditing(restored);
  await delivery();
  await multiline();
  await staleTab();
  assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
  await stop();
  assert.deepEqual(diskNotes(roleA).sort((a,b)=>a.id.localeCompare(b.id)),expected.sort((a,b)=>a.id.localeCompare(b.id)));
  assert.deepEqual(diskNotes(roleB),[]);
  pass('persisted IDs, content and sources match independently read SQLite rows');
  assert.deepEqual(errors,[]);
  report.ok=true;
} catch (error) {
  report.ok=false;
  if (output&&page&&!page.isClosed()) await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{});
  throw error;
} finally {
  await browser?.close().catch(()=>{});
  if (server?.exitCode===null) {
    server.kill('SIGTERM');
    try {await deadline(exited,'cleanup',5000);}
    catch {server.kill('SIGKILL');await exited;}
  }
  model.closeAllConnections();
  model.close();
  fs.rmSync(home,{recursive:true,force:true,maxRetries:3});
  if (output) fs.writeFileSync(path.join(output,'browser.json'),JSON.stringify(report,null,2)+'\n');
}
