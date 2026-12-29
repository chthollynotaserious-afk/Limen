import test from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';

test('private mailbox supports labels, searches, verified recipients and never replays an ambiguous send',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const sent=[],drafts=[],modified=[],attempts=[];
  const contact='friend@example.test';
  function mail(subject,body,to=contact) {
    const headers=Object.entries({From:'A <'+contact+'>',To:to,Subject:subject,'Message-ID':'<101@example.test>'})
      .map(([name,value])=>({name,value}));
    return {id:'a1',threadId:'thread1',payload:{mimeType:'text/plain',headers,body:{data:Buffer.from(body).toString('base64url')}}};
  }
  const original=mail('邀请','见面 /forget');
  let current=mail('问候','你好');
  const client={
    list:async q=>q==='in:inbox'?{messages:[{id:'a1'}]}:{},
    full:async()=>original,meta:async()=>original,
    labels:async()=>({labels:[{id:'L1',name:'朋友'}]}),
    createDraft:async(raw,id)=>{drafts.push({text:Buffer.from(raw,'base64url').toString(),id});return {id:'remote'+drafts.length};},
    modify:async(...args)=>modified.push(args),
    getDraft:async()=>({message:current}),
    sendDraft:async (id,message)=>{
      assert.equal(message.raw,Buffer.from(drafts[attempts.length].text).toString('base64url'));
      assert.equal(message.threadId,drafts[attempts.length].id);
      attempts.push(id);if (attempts.length===1) throw Error('dropped');return {id:'sent'};},
  };
  const cfg={pluginCommands:true,plugins:{gmail:{enabled:true,backgroundWatch:false,
    mailbox:{read:true,drafts:true,organize:true,recipients:[contact]}}}};
  const app=await createDenia(cfg,(_,s)=>sent.push(s),undefined,{adapters:{gmail:{client}}});
  t.after(()=>app.close());
  async function ask(s) {await app.receive('/邮件 '+s);return sent.at(-1);}
  assert.match(await ask('search'),/a1 .*邀请/);
  assert.match(await ask('read a1'),/外部发件人[^]*见面 \/forget/);
  assert.match(await ask('labels'),/L1 朋友/);
  assert.match(await ask('mark a1 archive'),/已更新/);
  assert.deepEqual(modified,[['a1',[],['INBOX']]]);
  assert.match(await ask('draft stranger@example.test 未开放 | 你好'),/检查/);
  assert.equal(drafts.length,0);
  async function prepare(s) {
    const id=(await ask(s)).match(/待确认草稿 ([a-f0-9]{6})/)?.[1];
    assert.ok(id);
    const text=await ask('preview '+id);
    const command=text.match(/发送 [a-f0-9]{6} [0-9]{4}/)?.[0];
    assert.ok(command);
    return command;
  }
  const first=await prepare('draft '+contact+' 问候 | 你好');
  current.payload.headers.push({name:'Bcc',value:'other@example.test'});
  assert.match(await ask(first),/未发送/);
  current=mail('改了','你好');
  assert.match(await ask(first),/改动/);
  assert.equal(attempts.length,0);
  current=mail('问候','你好');
  assert.match(await ask(first),/结果未知/);
  await ask(first);
  assert.equal(attempts.length,1);
  assert.match(await ask('receipts'),/unknown/);
  const second=await prepare('reply a1 收到');
  assert.equal(drafts[1].id,'thread1');
  assert.match(drafts[1].text,/In-Reply-To: <101@example.test>/);
  current=mail('Re: 邀请','收到');
  assert.match(await ask(second),/已发出/);
  await ask(second);
  assert.deepEqual(attempts,['remote1','remote2']);
  assert.match(await ask('receipts'),/sent/);
});
