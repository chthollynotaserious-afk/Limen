// After building the app, run from the checkout root with CHROMIUM_PATH set.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {chromium} from 'playwright';
import {start, temporaryHome, cleanEnv} from '../../../app/tests/preview-client.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const build = digest(readFileSync(new URL('../../../app/dist/index.html', import.meta.url), 'utf8').replaceAll('\r\n', '\n'));
const button = (page, name) => page.getByRole('button', {name, exact: true});
const click = (page, name) => button(page, name).click();

async function fixture(t) {
  const {home, remove} = temporaryHome();
  let api, browser;
  const errors = [];
  t.after(async () => {
    try {
      await browser?.close();
      await api?.stop();
      assert.deepEqual(errors, []);
    } finally {
      remove();
    }
  });
  api = await start(home);
  await api.ok('create', {role: '枝影', persona: '简明', model: null});
  browser = await chromium.launch({env: cleanEnv(home), executablePath: process.env.CHROMIUM_PATH || undefined});
  const context = await browser.newContext({reducedMotion: 'reduce', locale: 'zh-CN'});
  t.diagnostic(JSON.stringify({build, node: process.version, chromium: browser.version()}));
  const writes = [];
  async function tab() {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', request => {
      if (/\/api\/(remember|persona|chat)$/.test(request.url())) writes.push(request.postDataJSON());
    });
    const response = await page.goto(api.origin);
    assert.equal(digest(await (await fetch(response.url())).bytes()), build);
    await page.locator('#say').waitFor();
    return page;
  }
  async function observe(page, operation, run) {
    const [response] = await Promise.all([page.waitForResponse(api.origin + '/api/' + operation), run()]);
    const data = await response.json();
    t.diagnostic(JSON.stringify({operation, status: response.status(), error: data.error, session: data.session}));
    return data;
  }
  return {api, writes, observe, tab, page: await tab()};
}

async function profile(page) {
  await click(page, '翻阅');
  await click(page, '其人');
}

test('R1 | same role, new session in second tab, note submitted in first tab', async t => {
  const {api, page, tab, writes, observe} = await fixture(t);
  const second = await tab();
  await click(second, '翻阅');
  const session = await observe(second, 'session', () => click(second, '新对话'));
  assert.notEqual(session.session, 'main');
  const note = '盆栽每周六浇水';
  const draft = page.locator('#say');
  await draft.fill('记住：' + note);
  const saved = await observe(page, 'remember', () => draft.press('Enter'));
  assert.equal(saved.session, session.session);
  await page.getByText(/已记住|未确认的内容/).first().waitFor();
  const statuses = await page.getByRole('status').allInnerTexts();
  const old = await page.locator('details').allTextContents();
  const memory = (await api.ok('state')).memories;
  t.diagnostic(JSON.stringify({statuses, old, memory, writes}));
  assert.deepEqual(memory.map(m => m.text), [note]);
  assert.equal(writes.length, 1);
  assert.match(statuses.join(' '), /已记住/);
  assert.equal(old.join('').includes(note), false);
});

test('R2 | receipt dropped after commit, same trimmed note retried', async t => {
  const {api, page, observe, writes} = await fixture(t);
  await profile(page);
  const input = page.getByLabel('新记忆');
  const note = '东门傍晚六点关闭';
  await page.route('**/api/remember', async route => {
    const result = await route.fetch();
    assert.equal(result.status(), 200);
    await route.abort('connectionfailed');
  }, {times: 1});
  await input.fill(note);
  await click(page, '记住');
  await page.getByRole('alert').waitFor();
  assert.equal(await input.inputValue(), note);
  const initial = (await api.ok('state')).memories;
  assert.deepEqual(initial.map(item => item.text), [note]);
  await input.press('Control+Home');
  await page.keyboard.insertText(' ');
  await input.press('Control+End');
  await page.keyboard.insertText(' ');
  assert.equal(await input.inputValue(), ' ' + note + ' ');
  await observe(page, 'remember', () => click(page, '记住'));
  const final = (await api.ok('state')).memories;
  t.diagnostic(JSON.stringify({writes, initial, final}));
  assert.deepEqual(final, initial);
  assert.deepEqual(writes, [writes[0], writes[0]]);
  await page.locator('[data-memory-id]').first().waitFor();
  assert.equal(await page.locator('[data-memory-id]').count(), 1);
});

test('R3 | two persona editors, inspect current text and rebase the older draft', async t => {
  const {api, page, tab, writes, observe} = await fixture(t);
  const second = await tab();
  const mine = '喜欢在凌晨散步';
  const theirs = '喜欢在傍晚看云';
  for (const editor of [page, second]) {
    await profile(editor);
    await click(editor, '修订性情');
    await editor.getByLabel('简短性情').fill(editor === page ? mine : theirs);
  }
  const updated = await observe(second, 'persona', () => click(second, '保存性情'));
  assert.equal(updated.persona, theirs);
  const rejected = await observe(page, 'persona', () => click(page, '保存性情'));
  assert.equal(rejected.error, 'ROLE_STALE');
  await page.getByRole('alert').first().waitFor();
  assert.equal((await api.ok('state')).persona, theirs);
  const editor = page.getByLabel('简短性情');
  const continueButton = button(page, '按新版本继续修订');
  const readDraft = async () => ({
    text: await page.locator('main').innerText(),
    draft: await editor.count() ? await editor.inputValue() : null,
    recovery: await continueButton.isVisible(),
    saveEnabled: await button(page, '保存性情').isEnabled({timeout: 1000}).catch(() => false)
  });
  const conflict = await readDraft();
  await click(page, '机枢');
  await click(page, '其人');
  const reopened = await readDraft();
  if (!reopened.recovery && reopened.saveEnabled) {
    const again = await observe(page, 'persona', () => click(page, '保存性情'));
    t.diagnostic('after reopening: ' + again.error);
  }
  t.diagnostic(JSON.stringify({writes, conflict, reopened}));
  for (const view of [conflict, reopened]) {
    assert(view.text.includes(theirs), 'the current version should be visible');
    assert(view.draft === mine || view.text.includes(mine), 'my draft should still be available');
    assert.equal(view.saveEnabled, false);
    assert(view.recovery, 'the user should be able to reconcile versions');
  }
  await continueButton.click();
  assert.equal(await editor.inputValue(), mine);
  assert.equal((await api.ok('state')).persona, theirs);
  const merged = theirs + '，也' + mine;
  await editor.fill(merged);
  const final = await observe(page, 'persona', () => click(page, '保存性情'));
  assert.equal(final.persona, merged);
  assert.equal(final.personaRevision, updated.personaRevision + 1);
  assert.equal((await api.ok('state')).persona, merged);
  t.diagnostic(JSON.stringify({writes, final: final.persona}));
});
