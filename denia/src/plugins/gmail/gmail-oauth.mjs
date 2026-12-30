// Gmail：在 QQ 里续授权（测试状态下授权每 7 天过期）。
// 流程：/邮件 授权 → 给主人一个 Google 授权链接（PKCE，校验码留在服务器）→ 主人在浏览器点同意 →
// 浏览器会跳到一个打不开的本机地址，地址栏里带着一次性 code → 主人把整段网址复制回 QQ（/邮件 授权 网址）→
// 服务器用 code + 之前存下的校验码换新令牌。回调地址是本机回环地址（桌面应用类型只允许这种），所以手机电脑都能用。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const REDIRECT_URI = 'http://127.0.0.1:45871/';
export const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const AUTH_URI = 'https://accounts.google.com/o/oauth2/v2/auth';
const TTL_MS = 15 * 60_000;
export const LIFETIME_DAYS = 7;

const b64u = (b) => Buffer.from(b).toString('base64url');
const pendingFile = (dir) => path.join(dir, 'oauth-pending.json');

function readJson(f, fallback) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } }
function writeJson(f, obj) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, f);
}

export function readCreds(credentialsFile) { return readJson(credentialsFile, null); }

/** 授权年龄（天）；没有 obtained_at 时返回 null */
export function authAgeDays(creds, now = Date.now()) {
  const t = Date.parse(creds?.obtained_at || '');
  return Number.isFinite(t) ? (now - t) / 86400_000 : null;
}

export function startAuth({ dir, credentialsFile, now = Date.now }) {
  const c = readCreds(credentialsFile);
  if (!c?.client_id) throw new Error('服务器上没有 Gmail 客户端信息，没法生成授权链接');
  const verifier = b64u(crypto.randomBytes(32));
  const state = b64u(crypto.randomBytes(16));
  const t = now();
  const pending = Object.fromEntries(Object.entries(readJson(pendingFile(dir), {})).filter(([, v]) => t - v.at < TTL_MS));
  pending[state] = { verifier, at: t };
  const keep = Object.entries(pending).sort((a, b) => a[1].at - b[1].at).slice(-3);
  writeJson(pendingFile(dir), Object.fromEntries(keep));
  const url = `${AUTH_URI}?${new URLSearchParams({
    client_id: c.client_id, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPE,
    access_type: 'offline', prompt: 'consent', code_challenge: b64u(crypto.createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256', state,
  })}`;
  return { url, validMinutes: TTL_MS / 60_000 };
}

function parsePasted(text) {
  const m = String(text || '').match(/[?&]code=([^&\s#]+)/);
  const s = String(text || '').match(/[?&]state=([^&\s#]+)/);
  if (!m || !s) return null;
  try { return { code: decodeURIComponent(m[1]), state: decodeURIComponent(s[1]) }; } catch { return null; }
}

export async function finishAuth({ dir, credentialsFile, pasted, fetchImpl = globalThis.fetch, now = Date.now }) {
  const p = parsePasted(pasted);
  if (!p) return { ok: false, text: '没找到网址里的 code。要复制浏览器地址栏里那一整段（以 http://127.0.0.1:45871/ 开头）。' };
  const store = readJson(pendingFile(dir), {});
  const rec = store[p.state];
  if (!rec || now() - rec.at > TTL_MS) return { ok: false, text: '这个授权链接已经过期或不是我发的。请重新发 /邮件 授权 拿新链接。' };
  delete store[p.state];
  writeJson(pendingFile(dir), store); // 一次性：不管成败都作废
  const c = readCreds(credentialsFile);
  const r = await fetchImpl(c.token_uri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, code: p.code, code_verifier: rec.verifier, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code' }),
    signal: AbortSignal.timeout(20_000),
  });
  const tok = await r.json().catch(() => ({}));
  if (!r.ok || !tok.refresh_token) return { ok: false, text: `换令牌失败（${tok.error || r.status}）。重新发 /邮件 授权 再来一次。` };
  const granted = String(tok.scope || '').split(/\s+/);
  if (!granted.includes(SCOPE) || granted.includes('https://mail.google.com/')) return { ok: false, text: '授权范围不对（必须只有 gmail.modify），没有保存。' };
  const prof = await (await fetchImpl('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: { authorization: `Bearer ${tok.access_token}` }, signal: AbortSignal.timeout(20_000) })).json().catch(() => ({}));
  if (c.email && prof.emailAddress && c.email !== prof.emailAddress) return { ok: false, text: `授权的是另一个账号（${prof.emailAddress}），和原来的不一样，没有保存。` };
  writeJson(credentialsFile, { ...c, refresh_token: tok.refresh_token, scope: SCOPE, email: prof.emailAddress || c.email || '', obtained_at: new Date(now()).toISOString() });
  return { ok: true, text: `授权已更新：${prof.emailAddress || '邮箱'}，接下来 7 天有效。`, email: prof.emailAddress };
}
