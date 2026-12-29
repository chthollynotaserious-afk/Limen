import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {zip} from './fixture-media.mjs';
import {temporaryHome} from './fixture.mjs';
import {archive,table} from '../src/addons/workspace/archive.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';

temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const identity={provider:'edition',self:'self',owner:'owner',peers:['peer']};
const config={pluginCommands:true,plugins:{workspace:{enabled:true,create:true,capture:true,pickup:true,
  peers:['private:peer'],revisions:true,retentionDays:1}}};
const start=()=>createDenia(config,()=>{},()=>{},{identity,sendMedia:async()=>{}});

test('ZIP and table readers reject malformed, linked, encrypted or oversized records and parse escaped fields',()=>{
  for (const name of ['../bad.txt','folder/./bad.txt','/bad.txt','a\\b.txt','C:bad.txt','密钥/secret.yml','.hidden.txt'])
    assert.throws(()=>archive(zip(name,'x')));
  for (const opts of [{link:true},{flags:1},{maxSize:2097153},{corrupt:true},{maxSize:2}])
    assert.throws(()=>archive(zip('read.txt','x'.repeat(1200),opts)).read('read.txt'));
  assert.throws(()=>archive(zip('other.zip','test')).read('other.zip'));
  assert.throws(()=>archive(zip('read.txt','abc').subarray(0,-1)));
  assert.deepEqual(table('列名\t值\r\n甲\t"一\r\n二"\n乙\t"双""引号"\n','\t'),{
    header:['列名','值'],rows:[['甲','一\r\n二'],['乙','双"引号']],total:2,start:1});
  for (const text of ['x\n"1','a\n"aa"x','1,"a"x\n','a,b\nb"ad','',','.repeat(128)]) assert.throws(()=>table(text));
});

test('old revisions survive restart, cannot replace existing names, expire, and pickup locks block all mutations',async t=>{
  let now=Date.now(); t.mock.method(Date,'now',()=>now);
  let app=await start();
  t.after(()=>app.close());
  const write=o=>app.owner.change('files',o);
  const view=data=>app.owner.view('files',data);
  const path='notes/报告.md',dest='notes/改名.md';
  const old=await write({action:'create',path,content:'开始'});
  const changed=await write({action:'append',path,sha:old.sha,content:'下一行'});
  assert.equal(view({path}).text,'开始下一行');
  await assert.rejects(write({action:'replace',path,sha:old.sha,content:'旧版替换'}));
  await assert.rejects(write({action:'move',path,sha:changed.sha,dest:'outbox/d.md'}));
  await write({action:'move',path,sha:changed.sha,dest});
  await write({action:'remove',path:dest,sha:changed.sha});
  await app.close();app=await start();
  assert.equal(view({action:'history'}).length,3);
  const id=view({action:'history'}).at(-1).id;
  const restore={action:'restore',id,dest:'notes/恢复.md'};
  await assert.rejects(write({...restore,dest:path}));
  const copy=await write(restore);
  assert.equal(view({path:copy.path}).text,'开始');
  await assert.rejects(write(restore));
  const out='outbox/公开.md';
  await write({action:'publish',path:copy.path,dest:out});
  const issue=await app.owner.command('/files issue private:peer '+out,{confirm:true});
  assert.match(issue.reply,/发送/);
  for (const action of ['replace','append','move','remove'])
    await assert.rejects(write({action,path:out,sha:copy.sha,dest:'outbox/二.md',content:'修改'}));
  now+=86400001;
  assert.deepEqual(view({action:'history'}),[]);
  assert.equal(view({path:out}).text,'开始');
  await assert.rejects(write({...restore,dest:'notes/第三份.md'}));
  await app.receive('/forget');
});

test('only reviewed operations create notes from checked ZIP members, with bounded and revocable result handles',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const app=await start();
  const opts={ownerData:true,proposals:true,scopes:['workspace']};
  const rpc=mcpServer(app,opts),other=mcpServer(app,opts);
  t.after(async()=>{rpc.close();other.close();await app.close();});
  const path='inbox/本地.zip',entry='资料/表.csv',dest='notes/表.csv';
  const bytes=zip(entry,'id,text\n'+Array.from({length:160},(_,i)=>i+','+'文'.repeat(105)+(i===150?'重点':'')).join('\n'));
  const {sha}=await app.owner.change('files',{action:'capture',name:'本地.zip',bytes:bytes.toString('base64')});
  let id=0;
  const call=async(name,args,client=rpc)=>{
    const {result}=await client.handle({jsonrpc:'2.0',id:id++,method:'tools/call',params:{name,arguments:args}});
    if (!result || result.isError) return null;
    return JSON.parse(result.content[0].text);
  };
  assert.equal((await call('fs_archive_list',{path})).files[0].path,entry);
  assert.equal((await call('fs_archive_read',{path,entry})).part,1);
  assert.equal(await call('fs_archive_read',{path,entry:'bad.txt'}),null);
  const extract=await call('fs_archive_extract',{entry,path,dest,sha});
  assert.equal(await call('fs_stat',{path:dest}),null);
  assert.match((await app.owner.command('/review approve '+extract.id,{confirm:true})).reply,/已提取/);
  assert.equal((await call('fs_csv_read',{path:dest,start:5,limit:1})).rows[0][0],'4');
  const bulk=()=>call('fs_csv_read',{path:dest,limit:200});
  const page=await bulk();
  assert.equal(page.readWith,'fs_read_retention');
  const ref={id:page.id};
  assert.equal(await call('qq_read_retention',ref),null);
  assert.equal(await call(page.readWith,ref,other),null);
  const matches=await call(page.readWith,{...ref,keyword:'重点'});
  assert.equal(matches.items.length,1);
  assert.match(matches.items[0].text,/重点/);
  assert.equal((await call(page.readWith,{...ref,startLine:2,endLine:3})).items.length,2);
  now+=300001;
  assert.equal(await call(page.readWith,ref),null);
  const fresh=await bulk();
  await app.receive('/forget');
  assert.equal(await call(page.readWith,{id:fresh.id}),null);
  assert.deepEqual(await call('denia_file_history',{}),[]);
});
