import {save,home} from './profile.mjs';
import {chromium} from 'playwright';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=';
const token=randomUUID();
const model=http.createServer(async(req,res)=>{
  let content='';
  for await (const d of req) content+=d;
  if (req.url.startsWith('/speech?')) {
    return res.end(JSON.stringify({ok:true,event:{speech:{text:'周末一起去散步吧。'},emotion:{label:'开心'}}}));
  }
  if (req.url==='/tts') {
    const audio=Buffer.alloc(3244);
    audio.write('RIFF');audio.writeUInt32LE(3236,4);audio.write('WAVEfmt ',8);
    for(const [i,n] of [[16,16],[20,1],[22,1],[24,16000],[28,32000],[32,2],[34,16],[40,3200]])audio.writeUInt16LE(n,i);
    audio.write('data',36);
    return res.end(audio);
  }
  const request=JSON.parse(content);
  if (req.url==='/images') return res.end(JSON.stringify({data:[{b64_json:png}]}));
  res.end(JSON.stringify({choices:[{message:{content:'我也想沿着河边散步。'}}],usage:{total_tokens:105}}));
});
model.listen(0,'127.0.0.1');await once(model,'listening');
const base='http://127.0.0.1:'+model.address().port;
const {meloFiles}=await import(process.cwd()+'/src/io/speech-onnx.mjs');
const {stageVoice}=await import(process.cwd()+'/src/plugins/voice/offline-pack.mjs');
const {createOwnStatePort}=await import(process.cwd()+'/src/ports/state.mjs');
const srcVoice=path.join(home,'test-voice');
fs.mkdirSync(srcVoice,{recursive:true,mode:0o700});
for (const name of meloFiles) fs.writeFileSync(path.join(srcVoice,name),'fixture');
const staged=await stageVoice(createOwnStatePort({stateDir:path.join(home,'state'),pluginId:'voice',stateSubdir:'voice'}),'fixture',srcVoice);
const cfg={adminPort:0,adminSettings:true,adminMaintenance:true,adminPlugins:['personality'],consolePort:0,appPort:0,toolsPort:0,
  pluginControl:true,pluginCommands:true,life:true,evolution:true,
  routing:{providers:[{id:'local',endpoint:base+'/chat',name:'fixture',reasoningEfforts:['low','high']},{id:'secondary',endpoint:base+'/chat',name:'other'}],routes:{owner:['local'],web:['local'],guest:['local','secondary']}},
  plugins:{worker:{enabled:true},desktop:{enabled:true,features:['read','write','word']},bili:{enabled:true},affect:{enabled:true,reports:true,capture:true},purpose:{enabled:true},'memory-book':{enabled:true},outbox:{enabled:true,targets:['owner'],delivery:false,kinds:['text','burst']},workspace:{enabled:true,capture:true,create:true,revisions:true},personality:{enabled:true,style:true},'diary-dream':{enabled:true},world:{enabled:true,allowChanges:true},
    voice:{enabled:true,audioCalls:true,packs:[
      {id:'fixture',name:'本地配音',provider:{protocol:'melo'},offlineSha256:staged.sha256}],synthesis:{endpoint:base+'/tts'}},'local-work':{enabled:true,useRouter:true},'wake-call':{enabled:true},perception:{enabled:true,speech:{protocol:'denia',endpoint:base+'/speech'}},
    stickers:{enabled:true},selfie:{enabled:true,generation:{endpoint:base+'/images'}}}};
if(fs.existsSync('src/addons/tasks/manifest.json')) cfg.plugins.tasks={enabled:true};
fs.mkdirSync(home,{recursive:true,mode:0o700});
const file=path.join(home,'config.json'),initial=JSON.stringify(cfg,null,2);
fs.writeFileSync(file,initial);
const app=spawn(process.execPath,['main.mjs','--serve'],{env:{HOME:process.env.HOME,DENIA_HOME:home,PATH:process.env.PATH,
  DENIA_ADMIN_TOKEN:token,DENIA_TOOLS_TOKEN:randomUUID(),DENIA_CONSOLE_TOKEN:randomUUID(),DENIA_APP_TOKEN:randomUUID()}});
