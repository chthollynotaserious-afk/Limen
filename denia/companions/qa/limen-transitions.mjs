// Run from the repository root after building the app and installing the QA lockfile.
// CHROMIUM_PATH=/usr/bin/chromium node denia/companions/qa/limen-transitions.mjs
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {chromium} from 'playwright';
import {cleanEnv, start, temporaryHome} from '../../../app/tests/preview-client.mjs';

const first = '一葉';
const other = '一叶';
const notes = new Map([[first, '我喜欢红色'], [other, '我喜欢绿色']]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const html = readFileSync(new URL('../../../app/dist/index.html', import.meta.url), 'utf8');
const build = digest(html.replaceAll('\r\n', '\n'));

async function fixture(t, mode = 'reply') {
  const {home, remove} = temporaryHome();
  const calls = [];
  const chats = [];
  const errors = [];
  const modelServer = createServer(async (request, response) => {
    let json = '';
    for await (const chunk of request) json += chunk;
    const {messages, model} = JSON.parse(json);
    let reply = '已连接';
    if (messages.length > 1) {
      // Each test role has a distinct model name. The fixture records the
      // actual notes on the wire, not the ones it expects for that role.
      const context = messages.find(m => m.role === 'system' && m.content.startsWith('{"notes":'));
      const text = messages.at(-1).content;
      const memory = context && JSON.parse(context.content);
      calls.push({model, text, notes: memory?.notes, noteIds: memory?.noteIds});
      modelServer.emit('inference', response);
      if (calls.length === 1 && mode === 'hold') return;
      reply = calls.length === 1 && mode === 'empty' ? ' ' : '已收到' + text;
    }
    response.end(JSON.stringify({choices: [{message: {content: reply}}]}));
  });
  let browser, api;
  t.after(async () => {
    t.diagnostic(JSON.stringify({chats, calls}));
    try {
      await browser?.close();
      await api?.stop();
      assert.deepEqual(errors, []);
    } finally {
      modelServer.close();
      modelServer.closeAllConnections();
      remove();
    }
  });
  modelServer.listen(0, '127.0.0.1');
  await once(modelServer, 'listening');
  const endpoint = 'http://127.0.0.1:' + modelServer.address().port + '/v1/chat/completions';
  api = await start(home);
  // Seed through the real preview API. All navigation, sends and retries below
  // use the UI. Every test starts with its own pair of profiles and empty turns.
  for (const role of [other, first]) {
    const model = {endpoint, name: role};
    await api.ok('probe', model);
    await api.ok('create', {role, persona: '', model});
    await api.ok('remember', {role, text: notes.get(role), requestId: randomUUID()});
  }

  browser = await chromium.launch({env: cleanEnv(home), executablePath: process.env.CHROMIUM_PATH || undefined});
  t.diagnostic('Chromium ' + browser.version() + ' / ' + process.version + ' / ' + build);
  const page = await browser.newPage({locale: 'zh-CN', reducedMotion: 'reduce'});
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', request => {
    if (request.url() === api.origin + '/api/chat') chats.push(request.postDataJSON());
  });
  const response = await page.goto(api.origin);
  // The single HTML file can exceed Chromium's response cache. The preview
  // serves an immutable build for the lifetime of this process.
  assert.equal(digest(await (await fetch(response.url())).bytes()), build);
  const draft = page.locator('#say');
  const click = name => page.getByRole('button', {name, exact: true}).click();
  async function switchTo(role) {
    await click('翻阅');
    await click('机枢');
    const changed = page.waitForResponse(api.origin + '/api/switch');
    await page.getByLabel('切换角色').selectOption({value: role});
    assert.equal((await (await changed).json()).role, role);
    await click('回到它身边');
    await page.getByText(role, {exact: true}).first().waitFor();
    await draft.waitFor();
  }
  await draft.waitFor();
  return {api, page, draft, click, switchTo, calls, chats, modelServer};
}

