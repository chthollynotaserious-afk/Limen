import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url));
const main = path.join(root, 'main.mjs');
const ids = ['bili','billing-watch','diary-dream','gmail','human-handoff','local-work','nlr',
  'selfie','train-pipeline','twitter','voice','wake-call','web-explore'];
const plugins = Object.fromEntries(ids.map(id => [id, { enabled: true }]));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'denia-only-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { DENIA_HOME: dir, HOME: dir, USERPROFILE: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TZ: 'Europe/London' };
  function configure(data) { fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(data)); }
  function run(input) {
    return spawnSync(process.execPath, [main], { input: input.join('\n') + '\n', cwd: dir, env, encoding: 'utf8', timeout: 12000 });
  }
  return { dir, env, configure, run };
}

test('fresh process, private store, 13 active plugins, LifeSim, restart and forget', t => {
  const { run, configure } = fixture(t);
  function lines(...args) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /TURN_FAILED/);
    return result.stdout.trim().split('\n').map(line => JSON.parse(line).text);
  }
  assert.equal(JSON.parse(lines('/status')[0]).activeCount, 0);
  configure({ life: true, plugins });
  const [status, life, saved] = lines('/status','/life','/remember paper boat');
  assert.equal(JSON.parse(status).activeCount, 13);
  assert.ok(JSON.parse(life).activity);
  assert.ok(saved);
  assert.deepEqual(lines('/memory'), ['paper boat']);
  assert.match(lines('/recall boat')[0], /paper boat/);
  assert.doesNotMatch(lines('/forget','/memory','/recall boat').slice(1).join(' '), /paper boat/);
  configure({ plugins: { typo: { enabled: true } } });
  assert.notEqual(run(['/status']).status, 0);
});

test('real host registration, route authorization, command, hooks and cleanup', async t => {
  const { dir } = fixture(t);
  process.env.DENIA_HOME = dir;
  const { createDenia } = await import('../src/core.mjs');
  const replies = [];
  const core = await createDenia({ plugins, pluginCommands: true }, async (_, text) => replies.push(text));
  t.after(() => core.close());
  const { host } = core;
  assert.equal(host.status().routeCount, 58);
  for (const path of ["/api/voice/packs/sample","/api/voice/packs/restore"]) {
    assert.ok(host.listRoutes().some(r=>r.path===path && r.method==="POST" && r.pluginId==="voice"));
  }
  for (const id of ids) {
    const p = host.getPluginInstance(id);
    assert.ok(p, id);
    if (p.isActive) assert.equal(p.isActive(), true, id);
  }
  async function route(pathname, method, body, authorized) {
    let response;
    await host.handleHttpRoute({
      req: { method, headers: {} }, url: { pathname }, readBody: async () => body,
      sendJson: (data, status = 200) => { response = { data, status }; },
    }, authorized ? { ownerRouteAuth: () => ({ ok: true }), consoleRouteAuth: () => ({ok:true}) } : {});
    return response;
  }
  const api = '/api/socialV2/local-work/';
  assert.equal((await route(api + 'status','GET')).status, 403);
  assert.equal((await route(api + 'status','GET',null,true)).data.enabled, true);
  assert.equal((await route(api + 'wish','POST',{ kind:'digest', note:'整理今日读书笔记' },true)).data.ok, true);
  for (const id of ['twitter', 'web-explore', 'bili']) {
    assert.equal((await route('/api/'+id+'/status','GET')).status,403);
    const { data } = await route('/api/' + id + '/status','GET',null,true);
    assert.equal(id === 'bili' ? data.enabled : data.ok, true, id);
  }
  const comm = await route('/api/communication/status','GET',null,true);
  assert.equal(comm.data.ok, true);
  assert.equal(comm.data.adapters.qq.dryRun, true);
  const { listenLocal, pluginReads } = await import('../src/console.mjs');
  const token = randomUUID();
  assert.equal(host.listRoutes().length, 58);
  await assert.rejects(listenLocal(core,0,'short'), /CONSOLE_CONFIG/);
  const httpApi = await listenLocal(core,0,token);
  try {
    const url = 'http://127.0.0.1:' + httpApi.port;
    const headers = { authorization: 'Bearer ' + token };
    assert.equal((await fetch(url + '/api/status')).status,403);
    assert.equal((await fetch(url + '/api/status',{ headers: { ...headers, 'x-agent-call': '1' } })).status,403);
    assert.equal((await fetch(url + '/api/status',{ headers, method: 'POST' })).status,405);
    assert.equal((await fetch(url + '/api/restart',{ headers })).status,404);
    for (const name of [...Object.keys(core.reads), ...pluginReads]) {
      const res = await fetch(url + name,{ headers });
      assert.equal(res.status,200,name);
      assert.ok(await res.json());
    }
  } finally { await httpApi.close(); }
  assert.equal(host.getStatusHook('diaryDream').active, true);
  assert.equal(host.getStatusHook('humanHandoff').pendingCount, 0);
  assert.equal(host.getPluginInstance('twitter').status().activeTimer, false);
  await import('../src/plugins/selfie/src/selfie-orchestrator.mjs');
  await import('../src/plugins/train-pipeline/train-pipeline-cli.mjs');
  await core.receive('/训练 状态');
  assert.ok(replies.length);
  assert.doesNotMatch(replies[0], /未知命令|插件命令失败/);
  assert.equal((await host.handleOwnerCommand({ text: '/训练 状态', isOwner: false })).handled, false);
  assert.equal((await host.runOutboundHooks('reply', { text: '下午去看书。' })).text, '下午去看书。');
  assert.equal(host.getStatusHook('nlr').stats.errors, 0);
  assert.ok(host.status().plugins.every(p => p.faults === 0));
  await core.close();
  assert.equal(host.status().activeCount, 0);
  assert.equal(host.status().routeCount, 0);
  assert.ok(host.status().plugins.every(p => p.state === 'stopped' && !p.faults));
  await assert.rejects(core.receive('closed'));
});