let err='',browser,page;
app.stderr.on('data',s=>err+=s);
const close=once(app,'exit');
const errors=[];
try {
  for (let i=0;i<80 && app.exitCode===null && !err.includes('DENIA_READY');i++) await new Promise(r=>setTimeout(r,100));
  assert.match(err,/DENIA_READY/);
  const ports=JSON.parse(err.match(/DENIA_ENDPOINTS (.*)/)[1]);
  browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--disable-dev-shm-usage','--disable-background-networking','--no-sandbox']});
  page=await browser.newPage({viewport:{width:1440,height:960},locale:'zh-CN',timezoneId:'Asia/Shanghai'});
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.stack));
  const origin='http://127.0.0.1:'+ports.admin;
  await page.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
  await page.goto(origin);
  const snap=name=>page.screenshot({path:save+'/'+name+'.png',fullPage:true});
  const click=(text,root=page)=>root.getByRole('button',{name:text,exact:true}).first().click();
  const ready=()=>page.locator('#content:not([aria-busy]) > *').first().waitFor();
  const confirm=()=>click('确认',page.locator('dialog'));
  async function go(name){
    await page.locator('nav button[data-page="'+name+'"]').click();
    await ready();
    const heading=await page.locator('header h1').textContent();
    const result=await page.evaluate(()=>({wide:document.documentElement.scrollWidth>innerWidth,
      denied:document.querySelector('#content').innerText.includes('暂时无法读取')}));
    if (result.wide || result.denied) {await snap(name+'-problem');errors.push(heading+JSON.stringify(result));}
    return heading;
  }
  await snap('login');
  await page.fill('#token','x'.repeat(33));await click('连接 Denia');
  await page.locator('#login-error:not(:empty)').waitFor();
  await page.fill('#token',token);await click('连接 Denia');await ready();
  await snap('overview');
  assert.equal(await page.evaluate(()=>[localStorage.length,sessionStorage.length].join(',')),'0,0');
  const pages=await page.locator('nav button').evaluateAll(nodes=>nodes.map(b=>b.dataset.page));
  for (const name of pages) {const text=await go(name); console.log('desktop',name,text);}
  await go('chat');
  await page.locator('.compose').fill('傍晚去散步吗？');await click('发送');
  await page.getByText(/我也想沿着河边散步/).waitFor();
  await snap('conversation');
  await click('开始录音');await page.getByText(/录音中 · [1-9]/).waitFor();await click('结束录音');
  await click('丢弃');
  await click('开始录音');await page.getByText(/录音中 · [1-9]/).waitFor();await click('结束录音');
  await click('发送语音');await page.getByText('周末一起去散步吧。',{exact:true}).waitFor();
  await page.locator('.bubble audio').first().waitFor();await snap('spoken');
  await page.evaluate(async()=>{
    const c=new AudioContext({sampleRate:16000});await c.resume();
    const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async()=>{
      const dst=c.createMediaStreamDestination();
      window.track=dst.stream.getAudioTracks()[0];
      window.sound=()=>{
        const source=c.createBufferSource(),buf=c.createBuffer(1,7200,16000);
        const array=buf.getChannelData(0);
        for(let i=0;i<array.length;i++) array[i]=Math.random()*0.4-0.2;
        source.buffer=buf;source.connect(dst);source.start();
      };
      return dst.stream;
    };
    window.undo=async()=>{navigator.mediaDevices.getUserMedia=original;await c.close();};
  });
  await click('连续通话');await confirm();
  await page.getByText('正在聆听',{exact:true}).waitFor();
  for(let i=1;i<=2;i++){
    await page.evaluate(()=>window.sound());
    await page.getByText('正在收音',{exact:true}).waitFor();
    await page.getByText('周末一起去散步吧。',{exact:true}).nth(i).waitFor();
    await page.getByText('正在聆听',{exact:true}).waitFor();
  }
  await snap('continuous');
  await page.evaluate(()=>window.sound());await page.getByText('正在收音',{exact:true}).waitFor();
  await click('打断本轮');
  await page.waitForTimeout(1300);
  assert.equal(await page.getByText('周末一起去散步吧。',{exact:true}).count(),3);
  await click('挂断');await page.getByRole('button',{name:'连续通话',exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>track.readyState),'ended');
  await click('连续通话');await confirm();await page.getByText('正在聆听',{exact:true}).waitFor();
  await go('memory');
  assert.equal(await page.evaluate(()=>track.readyState),'ended');
  await page.evaluate(()=>window.undo());
  console.log('continuous speech twice, discard, hangup and navigation release');
  await go('chat');
  await click('开始录音');await page.getByText(/录音中 · /).waitFor();
  console.log('record, preview, discard, send, play and leave');
  await go('memory');
  await page.getByPlaceholder('希望 Denia 记住的事').fill('蓝色的帆船');
  await click('加入笔记');await confirm();
  await page.getByText('蓝色的帆船',{exact:true}).waitFor();await click('移除');await confirm();
  await page.getByText('还没有笔记。',{exact:true}).waitFor();
  await page.getByPlaceholder('准备记住的内容').fill('河边有一座木桥');
  await click('新增记忆');await confirm();
  await page.getByText('河边有一座木桥',{exact:true}).waitFor();
  await click('详情');await page.getByPlaceholder('修订记忆').waitFor();
  await page.getByPlaceholder('词语',{exact:true}).fill('云朵糖');
  await page.getByPlaceholder('简短释义').fill('棉花糖');
  await click('保存词义');await confirm();
  await page.getByText('棉花糖',{exact:true}).waitFor();
  await page.getByPlaceholder('模拟来信',{exact:false}).fill('此刻想抱抱星辰。');
  await click('预览提示词');await confirm();await page.getByText(/第 1 轮 · /).waitFor();
  await click('清空实验');await confirm();await page.getByText(/第 1 轮 · /).waitFor({state:'detached'});
  await page.getByPlaceholder('用关键词预览 B 站记忆').fill('银河');
  await click('查看记忆片段');await page.getByText('没有匹配的记忆。').waitFor();
  await click('查找记录');await page.getByText('暂无符合条件的记录。').first().waitFor();
  await go('models');await page.locator('progress').first().waitFor();await snap('usage');
  await page.getByLabel('主人推理档位').selectOption('high');
  await page.getByRole('button',{name:'固定选择',exact:true}).first().click();await confirm();
  await page.getByText('已固定 local').first().waitFor();
  await page.getByRole('button',{name:'跟随默认',exact:true}).first().click();await confirm();
  await page.getByText('已恢复跟随配置的默认顺序。').first().waitFor();
  const mix=page.locator('article').filter({hasText:'访客模型比例'}).first();
  await mix.getByPlaceholder('模型 A 的百分比').fill('30');
  await click('保存比例',mix);await confirm();
  await mix.getByText('local 30% · secondary 70%',{exact:true}).nth(1).waitFor();
  assert.equal(await mix.getByPlaceholder('模型 A 的百分比').inputValue(),'30');
  assert.equal(await mix.getByText(/还没有单独的比例规则/).count(),0);
  await snap('weights');
  await click('移除比例',mix);await confirm();
  await mix.getByText(/还没有单独的比例规则/).waitFor();
  console.log('PASS guest model share change and reset');

  await go('roles');
  await page.getByLabel('选择角色').selectOption('');
  await page.getByPlaceholder('角色名称',{exact:true}).fill('小夏');
  await page.getByPlaceholder('角色卡正文').fill('常去河边');
  await click('保存角色');await confirm();
  await page.locator('option[value="小夏"]').waitFor({state:'attached'});
  await page.getByLabel('选择角色').selectOption('小夏');
  await page.getByPlaceholder('新的角色名称').fill('夏天');
  await click('重命名');await confirm();
  await page.locator('option[value="夏天"]').waitFor({state:'attached'});
  await page.getByPlaceholder('输入当前模式的附加提示词').fill('短句交流');
  await click('保存提示词');await confirm();
  await page.getByText('提示词已更新。').waitFor();
  await click('恢复内置');await confirm();
  await page.getByText(/第 1 版 · /).first().waitFor();
  console.log('role rename, preset save and restore');
  await go('tasks');
  await page.getByPlaceholder('任务名称').fill('整理今天的日记');await click('添加');await confirm();
  await page.getByText('整理今天的日记',{exact:true}).waitFor();await click('完成');await confirm();
  await page.getByText('已完成',{exact:true}).waitFor();
  await go('messages');
  await page.getByPlaceholder('消息内容或素材编号').fill('这是一条不投递的预览');
  await click('预览消息');await confirm();
  await page.getByText(/仅预览，投递未开启/).waitFor();
  assert.equal(await page.getByRole('button',{name:'确认投递'}).count(),0);
  await go('tools');await page.getByPlaceholder('检索本机能力').fill('采集');
  await click('查询版本能力');await page.getByText('情绪采集',{exact:true}).first().waitFor();
  await page.getByText('插件装配',{exact:true}).waitFor({state:'detached'});
  await snap('release');await go('reviews');await snap('audit');
  await click('停止全部工作任务');await confirm();
  await page.getByRole('button',{name:'恢复任务申请',exact:true}).waitFor();
  await click('恢复任务申请');await confirm();
  await page.getByRole('button',{name:'停止全部工作任务',exact:true}).waitFor();
  console.log('worker pause and resume');
  await go('files');
  await page.getByPlaceholder('新文件路径').fill('notes/河畔.md');
  await page.getByPlaceholder('新建正文').fill('第一版河流记录');
  await click('创建文件');await confirm();await page.locator('.text-view').getByText('第一版河流记录').waitFor();
  await click('编辑');await page.getByPlaceholder('编辑文件内容').fill('第二版河流记录');
  await click('保存全文');await confirm();
  await page.getByText('第二版河流记录',{exact:true}).waitFor();
  await click('还原副本');await confirm();
  await page.locator('.text-view').getByText('第一版河流记录').waitFor();
  await page.getByLabel('本机文件').setInputFiles({name:'河流.csv',mimeType:'text/csv',buffer:Buffer.from('日期,河流\n2025,乌江')});
  await click('导入文件');await confirm();await click('查看表格');
  await page.locator('td').getByText('乌江').waitFor();await snap('files');
  const [download]=await Promise.all([page.waitForEvent('download'),click('下载')]);
  assert.equal(fs.readFileSync(await download.path(),'utf8'),'日期,河流\n2025,乌江');
  console.log('notes, edit, restore, csv upload + table + download');
  await go('desktop');await page.getByPlaceholder('本次任务名称').fill('整理河流笔记');
  await page.getByRole('checkbox',{name:'Word 文档'}).check();await click('申请权限');await confirm();
  await click('授权本次任务');await confirm();
  await click('新建空白文档');await confirm();await page.getByText('已完成 word_open。').waitFor();
  await page.getByPlaceholder('输入一个段落').fill('乌江观测记录');
  await click('插入段落');await confirm();await page.getByText('已完成 word_insert。').waitFor();
  await click('预览正文');await page.getByText(/normal.*乌江观测记录/).waitFor();
  await click('另存为 DOCX');await confirm();await page.getByText('文稿.docx',{exact:true}).waitFor();
  await snap('document');
  const [doc]=await Promise.all([page.waitForEvent('download'),click('下载')]);
  assert.equal(fs.readFileSync(await doc.path()).toString('ascii',0,2),'PK');
  fs.copyFileSync(await doc.path(),save+'/dashboard.docx');
  await click('暂停任务');await confirm();await click('恢复任务');await confirm();
  await click('结束任务');await confirm();await page.getByText('已结束',{exact:true}).waitFor();
  console.log('grant, Word, document download, pause, resume and finish');
  await go('plugins');await snap('modules');
  await click('重启');await confirm();await ready();
  await go('settings');
  await page.getByText('自然表达风格',{exact:true}).click();
  await click('保存设置');await confirm();
  await page.getByText('恢复上一版',{exact:true}).waitFor();
  assert.equal(JSON.parse(fs.readFileSync(file)).plugins.personality.style,false);
  await click('恢复上一版');await confirm();
  await page.getByText('已恢复上一个配置。',{exact:true}).waitFor();
  assert.equal(fs.readFileSync(file,'utf8'),initial);
  await go('media');
  await page.getByPlaceholder('每小时上限').fill('2');
  await click('保存语音规则');await confirm();
  await page.getByText('已保存语音回复规则。').first().waitFor();
  assert.equal(await page.getByPlaceholder('每小时上限').inputValue(),'2');
  await click('模拟语音请求');await page.getByText(/预判为文字 · 未发送/).first().waitFor();
  await click('检查并导入');await confirm();
  await page.getByLabel('本地配音每日字数上限').fill('203');
  await click('保存限额');await confirm();
  await page.getByText(/已用 0 \/ 203 字/).waitFor();
  await click('移除暂存');await confirm();
  await page.getByRole('button',{name:'移除暂存',exact:true}).waitFor({state:'hidden'});
  await click('移除');await confirm();
  await page.getByText(/请用 stage-voice 暂存/).waitFor();
  await click('恢复声音备份');await confirm();
  await page.getByLabel('本地配音每日字数上限').waitFor();
  await snap('voice-packs');
  await page.getByLabel('叫醒时间').fill('08:11');
  await click('设置叫醒');await confirm();
  await page.locator('pre').filter({hasText:/08:11/}).first().waitFor();
  await click('取消单次');await confirm();
  await page.getByText(/已取消 1 个叫醒/).waitFor();await page.getByPlaceholder('描述想拍的画面').fill('公园里的长椅');
  await click('预览场景');await confirm();await page.getByText('1 张',{exact:true}).waitFor();
  await click('查看');await page.locator('img.thumbnail').waitFor();
  await page.setViewportSize({width:390,height:844});
  for (const name of pages) {
    const text=await go(name);console.log('mobile',name,text);
    if (['home','chat','plugins'].includes(name)) await snap('mobile-'+name);
  }
  await go('settings');
  for (const [i,text] of ['重开服务','归档并重开'].entries()) {
    await click(text);await confirm();
    for (let retry=0;retry<100 && (err.match(/DENIA_READY/g)??[]).length<i+2;retry++) await new Promise(r=>setTimeout(r,80));
    assert.equal(err.match(/DENIA_READY/g).length,i+2);
    await go('home');
    await go('settings');
    await page.getByText(text,{exact:true}).waitFor();
  }
  console.log('PASS service reload and workspace rollover');
  await click('退出');await page.locator('#token').waitFor();
  assert.equal(await page.locator('#content').textContent(),'');
  assert.equal(await page.locator('#token').inputValue(),'');
  assert.deepEqual(errors,[]);
  console.log('PASS',pages.length*2,'viewports and interactive workflows');
} catch(error) {
  if (page) {
    await page.screenshot({path:save+'/failed.png',fullPage:true});
    console.error(await page.locator('body').innerText().then(t=>t.slice(-500)),errors);
  }
  throw error;
} finally {
  await browser?.close();
  if (app.exitCode===null) app.kill('SIGTERM');
  await close;
  model.closeAllConnections();model.close();
  assert.ok(!err.includes(token));
}