test('independent drafts survive switching in both directions', async t => {
  const {draft, switchTo, chats, page, calls} = await fixture(t);
  await draft.fill('只给一葉的草稿');
  await switchTo(other);
  assert.equal(await draft.inputValue(), '');
  await draft.fill('只给一叶的草稿');
  await switchTo(first);
  assert.equal(await draft.inputValue(), '只给一葉的草稿');
  await switchTo(other);
  assert.equal(await draft.inputValue(), '只给一叶的草稿');
  assert.deepEqual(chats, []);
  await draft.press('Enter');
  await page.locator('.ta').waitFor();
  assert.equal(chats[0].role, other);
  assert.deepEqual(calls[0].notes, [notes.get(other)]);
  assert.equal(calls[0].model, other);
});

for (const mode of ['empty', 'hold', 'lost-receipt']) {
  test('switch away and back, retry once with original ID / ' + mode, async t => {
    const {api, page, draft, click, switchTo, chats, calls, modelServer} = await fixture(t, mode);
    const text = '给一葉的长信' + '明天要去看荷花。'.repeat(40);
    const nextDraft = '还没写完的下一句';
    if (mode === 'lost-receipt') {
      await page.route('**/api/chat', async route => {
        const result = await route.fetch();
        assert.equal(result.status(), 200);
        await route.abort('connectionfailed');
      }, {times: 1});
    }
    await draft.fill(text);
    // Wait for the provider itself, so we interrupt inference, not a queued send.
    await Promise.all([
      once(modelServer, 'inference', {signal: AbortSignal.timeout(10000)}),
      draft.press('Enter')
    ]);
    if (mode !== 'hold') await page.getByRole('alert').waitFor();
    assert.equal(calls.length, 1);
    await draft.fill(nextDraft);
    await switchTo(other);
    assert.equal((await page.locator('body').innerText()).includes(text), false);
    assert.equal(await draft.inputValue(), '');
    assert.equal(await page.getByRole('alert').count(), 0);
    await switchTo(first);
    assert.equal(chats.length, 1);
    const row = page.locator('.thought').filter({hasText: text});
    assert.equal(await row.count(), 1, 'the unanswered letter should be recoverable');
    assert.equal(await draft.inputValue(), nextDraft);
    const received = page.waitForResponse(api.origin + '/api/chat');
    await click('重试');
    const result = await (await received).json();
    assert.equal(result.requestId, chats[0].requestId);
    assert.equal(result.reply, '已收到' + text);
    await row.locator('.ta').waitFor();
    assert.deepEqual(await row.locator('.ta').allTextContents(), [result.reply]);
    assert.equal(await draft.inputValue(), nextDraft);
    assert.deepEqual(chats, [chats[0], chats[0]]);
    assert.equal(chats[0].role, first);
    assert.equal(calls.length, mode === 'lost-receipt' ? 1 : 2);
    for (const call of calls) {
      assert.equal(call.model, first);
      assert.deepEqual(call.notes, [notes.get(first)]);
      assert.equal(call.text, text);
    }
  });
}

test('leaving the profile editor preserves unsaved notes and personality only for their owner', async t => {
  const {api, page, click, switchTo} = await fixture(t);
  const persona = page.getByLabel('简短性情');
  const note = page.getByLabel('新记忆');
  await click('翻阅');
  await click('其人');
  await click('修订性情');
  await persona.fill('喜欢秋天');
  await note.fill('明晨有早课');
  await click('回到它身边');
  await switchTo(other);
  await click('翻阅');
  await click('其人');
  assert.equal(await persona.count(), 0);
  assert.equal(await note.inputValue(), '');
  await click('回到它身边');
  await switchTo(first);
  await click('翻阅');
  await click('其人');
  assert.equal(await note.inputValue(), '明晨有早课');
  assert.equal(await persona.inputValue(), '喜欢秋天');
  assert.equal((await api.ok('state')).persona, '');
  await click('保存性情');
  await click('记住');
  await page.getByText('明晨有早课', {exact: true}).waitFor();
  const saved = await api.ok('state');
  assert.equal(saved.persona, '喜欢秋天');
  assert.deepEqual(saved.memories.map(m => m.text), ['明晨有早课', notes.get(first)]);
});

