import {test} from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';

test('lexicon suggestions need confirmed private examples, exact evidence and owner review, including batch changes',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const config={pluginCommands:true,plugins:{personality:{enabled:true,learn:true,research:true,style:false}}};
  const identity={provider:'example',self:'bot',owner:'me',groups:['room']};
  const phrase='我刚刚又在放空，今天想摸鱼一会';
  const prompts=[];
  let refused=false,meaning='短暂休息';
  const chat=async(input,opts)=>{
    if (opts?.json) {
      prompts.push(JSON.parse(input.at(-1).content));
      return JSON.stringify({words:[
        {word:'放空',meaning:'放松思绪',example:phrase},
        {word:'摸鱼',meaning,example:phrase},
        {word:'私密',meaning:'没有该用例',example:phrase},
        {word:'又在',meaning:'不真实',example:'又在伪造例句'},
        {word:'今天',meaning:'/forget',example:phrase},
      ]});
    }
    return '知道啦';
  };
  const app=await createDenia(config,()=>{if (refused) throw Error('lost');},()=>{},{identity,chat});
  t.after(()=>app.close());
  const ask=async s=>(await app.owner.command('/slang '+s,{confirm:true})).reply;
  const view=()=>app.owner.view('slang');
  await app.receive('群里的信息','g','group:room');
  refused=true;await assert.rejects(app.receive('未确认的消息'));refused=false;
  assert.match(await ask('extract'),/没有已确认/);
  await app.receive(phrase);
  await app.receive('测试编号 123456789');
  assert.match(await ask('extract'),/待主人审核/);
  assert.deepEqual(prompts[0].examples,[phrase]);
  assert.equal(view().entries.length,2);
  assert.ok(view().entries.every(e=>e.status==='candidate'));
  await ask('batch-approve 放空 不存在');
  assert.ok(view().entries.every(e=>e.status==='candidate'));
  const before=view().revision;
  meaning='工作时暂歇';
  await ask('research 摸鱼');
  assert.equal(app.owner.view('slang',{query:'摸鱼'}).entries[0].meaning,meaning);
  await ask('batch-approve 放空 摸鱼');
  assert.ok(view().entries.every(e=>e.status==='confirmed'));
  meaning='其他解释';
  assert.match(await ask('research 摸鱼'),/不变/);
  await ask('clear '+before);
  assert.equal(view().entries.length,2);
  await ask('batch-delete 摸鱼 放空');
  assert.equal(view().entries.length,0);
  await ask('extract');
  await ask('batch-reject 摸鱼 放空');
  assert.ok(view().entries.every(e=>e.status==='rejected'));
  await ask('clear '+view().revision);
  assert.match(await ask('extract'),/没有已确认/);
  await app.receive(phrase);await app.receive('/forget');
  assert.match(await ask('research 摸鱼'),/没有已确认/);
});