test('OneBot private message → local model → confirmed reply, isolation and replay protection', { timeout: 18000 }, async t => {
  const { dir, env, configure } = fixture(t);
  const requests = [];
  const model = createServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.end(JSON.stringify({ choices: [{ message: { content: '一起读书吧。' } }] }));
  });
  model.listen(0,'127.0.0.1');
  await once(model,'listening');
  const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(gateway,'listening');
  const owner = '10001', self = '20002';
  const event = { post_type:'message', message_type:'private', user_id: Number(owner), self_id: Number(self),
    message_id: 31, message: [{ type: 'text', data: { text: '今天做什么？' } }] };
  const sent = [];
  let bot = self;
  gateway.on('connection', socket => {
    socket.on('message', bytes => {
      const { action, params, echo } = JSON.parse(bytes);
      const reply = data => socket.send(JSON.stringify({ status:'ok', retcode:0, echo, data }));
      if (action === 'get_login_info') return reply({ user_id: Number(bot) });
      assert.equal(action, params.group_id ? 'send_group_msg' : 'send_private_msg');
      sent.push(params);
      reply({ message_id: sent.length });
    });
  });
  let child;
  t.after(() => {
    child?.kill();
    for (const client of gateway.clients) client.terminate();
    gateway.close();
    model.closeAllConnections();
    model.close();
  });
  configure({ plugins, life: true, persona: '合成测试人格',
    onebot: { endpoint: 'ws://127.0.0.1:' + gateway.address().port, owner, self, peers: [60006], groups: [70007] },
    model: { name: 'fixture', endpoint: 'http://127.0.0.1:' + model.address().port + '/v1/chat/completions' } });
  const start = () => spawn(process.execPath, [main], {
    cwd: dir, env: { ...env, DENIA_ONEBOT_TOKEN: randomUUID() }, stdio: ['ignore','pipe','pipe'],
  });
  child = start();
  let err = '';
  child.stderr.on('data', buf => { err += buf; });
  await tWait(() => err.includes('DENIA_READY'));
  const [socket] = gateway.clients;
  for (const message of [{ ...event, user_id: 30003 }, { ...event, message_type:'group' },
    { ...event, self_id: 44444 }, event, event, { ...event, message_id:32, message:'继续' }]) {
    socket.send(JSON.stringify(message));
  }
  await tWait(() => sent.length >= 2);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].messages[0].content, '合成测试人格');
  assert.equal(requests[1].messages.at(-2).content, '一起读书吧。');
  assert.equal(sent[0].user_id, Number(owner));
  assert.deepEqual(sent[0].message, [{type:'text',data:{text:'一起读书吧。'}}]);
  assert.doesNotMatch(err, /TURN_FAILED/);
  assert.equal(requests[0].messages.at(-1).content, '今天做什么？');
  const guest = { ...event, user_id: 60006, message: [{ type: 'text', data: { text: '朋友' } }] };
  const group = { ...guest, message_type: 'group', group_id: 70007 };
  for (const m of [group, { ...guest, message: '/memory', message_id: 60 }, guest,
    { ...group, message: [{ type: 'at', data: { qq: self } }, { type: 'text', data: { text: '群聊' } }] }]) {
    socket.send(JSON.stringify(m));
  }
  await tWait(() => sent.length === 4);
  assert.equal(sent[2].user_id, 60006);
  assert.equal(sent[3].group_id, 70007);
  assert.doesNotMatch(JSON.stringify(requests.slice(2)), /合成测试人格|今天做什么/);
  assert.doesNotMatch(JSON.stringify(requests[3]), /朋友/);
  const exit = once(child,'exit');
  socket.close();
  await exit;
  // Reconnect in another process with the same private store. Replayed events stay silent.
  err = '';
  child = start();
  child.stderr.on('data', buf => { err += buf; });
  await tWait(() => err.includes('DENIA_READY'));
  const [next] = gateway.clients;
  next.send(JSON.stringify(event));
  next.send(JSON.stringify({ ...event, message_id: 33, message: '接下来呢？' }));
  await tWait(() => sent.length >= 5);
  assert.equal(requests.length, 5);
  assert.equal(requests[4].messages.at(-1).content, '接下来呢？');
  assert.equal(requests[4].messages.at(-3).content, '继续');
  const exited = once(child,'exit');
  next.close();
  await exited;
  bot = '55555';
  child = start();
  let rejected = '';
  child.stderr.on('data', buf => { rejected += buf; });
  assert.equal((await once(child,'close'))[0], 1);
  assert.match(rejected, /ONEBOT_ACCOUNT_MISMATCH/);
  assert.equal(sent.length, 5);
});

async function tWait(predicate) {
  for (let i = 0; i < 250; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('Timeout waiting for local transport');
}

test('offline launch ignores live channel and model settings', t => {
  const { dir, env, configure } = fixture(t);
  configure({ onebot: { endpoint: 'disabled' }, model: { endpoint: 'disabled' } });
  const run = spawnSync(process.execPath, [main, '--offline'], {
    cwd: dir, env, input: '/status\n/life\n/exit\n', timeout: 10000, encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  const [status, life] = run.stdout.trim().split('\n').map(line => JSON.parse(JSON.parse(line).text));
  assert.equal(status.activeCount, 13);
  assert.ok(life.zone);
  assert.ok(fs.existsSync(path.join(dir, '.denia-sandbox', 'life.sqlite')));
  assert.equal(fs.existsSync(path.join(dir, 'denia.sqlite')), false);
});
