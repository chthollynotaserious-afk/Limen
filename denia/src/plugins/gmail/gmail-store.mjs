// Gmail：待发草稿记录（本地文件）。发信必须经过主人在 QQ 私聊的两步确认：预览（拿到确认码）→ 发送（带确认码）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const gmailDir = (stateDir) => path.join(stateDir, 'gmail');
const file = (dir) => path.join(dir, 'pending.json');
export const CODE_TTL_MS = 10 * 60_000;
export const DRAFT_LIMIT_PER_HOUR = 10;
export const SEND_LIMIT_PER_HOUR = 5;

function read(dir) {
  try { const j = JSON.parse(fs.readFileSync(file(dir), 'utf8')); return { drafts: j?.drafts && typeof j.drafts === 'object' ? j.drafts : {} }; } catch { return { drafts: {} }; }
}
function write(dir, data) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file(dir)}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file(dir));
}

export const contentHash = ({ to, subject, body }) => crypto.createHash('sha256').update([to, subject, body].join('\u0000')).digest('hex');

export function recentCount(dir, field, windowMs, now = Date.now()) {
  return Object.values(read(dir).drafts).filter((d) => Number(d[field]) && now - Number(d[field]) < windowMs).length;
}

export function createPending(dir, { gmailDraftId, threadId = '', inReplyTo = '', to, subject, body }, now = Date.now()) {
  const data = read(dir);
  if (recentCount(dir, 'createdAt', 3600_000, now) >= DRAFT_LIMIT_PER_HOUR) throw new Error('一小时内建的草稿太多了，先让主人处理已有的');
  const id = crypto.randomBytes(3).toString('hex');
  data.drafts[id] = { id, gmailDraftId, threadId, inReplyTo, to, subject, body, hash: contentHash({ to, subject, body }), status: 'pending', createdAt: now };
  // 只留最近 50 条
  const keep = Object.values(data.drafts).sort((a, b) => a.createdAt - b.createdAt).slice(-50);
  write(dir, { drafts: Object.fromEntries(keep.map((d) => [d.id, d])) });
  return data.drafts[id];
}

export const listPending = (dir) => Object.values(read(dir).drafts).filter((d) => d.status === 'pending').sort((a, b) => a.createdAt - b.createdAt);
export const getDraft = (dir, id) => read(dir).drafts[String(id)] || null;

function update(dir, id, patch) {
  const data = read(dir);
  if (!data.drafts[id]) return null;
  data.drafts[id] = { ...data.drafts[id], ...patch };
  write(dir, data);
  return data.drafts[id];
}

/** 预览时生成 4 位确认码，10 分钟内有效 */
export function issueCode(dir, id, now = Date.now()) {
  const d = getDraft(dir, id);
  if (!d || d.status !== 'pending') return null;
  const code = String(crypto.randomInt(0, 10000)).padStart(4, '0');
  update(dir, id, { code, codeExpires: now + CODE_TTL_MS });
  return code;
}

export function checkCode(dir, id, code, now = Date.now()) {
  const d = getDraft(dir, id);
  if (!d || d.status !== 'pending') return { ok: false, reason: 'not-pending' };
  if (!d.code || now > Number(d.codeExpires || 0)) return { ok: false, reason: 'no-code' };
  const a = Buffer.from(String(code ?? ''));
  const b = Buffer.from(d.code);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad-code' };
  return { ok: true, draft: d };
}

export const markSent = (dir, id, now = Date.now()) => update(dir, id, { status: 'sent', sentAt: now, code: '' });
export const markDiscarded = (dir, id, now = Date.now()) => update(dir, id, { status: 'discarded', discardedAt: now, code: '' });

// Consume the confirmation before network I/O. A crash or lost response leaves
// an explicit uncertain receipt and cannot make the draft sendable again.
export function reserveDraft(dir,id,code,now=Date.now()) {
  const check=checkCode(dir,id,code,now);
  if (!check.ok) return false;
  return !!update(dir,id,{status:'unknown',attemptedAt:now,code:''});
}
export const recentReceipts=dir=>Object.values(read(dir).drafts).filter(d=>['unknown','sent'].includes(d.status))
  .sort((a,b)=>(b.attemptedAt??0)-(a.attemptedAt??0)).slice(0,15).map(({id,status})=>({id,status}));
