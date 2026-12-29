import {mailbox,mailboxHelp} from './mailbox.mjs';
// Gmail：QQ 命令服务（/邮件 …）。只有主人在 QQ 私聊里能触发；发信走"预览（拿确认码）→ 发送（带确认码）"两步。
// 模型没有任何发送接口；这里是发信的唯一出口，并且发送前会复核草稿内容没被改过。
// 另外负责：授权快到期 / 已过期时主动提醒主人，并在 QQ 里给出续授权链接（/邮件 授权）。
import fs from 'node:fs';
import path from 'node:path';
import { buildRaw,parseDraftMessage } from './gmail-parse.mjs';
import { LIFETIME_DAYS, authAgeDays, finishAuth, readCreds, startAuth } from './gmail-oauth.mjs';
import {
  reserveDraft,recentReceipts,SEND_LIMIT_PER_HOUR, checkCode, contentHash, getDraft, issueCode, listPending, markDiscarded, markSent, recentCount,
} from './gmail-store.mjs';

const W = {
  status: new Set(['', '状态', 'status']),
  list: new Set(['草稿', '待发', 'drafts', 'list']),
  preview: new Set(['预览', 'preview', 'show']),
  send: new Set(['发送', 'send']),
  discard: new Set(['丢弃', '放弃', 'discard']),
  auth: new Set(['授权', '续期', '续授权', 'auth']),
};

const PREVIEW_MAX = 1800;
const REMIND_AFTER_DAYS = 6;
const REMIND_EVERY_MS = 12 * 3600_000;

function authText(e) {
  if (e?.code === 'AUTH_EXPIRED') return 'Gmail 授权过期了（测试状态每 7 天失效一次）。发 /邮件 授权 拿续期链接，点几下就好。';
  if (e?.code === 'NO_CREDENTIALS') return '服务器上还没有 Gmail 授权文件。';
  return '邮箱操作失败，请核对连接或授权状态。';
}