test('Escape cancels starting over without discarding draft or failed message', async t => {
  const {api, draft, page, click, chats} = await fixture(t, 'empty');
  const initial = await api.ok('state');
  await draft.fill('这封信未送达');
  await draft.press('Enter');
  await page.getByRole('alert').waitFor();
  await draft.fill('还没有送出的第二封');
  await click('翻阅');
  await click('新对话');
  await page.keyboard.press('Escape');
  assert.equal((await api.ok('state')).session, initial.session);
  assert.equal(await draft.inputValue(), '还没有送出的第二封');
  assert.equal(await page.getByRole('button', {name: '重试', exact: true}).count(), 1);
  assert.equal(chats.length, 1);
});

for (const reply of ['旧对话的回复', '']) {
  test('new conversation reports the pending turn outcome / ' + (reply ? 'saved' : 'empty'), async t => {
    const {api, page, draft, click, modelServer} = await fixture(t, 'hold');
    const held = once(modelServer, 'inference', {signal: AbortSignal.timeout(10000)});
    await draft.fill('晚点回我');
    await draft.press('Enter');
    const [response] = await held;
    await click('翻阅');
    await click('新对话');
    assert.match(await page.locator('.edge').innerText(), /不会撤回/);
    const opening = page.waitForResponse(api.origin + '/api/session');
    await click('确认新开');
    await page.getByText('等本轮结束后新开对话……', {exact: true}).waitFor();
    response.end(JSON.stringify({choices: [{message: {content: reply}}]}));
    assert.equal((await opening).status(), 200);
    const outcome = await page.locator('.toast').innerText();
    assert.match(outcome, reply ? /回复已保存在原对话/ : /本轮未保存/);
    assert.equal(await page.locator('.thought').count(), 0);
  });
}

test('role picker shows the complete selected name even when only the suffix differs', async t => {
  const {api, page, click} = await fixture(t);
  const names = ['东', '西'].map(suffix => '山'.repeat(39) + suffix);
  for (const role of names) await api.ok('create', {role, persona: '', model: null});
  await page.setViewportSize({width: 520, height: 450});
  await page.reload();
  await click('翻阅');
  await click('机枢');
  const picker = page.getByRole('combobox', {name: '切换角色'});
  for (const role of names.toReversed()) {
    if (await picker.inputValue() !== role) {
      const changed = page.waitForResponse(api.origin + '/api/switch');
      await picker.selectOption({value: role});
      assert.equal((await (await changed).json()).role, role);
    }
    const label = page.locator('select + span').and(page.getByText(role, {exact: true}));
    await label.waitFor();
    assert.equal(await picker.inputValue(), role);
    assert.equal(await label.textContent(), role);
    assert(await label.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
  }
});

test('only notes beyond the 32 recalled entries follow the retention notice', async t => {
  const {api, page, click} = await fixture(t);
  for (let i = 1; i <= 32; i++) {
    await api.ok('remember', {role: first, text: '资料' + i, requestId: randomUUID()});
  }
  await page.reload();
  await click('翻阅');
  await click('其人');
  const marker = page.getByText('以下记忆仍保留，暂不随对话发送。');
  await marker.waitFor();
  assert.equal(await marker.evaluate(el => el.nextElementSibling.dataset.memoryId),
    (await api.ok('state')).memories[32].id);
  await page.getByRole('button', {name: '忘了吧'}).first().click();
  await marker.waitFor({state: 'detached'});
  assert.equal(await page.locator('[data-memory-id]').count(), 32);
});
