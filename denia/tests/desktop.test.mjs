import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome,localServer} from './fixture.mjs';
import {office} from '../src/io/office.mjs';
import {wordDocument,editDocument,openDocument} from '../src/addons/desktop/word.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');

test('desktop task requires scoped grant, suspends across restart, edits Word locally and transfers a verified working copy',async t=>{
  let at=Date.now();
  t.mock.method(Date,'now',()=>at);
  const config={pluginCommands:true,plugins:{desktop:{enabled:true,features:['word','write','read'],minutes:5},
    workspace:{enabled:true,create:true,capture:true}}};
  const start=()=>createDenia(config,()=>{});
  let app=await start();
  t.after(()=>app.close());
  const run=async text=>(await app.owner.command('/pc '+text,{confirm:true})).reply;
  const task=()=>app.owner.view('desktop').task;
  const step=async cmd=>{
    const proposal=await run(cmd);
    assert.match(proposal,/\/pc confirm/);
    return run('confirm '+proposal.split(' ').at(-1));
  };
  assert.match(await run('begin gui 未授权'),/未获/);
  assert.match(await run('begin read,write,word 独立文稿'),/grant/);
  const id=task().id;
  assert.match(await run('read a.txt'),/未获/);
  assert.match(await run('grant wrong'),/未获/);
  assert.match(await run('grant '+id),/授权/);
  await run('mkdir doc');
  await run('write doc/a.md # 标题\\n第一段');
  await run('append doc/a.md \\n第二段');
  assert.match(await run('read doc/a.md'),/标题\n第一段\n第二段/);
  assert.match(await run('write ../other.txt x'),/未完成/);
  assert.match(await step('move doc/a.md doc/b.md'),/完成/);
  assert.match(await run('read doc/a.md'),/未完成/);
  await run('word_open doc/b.md');
  await run('word_insert end 更多 & 细节 <示例>');
  await run('word_replace 第一 => 首');
  await run('word_style 2 quote');
  assert.match(await run('word_read'),/\[quote\] 首段/);
  await run('word_save doc/brief.docx');
  assert.match(await run('word_save doc/brief.docx'),/未完成/);
  const content=app.owner.view('desktop-file',{path:'doc/brief.docx'}).bytes;
  assert.match(office(Buffer.from(content,'base64'),'.docx'),/标题\n首段\n第二段\n更多 & 细节 <示例>/);
  assert.match(await step('export doc/brief.docx'),/inbox\/brief.docx/);
  assert.equal(app.owner.view('download',{path:'inbox/brief.docx'}).bytes,content);
  assert.match(await step('import inbox/brief.docx 复件.docx'),/已完成/);
  await app.close();app=await start();
  assert.equal(task().state,'paused');
  assert.match(await run('word_read'),/未获/);
  await run('resume '+id);
  assert.match(await run('word_read'),/第二段/);
  at+=300001;
  assert.match(await run('word_read'),/未获/);
  assert.equal(task().state,'expired');
  await app.receive('/forget');
  assert.equal(task(),null);
  assert.deepEqual(app.owner.view('desktop').files,[]);
});
test('local GUI gateway only receives approved typed actions, drops expired or uncertain requests and prevents replay',async t=>{
  process.env.DENIA_SERVICE_PC='local-test-only-desktop';
  t.after(()=>{delete process.env.DENIA_SERVICE_PC;});
  const server=await localServer(t,({data})=>({ok:true,task:data.task,id:data.type==='key'?'wrong':data.id,message:'界面确认'}));
  const app=await createDenia({pluginCommands:true,plugins:{desktop:{enabled:true,features:['apps','gui'],applications:['docs'],
    sites:['example.invalid'],gateway:{endpoint:server.base+'/apply',tokenEnv:'DENIA_SERVICE_PC'}}}},()=>{},()=>{},
    {identity:{provider:'demo',self:'desk',owner:'me'}});
  t.after(()=>app.close());
  const run=async text=>(await app.owner.command('/pc '+text,{confirm:true})).reply;
  await run('begin apps,gui 打开本地编辑器');
  const id=app.owner.view('desktop').task.id;
  await run('grant '+id);
  for (const cmd of ['open_app shell','open_url docs file:///bad','open_url docs https://other.invalid','mouse docs 200 4096',
    'key docs Alt+F4','ui_type docs ../../file something','write file.txt test','shutdown now']) assert.match(await run(cmd),/未获/);
  assert.equal(server.calls.length,0);
  const toDiscard=await run('ui_type docs title 未确认的输入');
  const stepId=toDiscard.split(' ').at(-1);
  assert.equal(app.owner.view('desktop').pending,undefined);
  assert.equal(app.owner.view('desktop-approval').pending.id,stepId);
  assert.match(await run('discard '+stepId),/已撤销/);
  assert.equal(app.owner.view('desktop-approval').pending,null);
  assert.match(await run('confirm '+stepId),/未获/);
  const pending=await run('ui_type docs title 编辑本地文稿');
  assert.match(pending,/confirm/);
  assert.equal(server.calls.length,0);
  const confirm='confirm '+pending.split(' ').at(-1);
  assert.match(await run(confirm),/界面确认/);
  assert.match(await run(confirm),/未获/);
  assert.deepEqual(server.calls[0].data.params,{app:'docs',control:'title',text:'编辑本地文稿'});
  assert.equal(server.calls[0].headers.authorization,'Bearer local-test-only-desktop');
  const key=await run('key docs Enter');
  assert.match(await run('confirm '+key.split(' ').at(-1)),/暂停/);
  assert.equal(app.owner.view('desktop').task.state,'paused');
  assert.equal(server.calls.length,2);
});
test('editable document round trips entities, preserves paragraphs and bounds replace amplification',()=>{
  const bytes=wordDocument([{style:'normal',text:'a & <b> " \''},{style:'code',text:'正文字段'}]);
  assert.deepEqual(openDocument('demo.docx',bytes).map(p=>p.text),['a & <b> " \'','正文字段']);
  assert.throws(()=>editDocument([{style:'title',text:'a'.repeat(60000)}],'word_replace',['a','=>','b'.repeat(300)]));
  assert.throws(()=>wordDocument([{style:'missing',text:'no'}]));
});
