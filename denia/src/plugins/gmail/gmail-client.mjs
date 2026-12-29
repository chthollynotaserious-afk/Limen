// Gmail：HTTP 客户端。两档白名单——
//   mode 'tools'   给模型用的 MCP：能读、归档、打标签、建草稿；**没有发送，没有删除，没有移到回收站**。
//   mode 'service' 给 QQ /邮件 命令用（主人两步确认之后）：在上面基础上多一个 drafts.send。
// 不管哪档，永远没有 DELETE，也没有 trash / untrash / batchDelete 之类的路径。
import fs from 'node:fs';
import path from 'node:path';
import { ADDABLE_LABELS, REMOVABLE_LABELS } from './gmail-parse.mjs';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const ID = '[A-Za-z0-9_-]{1,64}';

const COMMON = [
  ['GET', new RegExp(`^/profile$`)],
  ['GET', new RegExp(`^/messages(\\?[^#]*)?$`)],
  ['GET', new RegExp(`^/messages/${ID}(\\?[^#]*)?$`)],
  ['POST', new RegExp(`^/messages/${ID}/modify$`)],
  ['GET', new RegExp(`^/labels$`)],
  ['POST', new RegExp(`^/labels$`)],
  ['POST', new RegExp(`^/drafts$`)],
  ['GET', new RegExp(`^/drafts/${ID}(\\?[^#]*)?$`)],
];
const SERVICE_ONLY = [['POST', new RegExp(`^/drafts/send$`)]];

export function isAllowed(mode, method, p) {
  const list = mode === 'service' ? [...COMMON, ...SERVICE_ONLY] : COMMON;
  return list.some(([m, re]) => m === method && re.test(p));
}

export class GmailError extends Error {
  constructor(code, message, status = 0) { super(message); this.code = code; this.status = status; }
}

export function createGmailClient({
  mode = 'tools',
  credentialsFile,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  timeoutMs = 20_000,
} = {}) {
  if (!credentialsFile) throw new Error('需要 credentialsFile');
  let cached = { token: '', exp: 0 };

  function creds() {
    try { return JSON.parse(fs.readFileSync(credentialsFile, 'utf8')); } catch { throw new GmailError('NO_CREDENTIALS', '没有 Gmail 授权文件'); }
  }

  async function accessToken() {
    if (cached.token && cached.exp > now() + 60_000) return cached.token;
    const c = creds();
    const r = await fetchImpl(c.token_uri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token, grant_type: 'refresh_token' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) {
      const expired = j.error === 'invalid_grant';
      throw new GmailError(expired ? 'AUTH_EXPIRED' : 'AUTH_FAILED', expired ? 'Gmail 授权已过期；请告诉主人在 QQ 私聊发 /邮件 授权 续期' : `Gmail 授权失败：${j.error || r.status}`, r.status);
    }
    if (String(j.scope || '').split(/\s+/).includes('https://mail.google.com/')) throw new GmailError('SCOPE_TOO_WIDE', '授权范围过宽，已拒绝使用');
    cached = { token: j.access_token, exp: now() + Number(j.expires_in || 3000) * 1000 };
    return cached.token;
  }

  async function request(method, p, body) {
    if (!isAllowed(mode, method, p)) throw new GmailError('FORBIDDEN_ENDPOINT', `这个 Gmail 接口不允许调用：${method} ${p.split('?')[0]}`);
    const token = await accessToken();
    const r = await fetchImpl(`${API}${p}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new GmailError('GMAIL_HTTP', `Gmail 返回 ${r.status}：${String(j?.error?.message || '').slice(0, 120)}`, r.status);
    return j;
  }

  return {
    mode,
    profile: () => request('GET', '/profile'),
    list: (q, max) => request('GET', `/messages?${new URLSearchParams({ q: String(q || 'in:inbox'), maxResults: String(max || 10) })}`),
    meta: (id) => request('GET', `/messages/${id}?${new URLSearchParams([['format', 'metadata'], ['metadataHeaders', 'From'], ['metadataHeaders', 'Subject'], ['metadataHeaders', 'Date'], ['metadataHeaders', 'Message-ID']])}`),
    full: (id) => request('GET', `/messages/${id}?format=full`),
    modify: async (id, add = [], remove = []) => {
      // 第二道闸：不管谁调用，都不能把邮件改成 TRASH / SPAM / DRAFT / SENT 等标签
      if (add.some((l) => !ADDABLE_LABELS.has(l)) || remove.some((l) => !REMOVABLE_LABELS.has(l))) {
        throw new GmailError('FORBIDDEN_LABEL', '这个标签不允许修改');
      }
      return request('POST', `/messages/${id}/modify`, { addLabelIds: add, removeLabelIds: remove });
    },
    labels: () => request('GET', '/labels'),
    createLabel: (name) => request('POST', '/labels', { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }),
    createDraft: (raw, threadId) => request('POST', '/drafts', { message: { raw, ...(threadId ? { threadId } : {}) } }),
    getDraft: (id) => request('GET', `/drafts/${id}?format=full`),
    ...(mode === 'service' ? { sendDraft: (id, message) => request('POST', '/drafts/send', {id, message}) } : {}),
  };
}

export const defaultCredentialsFile = (stateDir) => path.join(stateDir, 'gmail', 'credentials.json');
