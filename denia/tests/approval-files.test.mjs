import {test,after} from 'node:test';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {localServer,temporaryHome} from './fixture.mjs';
import {reviewClient} from './approval-fixture.mjs';
import {zip} from './fixture-media.mjs';
import {office} from '../src/io/office.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const identity={provider:'review',owner:'10001',self:'20002',peers:['30003']};
const fail=()=>assert.fail('Unexpected send');

test('desktop tool approvals perform scoped file, Word and companion steps with distinct operator confirmations',async t=>{
  const bytes='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=';
  const {base,calls}=await localServer(t,({data})=>({ok:true,task:data.task,id:data.id,state:'running',bytes,message:'模拟端确认'}));
  process.env.DENIA_SERVICE_TEST_PC=randomUUID();
  t.after(()=>delete process.env.DENIA_SERVICE_TEST_PC);
  const features=['read','write','word','apps','gui'];
  const desktop={enabled:true,features,applications:['editor','arknights','maa'],sites:['example.org'],daily:true,
    gateway:{endpoint:base+'/apply',tokenEnv:'DENIA_SERVICE_TEST_PC'}};
  const app=await createDenia({pluginCommands:true,plugins:{desktop}},fail,undefined,{identity});
  const {run,call,approve,covered}=reviewClient(t,app);
  const request=await approve('pc_task_begin',/\/pc grant /,{features});
  assert.equal(app.owner.view('desktop').task.state,'waiting');
  assert.match(await run('/pc grant '+request.split(' ').at(-1)),/已授权/);
  await approve('pc_task_note',/已记录/);
  await approve('pc_make_dir',/已完成 mkdir/,{path:'notes'});
  await approve('pc_write_text',/已完成 write/,{text:'测试'});
  await approve('pc_append_text',/已完成 append/);
  const move=await approve('pc_move',/\/pc confirm /,{from:'notes/test.txt'});
  assert.match(await run('/pc confirm '+move.split(' ').at(-1)),/已完成 move/);
  assert.equal(await call('pc_read_text',{path:'b.txt'}),'测试你好呀');
  await approve('pc_word_open',/已完成 word_open/,{path:'b.txt'});
  await approve('pc_word_insert',/已完成 word_insert/);
  await approve('pc_word_replace',/已完成 word_replace/,{to:'确认'});
  await approve('pc_word_style',/已完成 word_style/,{style:'title'});
  assert.match(await call('pc_word_read'),/1 \[title\] 确认你好呀/);
  await approve('pc_word_save',/已完成 word_save/);
  const doc=app.owner.view('desktop-file',{path:'x.docx'}).bytes;
  assert.equal(office(Buffer.from(doc,'base64'),'.docx'),'确认你好呀\n你好呀\n');
  assert.equal(calls.length,0);
  for (const op of ['open_app','watch_app','watch_status','screenshot','ui_snapshot','ui_click','open_doc',
    'ui_type','open_url','key','mouse','close_app','arknights_daily']) {
    const count=calls.length;
    const step=await approve('pc_'+op,/\/pc confirm /);
    assert.equal(calls.length,count,op);
    const confirm='/pc confirm '+step.split(' ').at(-1);
    assert.match(await run(confirm),op==='screenshot'?/预览已更新/:/模拟端确认/,op);
    assert.match(await run(confirm),/未获/);
    assert.equal(calls.length,count+1,op);
    assert.equal(calls.at(-1).data.type,op);
    assert.equal(calls.at(-1).data.params.app,op==='arknights_daily'?'arknights':'editor');
  }
  await approve('pc_task_finish',/done/);
  assert.equal((await call('pc_task_status')).task.state,'done');
  covered('desktop');
});

test('workspace tool approvals use current file digests, safe paths and version IDs through deletion and restore',async t=>{
  const workspace={enabled:true,create:true,revisions:true,capture:true,pickup:true,peers:['private:30003']};
  const app=await createDenia({pluginCommands:true,plugins:{workspace}},fail,undefined,{identity,sendMedia:fail});
  const {approve,call,covered}=reviewClient(t,app);
  await approve('workspace_create',/已创建/);
  await approve('fs_write',/已创建/);
  await approve('denia_create_note',/已创建/);
  const original=await call('fs_stat');
  await approve('fs_append',/已更新/,{sha:original.sha,content:'一二三'});
  const current=await call('fs_stat');
  assert.notEqual(current.sha,original.sha);
  await approve('fs_remove',/未完成/,{sha:original.sha});
  await approve('qq_publish_outbox_doc',/已发布/);
  await approve('qq_issue_file_pickup',/仅限 private:30003/,{fileId:'outbox/test.txt'});
  await approve('fs_move',/已更新/,{sha:current.sha});
  await approve('fs_remove',/已删除/,{path:'notes/next.txt',sha:current.sha});
  const history=await call('denia_file_history');
  const item=history.find(f=>f.sha===original.sha);
  await approve('denia_file_restore',/已恢复/,{id:item.id});
  assert.equal((await call('fs_stat',{path:'notes/next.txt'})).sha,original.sha);
  const {sha}=await app.owner.change('files',{action:'capture',name:'test.zip',bytes:zip('t.txt','解压').toString('base64')});
  await approve('fs_archive_extract',/已提取/,{sha,dest:'notes/from-zip.txt'});
  assert.equal((await call('fs_read',{path:'notes/from-zip.txt'})).text,'解压');
  covered('workspace');
});
