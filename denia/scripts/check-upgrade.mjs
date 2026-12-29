// Supply a trusted 0.5.0 source checkout. Never supply an actual data folder.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

process.umask(0o077);
const here=fileURLToPath(new URL('../',import.meta.url));
const [input,extra]=process.argv.slice(2);
if (!input || extra) throw Error('Usage: node scripts/check-upgrade.mjs <trusted 0.5 denia source folder>');
const old=fs.realpathSync(input);
const pkg=JSON.parse(fs.readFileSync(path.join(old,'package.json'),'utf8'));
assert.equal(pkg.name,'denia-standalone');
assert.equal(pkg.version,'0.5.0');

async function exercise() {
  const assert=(await import('node:assert/strict')).default;
  const net=await import('node:net');
  const deny=()=>{throw Error('OFFLINE_CHECK');};
  net.Socket.prototype.connect=net.Server.prototype.listen=globalThis.fetch=deny;
  const {createDenia}=await import('./src/core.mjs');
  const stage=process.env.STAGE;
  const current=['upgrade','restart'].includes(stage);
  const sent=[];
  const prompts=[];
  const app=await createDenia({life:true,evolution:current,pluginCommands:true,plugins:{voice:{enabled:true}}},
    (key,text)=>{
      if (text.includes('回执丢失')) throw Error('missing receipt');
      sent.push([key,text]);
    },undefined,{chat:async messages=>{prompts.push(messages);return '已看见'+messages.at(-1).content;},
      identity:{provider:'fixture',self:'bot',owner:'owner',peers:['peer']}});
  const history=()=>JSON.stringify(app.reads['/api/socialV2/history']());
  const notes=()=>app.reads['/api/socialV2/memory']().notes;
  try {
    if (stage==='seed') {
      await app.receive('/remember 湖畔旧笔记','old-1');
      await app.receive('旧会话蓝帆船','old-2');
      await assert.rejects(app.receive('回执丢失','old-3'));
      await app.receive('访客私有问答','old-4','private:peer');
      await app.respond('语音旧消息',{requestId:'old-5'});
    } else {
      assert.match(history(),/旧会话蓝帆船/);
      assert.match(history(),/语音旧消息/);
      assert.doesNotMatch(history(),/回执丢失|访客私有问答/);
      assert.deepEqual(notes(),stage==='restart'?['新笔记','湖畔旧笔记']:['湖畔旧笔记']);
      for (const key of ['old-2','old-3']) await app.receive('重复',key);
      await assert.rejects(app.respond('重复',{requestId:'old-5'}),/DUPLICATE_EVENT/);
      assert.deepEqual(sent,[]);
      assert.equal(prompts.length,0);
      if (stage==='upgrade') {
        assert.equal(app.owner.view('sessions').active,'main');
        assert.equal(app.owner.view('timeline').length,2);
        await app.receive('/remember 新笔记','new-1');
        await app.receive('独立版本新消息','new-2');
        assert.match(JSON.stringify(prompts.at(-1)),/旧会话蓝帆船/);
        assert.doesNotMatch(JSON.stringify(prompts.at(-1)),/回执丢失|访客私有问答/);
      } else if (stage==='restart') {
        assert.match(history(),/独立版本新消息/);
        await app.receive('重复','new-2');
        assert.deepEqual(sent,[]);
      } else {
        assert.doesNotMatch(history(),/独立版本新消息/);
        await app.receive('原始版本继续工作','rollback');
        assert.match(history(),/原始版本继续工作/);
      }
    }
    console.log(JSON.stringify({stage,version:app.reads['/api/socialV2/owner/version']().version,
      turns:app.reads['/api/socialV2/history']().length/2,notes:notes().length}));
  } finally {await app.close();}
}

function fingerprints(folder) {
  return fs.readdirSync(folder,{recursive:true}).sort().flatMap(name=>{
    const file=path.join(folder,name);
    return fs.lstatSync(file).isFile()?[[name,createHash('sha256').update(fs.readFileSync(file)).digest('hex')]]:[];
  });
}
const root=fs.mkdtempSync(path.join(os.tmpdir(),'denia-upgrade-'));
const previous=path.join(root,'previous'),copy=path.join(root,'copy'),restored=path.join(root,'restored');
function run(cwd,stage,home) {
  const result=spawnSync(process.execPath,['--input-type=module','-e','await ('+exercise.toString()+')()'],{
    cwd,stdio:['ignore','inherit','inherit'],timeout:60000,env:{PATH:process.env.PATH,HOME:root,TMPDIR:root,
      TZ:'UTC',DENIA_HOME:home,DENIA_DISABLE_BG_WATCH:'1',STAGE:stage}});
  if (result.error) throw result.error;
  assert.equal(result.status,0,stage);
}
try {
  run(old,'seed',previous);
  const backup=fingerprints(previous);
  fs.cpSync(previous,copy,{recursive:true});
  assert.deepEqual(fingerprints(copy),backup);
  run(here,'upgrade',copy);
  run(here,'restart',copy);
  fs.cpSync(previous,restored,{recursive:true});
  assert.deepEqual(fingerprints(restored),backup);
  run(old,'rollback',restored);
  assert.deepEqual(fingerprints(previous),backup);
  console.log(JSON.stringify({offline:true,originalUnchanged:true,files:backup.length}));
} finally {
  fs.rmSync(root,{recursive:true,force:true,maxRetries:2});
}
