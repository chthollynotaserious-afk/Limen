import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {localServer,temporaryHome} from './fixture.mjs';

temporaryHome({after});
test('billing checks exact account twice and consumes the QR request before the local response',async t=>{
  const {createDenia}=await import('../src/core.mjs');
  let account='example101',amountError=true,balance=20;
  const sent=[],pictures=[];
  const tokenEnv='DENIA_SERVICE_BILLING';
  process.env[tokenEnv]='test-account-adapter';
  t.after(()=>delete process.env[tokenEnv]);
  const {base,calls}=await localServer(t,({headers,data})=>{
    assert.equal(headers.authorization,'Bearer test-account-adapter');
    if (data.platform==='deepseek') return {ok:true,currency:'CNY',total:31,toppedUp:30,granted:1,available:true};
    if (data.action==='balance') return {ok:true,account,available:balance,currency:'CNY'};
    if (data.action==='status') return {ok:true,account};
    if (data.action==='request-code') return {ok:true,account,currency:'CNY',ref:data.ref,amount:data.amount+(amountError?1:0),
      paymentUrl:'https://qr.alipay.com/denia-fixture-only'};
    return {ok:false};
  });
  const cfg={pluginCommands:true,plugins:{'billing-watch':{enabled:true,backgroundWatch:false,
    gateway:{endpoint:base+'/provider',deepseek:true,account,tokenEnv,orders:true,maxAmount:50}}}};
  const app=await createDenia(cfg,(_,s)=>sent.push(s),undefined,{sendMedia:(_,item)=>pictures.push(item)});
  t.after(()=>app.close());
  const ask=async s=>{await app.receive(s);return sent.at(-1);};
  const code=s=>s.match(/\/充值 确认 [a-f0-9]{8}/)?.[0];
  const orders=()=>calls.filter(c=>c.data.action==='request-code');
  assert.match(await ask('/余额'),/31\.00[^]*20\.00/);
  assert.match(await ask('/充值 千问 52'),/暂未开放/);
  const first=code(await ask('/充值 千问 10'));
  assert.ok(first);
  assert.doesNotMatch(sent.at(-1),/example101/);
  assert.match(await ask('/充值 确认'),/无效/);
  account='example201';
  assert.match(await ask(first),/账户已改变/);
  assert.equal(orders().length,0);
  account='example101';
  const bad=code(await ask('/充值 千问 10'));
  assert.match(await ask(bad),/不会自动重试/);
  await ask(bad);
  assert.equal(orders().length,1);
  assert.equal(pictures.length,0);
  amountError=false;
  const second=code(await ask('/充值 千问 15'));
  assert.match(await ask(second),/订单已创建/);
  assert.equal(pictures.length,1);
  assert.equal(pictures[0].buffer.subarray(1,4).toString(),'PNG');
  await ask(second);
  assert.equal(orders().length,2);
  balance=35;
  await ask('/余额');
  assert.match(await ask('/充值 状态'),/已到账/);
  assert.ok(calls.every(c=>['balance','status','request-code'].includes(c.data.action)));
});

test('private CLI uses a dedicated home without inheriting runtime secrets and never accepts arbitrary arguments',async t=>{
  const {billingProvider}=await import('../src/plugins/billing-watch/providers.mjs');
  const {isAllowedPaymentLink}=await import('../src/plugins/billing-watch/billing-watch.js');
  for(const url of ['https://qr.alipay.com:7000/order','https://a@qr.alipay.com/','https://qr.alipay.com/\nextra','http://qr.alipay.com/'])
    assert.equal(isAllowedPaymentLink(url),false);
  const dir=fs.mkdtempSync(path.join(process.env.DENIA_HOME,'provider-'));
  fs.writeFileSync(path.join(dir,'qianwen'),"#!/bin/sh\n[ -z \"$DENIA_HOME\" ] || exit 9\ncase $1 in auth) echo '{\"user\":{\"aliyunId\":\"123456\"}}';; billing) echo 'https://qr.alipay.com/denia-fixture';; esac\n",{mode:0o700});
  const ctx={config:{network:true,qwenCli:{account:'123456',orders:true}},
    state:{resolvePath:name=>path.join(dir,name)},signal:new AbortController().signal,onDispose:fn=>t.after(fn)};
  const service=billingProvider(ctx);
  assert.equal((await service.runQwen(['auth','status','--format','json'])).code,0);
  assert.equal((await service.runQwen(['auth','other'])).code,1);
  assert.equal((await service.startQwenRecharge(10,'test')).ok,true);
  assert.equal((await service.startQwenRecharge(210,'test')).ok,false);
});