export function createGmailService({
  dir, client,mailboxConfig, credentialsFile = path.join(dir, 'credentials.json'), now = Date.now, log = () => {},
  sendOwner = async () => {}, fetchImpl = globalThis.fetch, checkEveryMs = 3600_000,
}) {
  const manage=mailboxConfig && mailbox({client,dir,now,config:mailboxConfig});
  const stateFile = path.join(dir, 'reminder.json');
  let timer = null;

  function authLink() {
    const { url, validMinutes } = startAuth({ dir, credentialsFile, now });
    return [
      '续 Gmail 授权（大约 1 分钟，手机电脑都行）：',
      '1. 点开下面的链接，选你的账号，点「继续」（会提示应用未验证，这是正常的），再点「继续/允许」。',
      '2. 之后浏览器会显示「无法访问此网站」，不用管；点地址栏，把整段网址（以 http://127.0.0.1:45871/ 开头）复制下来。',
      `3. 回到这里发：/邮件 授权 刚才复制的网址（链接 ${validMinutes} 分钟内有效）`,
      url,
    ].join('\n');
  }

  async function status() {
    let line;
    try {
      const p = await client.profile();
      line = `邮箱已连接：${p.emailAddress}（共 ${p.messagesTotal} 封）`;
    } catch (e) { line = authText(e); }
    const age = authAgeDays(readCreds(credentialsFile), now());
    const left = age == null ? '' : `\n授权已用 ${age.toFixed(1)} 天，约 ${Math.max(0, LIFETIME_DAYS - age).toFixed(1)} 天后到期（到期前我会提醒你；随时可发 /邮件 授权 续期）`;
    const n = listPending(dir).length;
    return { text: `${line}${left}\n待你确认的草稿：${n} 封${n ? '（发 /邮件 草稿 查看）' : ''}\n她能读邮件、归档、打标签、起草；不能删除，也不能自己发出去。` };
  }

  function list() {
    const items = listPending(dir);
    if (!items.length) return { text: '没有待确认的草稿。' };
    return { text: ['待确认的草稿：', ...items.map((d) => `• ${d.id}  发给 ${d.to}  「${d.subject.slice(0, 40)}」`), '看内容并拿确认码：/邮件 预览 编号'].join('\n') };
  }

  function preview(id) {
    const d = getDraft(dir, id);
    if (!d || d.status !== 'pending') return { text: '没有这封待确认的草稿（可能已发送或已丢弃）。发 /邮件 草稿 看看。' };
    if (d.body.length>PREVIEW_MAX) return {text:'草稿过长，无法完整确认。请在邮箱内查看并处理。'};
    const code = issueCode(dir, d.id, now());
    const shown=d.body;
    return {
      text: [
        `【草稿 ${d.id}】`, `收件人：${d.to}`, `主题：${d.subject}`, '正文：', shown, '——',
        `确认发出：/邮件 发送 ${d.id} ${code}（10 分钟内有效）`, `不发了：/邮件 丢弃 ${d.id}`,
      ].join('\n'),
    };
  }

  async function send(id, code) {
    const chk = checkCode(dir, id, code, now());
    if (!chk.ok) {
      const why = { 'not-pending': '没有这封待确认的草稿。', 'no-code': '还没预览，或确认码已过期。先发 /邮件 预览 编号。', 'bad-code': '确认码不对。' }[chk.reason];
      return { text: why };
    }
    if (recentCount(dir, 'attemptedAt', 3600_000, now()) >= SEND_LIMIT_PER_HOUR) return { text: `一小时内最多发 ${SEND_LIMIT_PER_HOUR} 封，稍后再试。` };
    const d = chk.draft;
    try {
      const raw=(await client.getDraft(d.gmailDraftId))?.message;
      const h=raw?.payload?.headers??[];
      if (h.some(x=>/^(cc|bcc|resent-to|resent-cc|resent-bcc)$/i.test(x.name)) ||
          h.filter(x=>/^to$/i.test(x.name)).length!==1 || raw?.payload?.parts?.length ||
          raw?.payload?.filename || raw?.payload?.body?.attachmentId ||
          raw?.payload?.mimeType!=='text/plain' || d.threadId && raw?.threadId!==d.threadId) {
        return {text:'收件人、附件或信件格式改变，未发送。'};
      }
      const live=parseDraftMessage(raw);
      if (contentHash({ to: live.to, subject: live.subject, body: live.body }) !== d.hash) {
        return { text: '这封草稿在 Gmail 里被改动过，未发送。请核对后重新起草。' };
      }
      // The remote draft can be edited again between GET and send. Submit
      // the exact reviewed MIME content along with the draft identifier.
      const message={raw:buildRaw(d),...(d.threadId?{threadId:d.threadId}:{})};
      if (mailboxConfig?.recipients?.length && !mailboxConfig.recipients.includes(d.to.toLowerCase())) {
        return {text:'收件人不在当前许可列表内。'};
      }
      if (!reserveDraft(dir,id,code,now())) return {text:'确认已过期或已使用。'};
      try {
        const result=await client.sendDraft(d.gmailDraftId,message);
        if (!result?.id) throw Error('NO_RECEIPT');
      } catch {return {text:'发送结果未知，不会自动重试。请在邮箱核对已发送记录。'};}
    } catch (e) { return { text: authText(e) }; }
    markSent(dir, d.id, now());
    log(`[gmail] sent draft ${d.id}`);
    return { text: `已发出：${d.to}「${d.subject.slice(0, 40)}」`, audit: { event: 'gmail.send', ref: { id: d.id, to: d.to } } };
  }

  function discard(id) {
    const d = getDraft(dir, id);
    if (!d || d.status !== 'pending') return { text: '没有这封待确认的草稿。' };
    markDiscarded(dir, d.id, now());
    return { text: `已丢弃草稿 ${d.id}（只是不再发送；Gmail 草稿箱里那份你可以自己删）。`, audit: { event: 'gmail.discard', ref: { id: d.id } } };
  }

  async function auth(pasted) {
    if (!pasted) return { text: authLink() };
    const r = await finishAuth({ dir, credentialsFile, pasted, fetchImpl, now });
    if (r.ok) { try { fs.rmSync(stateFile, { force: true }); } catch { /* ignore */ } }
    return { text: r.text, ...(r.ok ? { audit: { event: 'gmail.reauth', ref: { email: r.email || '' } } } : {}) };
  }

  async function handle(args = []) {
    const words = args.map((x) => String(x || '').trim()).filter(Boolean);
    const w = (words[0] || '').toLowerCase();
    if (w==='receipts' || w==='回执') return {text:JSON.stringify(recentReceipts(dir))};
    if (manage) {
      try {
        const text=await manage([w,...words.slice(1)]);
        if (text) return {text};
      } catch {return {text:'邮箱操作未完成，请核对权限或草稿状态。'};}
    }
    if (W.status.has(w)) return status();
    if (W.list.has(w)) return list();
    if (W.preview.has(w)) return preview(words[1] || '');
    if (W.send.has(w)) return send(words[1] || '', words[2] || '');
    if (W.discard.has(w)) return discard(words[1] || '');
    if (W.auth.has(w)) return auth(words.slice(1).join(' '));
    if (manage) return {text:mailboxHelp};
    return { text: '可用：/邮件 状态｜草稿｜预览 编号｜发送 编号 确认码｜丢弃 编号｜授权' };
  }

  /** 授权快到期（≥6 天）或已失效：主动在私聊提醒并附上续期链接；12 小时最多提醒一次 */
  async function checkAndRemind() {
    const creds = readCreds(credentialsFile);
    if (!creds) return null;
    const age = authAgeDays(creds, now());
    let expired = false;
    if (age != null && age >= REMIND_AFTER_DAYS - 1) {
      try { await client.profile(); } catch (e) { if (e?.code === 'AUTH_EXPIRED') expired = true; }
    }
    const soon = age != null && age >= REMIND_AFTER_DAYS;
    if (!expired && !soon) return null;
    let last = 0;
    try { last = Number(JSON.parse(fs.readFileSync(stateFile, 'utf8')).lastRemindAt) || 0; } catch { /* first time */ }
    if (now() - last < REMIND_EVERY_MS) return null;
    const head = expired ? '邮箱授权已经过期了，她现在读不了邮件。' : `邮箱授权已用了 ${age.toFixed(1)} 天，大约 ${Math.max(0, LIFETIME_DAYS - age).toFixed(1)} 天后到期，现在续一下最省事。`;
    await sendOwner(`${head}\n${authLink()}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ lastRemindAt: now(), expired }), { mode: 0o600 });
    log(`[gmail] reauth reminder sent (expired=${expired})`);
    return { expired };
  }

  function start() {
    if (timer) return;
    const run = () => checkAndRemind().catch((e) => log(`[gmail] reminder check failed: ${String(e?.message || e).slice(0, 120)}`));
    setTimeout(run, 120_000).unref?.();
    timer = setInterval(run, checkEveryMs);
    timer.unref?.();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { handle, checkAndRemind, start, stop };
}
