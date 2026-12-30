import { dataPath } from './paths.mjs';
// Denia 本地日记与 QQ 空间草稿存储（纯本地，无网络写操作）。
//
// 边界：
//   · 只允许读写 <diaryRoot>/entries、<diaryRoot>/drafts、<diaryRoot>/state、<diaryRoot>/logs；
//     所有路径都经过 id/date 白名单校验，不接受调用方传入的任意路径。
//   · 日记写入是原子的（同目录临时文件 + rename），重启后可直接从磁盘读回。
//   · 相同日期 + 相同正文（或相同 idempotencyKey）不会重复写入，返回已有条目。
//   · API Key / Token / 密码类内容拒绝写入；QQ 空间草稿额外标记“疑似私聊/QQ 号”供人工复核。
//   · 草稿默认 private，且 publishAuthorized 默认为 false；本文件没有任何真实发布动作。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { DIARY_DIR } from './paths.mjs';

export const DIARY_VERSION = 1;
// The selected standalone profile owns the diary and all its drafts.
export const DEFAULT_DIARY_ROOT = DIARY_DIR;

export const DEFAULT_DIARY_CONFIG = Object.freeze({
  scheduler: {
    enabled: true,
    time: '22:30',
    quietStart: '23:30',
    quietEnd: '07:30',
    maxRunsPerDay: 1,
    maxWakesPerDay: 2,
    retryDelayMs: 30 * 60 * 1000,
    maxAttempts: 3,
    catchUpWindowMs: 6 * 60 * 60 * 1000,
    busyWindowMs: 10 * 60 * 1000,
    verifyDelayMs: 90 * 1000,
  },
  qzone: {
    draftsEnabled: true,
    // 模型侧没有发布工具；真实发布只能由主人本人在 QQ 私聊里两步确认（桥接入口）。
    // publishDisabled 是运维急停开关：置 true 后连主人命令也拒绝发布（预览/状态仍可用）。
    publishAuthorized: false,
    publishDisabled: false,
  },
});

const ENTRY_ID_RE = /^\d{4}-\d{2}-\d{2}-\d{6}-[a-f0-9]{6}$/;
const DRAFT_ID_RE = /^q-\d{4}-\d{2}-\d{2}-\d{6}-[a-f0-9]{6}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TRIGGERS = new Set(['scheduler', 'manual', 'chat', 'test', 'unknown']);
const DRAFT_SOURCES = new Set(['diary', 'interest', 'bili', 'own_view', 'public_info', 'unknown']);
const VISIBILITIES = new Set(['private', 'friends', 'public']);

const SECRET_PATTERNS = [
  ['private_key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['api_key', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['github_token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/],
  ['bearer_token', /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i],
  ['credential_assignment', /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|cookie)\s*[:=：]\s*[^\s，。；;]{8,}/i],
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, patch) {
  if (!isPlainObject(base)) return isPlainObject(patch) ? { ...patch } : base;
  if (!isPlainObject(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeClock(value, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m) return fallback;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return fallback;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function normalizeDiaryConfig(raw = {}) {
  const merged = deepMerge(DEFAULT_DIARY_CONFIG, isPlainObject(raw) ? raw : {});
  const s = isPlainObject(merged.scheduler) ? merged.scheduler : {};
  const q = isPlainObject(merged.qzone) ? merged.qzone : {};
  return {
    scheduler: {
      enabled: s.enabled !== false,
      time: normalizeClock(s.time, DEFAULT_DIARY_CONFIG.scheduler.time),
      quietStart: normalizeClock(s.quietStart, DEFAULT_DIARY_CONFIG.scheduler.quietStart),
      quietEnd: normalizeClock(s.quietEnd, DEFAULT_DIARY_CONFIG.scheduler.quietEnd),
      maxRunsPerDay: clampInt(s.maxRunsPerDay, 1, 1, 4),
      maxWakesPerDay: clampInt(s.maxWakesPerDay, 2, 1, 8),
      retryDelayMs: clampInt(s.retryDelayMs, DEFAULT_DIARY_CONFIG.scheduler.retryDelayMs, 60_000, 6 * 3600_000),
      maxAttempts: clampInt(s.maxAttempts, 3, 1, 6),
      catchUpWindowMs: clampInt(s.catchUpWindowMs, DEFAULT_DIARY_CONFIG.scheduler.catchUpWindowMs, 0, 24 * 3600_000),
      busyWindowMs: clampInt(s.busyWindowMs, DEFAULT_DIARY_CONFIG.scheduler.busyWindowMs, 0, 2 * 3600_000),
      verifyDelayMs: clampInt(s.verifyDelayMs, DEFAULT_DIARY_CONFIG.scheduler.verifyDelayMs, 0, 10 * 60_000),
    },
    qzone: {
      draftsEnabled: q.draftsEnabled !== false,
      publishAuthorized: q.publishAuthorized === true,
      publishDisabled: q.publishDisabled === true,
    },
  };
}

export function resolveDiaryRoot(root = '') {
  const wanted = String(root ?? '').trim();
  return path.resolve(wanted || DEFAULT_DIARY_ROOT);
}

export function ensureLayout(root = '') {
  const base = resolveDiaryRoot(root);
  for (const dir of ['entries', 'drafts', 'drafts/qzone', 'state', 'logs']) {
    fs.mkdirSync(path.join(base, dir), { recursive: true });
  }
  return base;
}

export function loadDiaryConfig(root = '') {
  const base = resolveDiaryRoot(root);
  try {
    let text = fs.readFileSync(path.join(base, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return normalizeDiaryConfig(JSON.parse(text));
  } catch {
    return normalizeDiaryConfig({});
  }
}

export function atomicWriteText(file, text, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', mode);
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch {}
    fs.closeSync(fd);
    fd = null;
    try {
      fs.renameSync(tmp, file);
    } catch {
      // Windows 上目标被占用时 rename 可能失败；退回“复制覆盖”，仍不直接写正式文件。
      fs.copyFileSync(tmp, file);
      try { fs.unlinkSync(tmp); } catch {}
    }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

export function atomicWriteJson(file, value) {
  atomicWriteText(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJsonSafe(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function detectSecret(text) {
  const s = String(text ?? '');
  for (const [label, re] of SECRET_PATTERNS) {
    if (re.test(s)) return label;
  }
  return '';
}

export function localDateKey(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function localTimeKey(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
}

function cleanLine(value, max = 120) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function normalizeTopics(topics) {
  const list = Array.isArray(topics)
    ? topics
    : (typeof topics === 'string' ? topics.split(/[,，、]/) : []);
  const out = [];
  for (const item of list) {
    const v = cleanLine(item, 40);
    if (v && !out.includes(v)) out.push(v);
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeRefs(refs) {
  if (!Array.isArray(refs)) return [];
  return [...new Set(refs.map((v) => cleanLine(v, 120)).filter(Boolean))].slice(0, 20);
}

function normalizeBody(body) {
  return String(body ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .trim();
}

function entryFile(root, id) {
  const base = resolveDiaryRoot(root);
  const file = path.join(base, 'entries', id.slice(0, 4), id.slice(5, 7), `${id}.md`);
  const resolved = path.resolve(file);
  if (!resolved.startsWith(path.resolve(base) + path.sep)) throw new Error('路径越界');
  return resolved;
}

function draftFile(root, id) {
  const base = resolveDiaryRoot(root);
  const file = path.join(base, 'drafts', 'qzone', `${id}.json`);
  const resolved = path.resolve(file);
  if (!resolved.startsWith(path.resolve(base) + path.sep)) throw new Error('路径越界');
  return resolved;
}

function walkFiles(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function listEntryFiles(root) {
  return walkFiles(path.join(resolveDiaryRoot(root), 'entries'))
    .filter((f) => f.endsWith('.md'))
    .sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
}

function parseEntryText(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''));
  if (!m) return null;
  let meta;
  try { meta = yaml.load(m[1]); } catch { return null; }
  if (!isPlainObject(meta) || !ENTRY_ID_RE.test(String(meta.id ?? ''))) return null;
  return { meta, body: m[2] ?? '' };
}

function readMeta(file) {
  try {
    const parsed = parseEntryText(fs.readFileSync(file, 'utf8'));
    if (!parsed) return null;
    return { ...parsed.meta, path: file, preview: cleanLine(parsed.body, 160) };
  } catch {
    return null;
  }
}

function frontmatter(meta) {
  const lines = ['---'];
  for (const key of [
    'version', 'id', 'date', 'time', 'createdAt', 'timezone', 'utcOffsetMinutes',
    'trigger', 'topics', 'mood', 'memoryRefs', 'contentHash', 'idempotencyKey',
  ]) {
    if (meta[key] === undefined || meta[key] === '') continue;
    lines.push(`${key}: ${JSON.stringify(meta[key])}`);
  }
  lines.push('---');
  return lines.join('\n');
}

export function appendLog(root, name, record) {
  const base = ensureLayout(root);
  const file = path.join(base, 'logs', `${name}.jsonl`);
  try {
    const st = fs.statSync(file);
    if (st.size > 5 * 1024 * 1024) {
      const old = `${file}.1`;
      try { fs.rmSync(old, { force: true }); } catch {}
      try { fs.renameSync(file, old); } catch {}
    }
  } catch {}
  try {
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, 'utf8');
  } catch {}
}

export function writeEntry(root = '', input = {}, { now = new Date(), timeZone } = {}) {
  const base = ensureLayout(root);
  const body = normalizeBody(input.body);
  if (!body) return { ok: false, error: '正文不能为空' };
  if (body.length > 20_000) return { ok: false, error: '正文过长（上限 20000 字）' };
  const secret = detectSecret(body);
  if (secret) return { ok: false, error: `检测到疑似凭证（${secret}），已拒绝写入` };
  const triggerRaw = cleanLine(input.trigger, 20).toLowerCase();
  const trigger = TRIGGERS.has(triggerRaw) ? triggerRaw : 'unknown';
  const topics = normalizeTopics(input.topics);
  const images = normalizeDraftImages(input.images);
  const memoryRefs = normalizeRefs(input.memoryRefs);
  const mood = cleanLine(input.mood, 40);
  const idempotencyKey = cleanLine(input.idempotencyKey, 120);
  const contentHash = sha256(body);
  const wall = timeZone ? new Intl.DateTimeFormat('sv-SE',{timeZone,dateStyle:'short',timeStyle:'medium'}).format(now) : '';
  const date = wall ? wall.slice(0,10) : localDateKey(now);
  const time = wall ? wall.slice(-8).replaceAll(':','') : localTimeKey(now);
  const createdAt = now.toISOString();

  // 去重：同一天相同正文，或任意最近条目使用相同 idempotencyKey。
  for (const file of listEntryFiles(base).slice(0, 200)) {
    const meta = readMeta(file);
    if (!meta) continue;
    if (idempotencyKey && meta.idempotencyKey === idempotencyKey) {
      return { ok: true, status: 'deduped', deduped: true, id: meta.id, path: file, date: meta.date, contentHash: meta.contentHash };
    }
    if (meta.date === date && meta.contentHash === contentHash) {
      return { ok: true, status: 'deduped', deduped: true, id: meta.id, path: file, date: meta.date, contentHash };
    }
  }

  let id = '';
  let file = '';
  for (let i = 0; i < 8; i += 1) {
    id = `${date}-${time}-${crypto.randomBytes(3).toString('hex')}`;
    file = entryFile(base, id);
    if (!fs.existsSync(file)) break;
    id = '';
  }
  if (!id) return { ok: false, error: '无法分配日记 id' };

  const meta = {
    version: DIARY_VERSION,
    id,
    date,
    time: `${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}`,
    createdAt,
    timezone: timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'local',
    utcOffsetMinutes: wall ? Math.round((Date.parse(date+'T'+wall.slice(-8)+'Z')-now.getTime())/60000) : -now.getTimezoneOffset(),
    trigger,
    topics,
    mood,
    memoryRefs,
    contentHash,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
  const text = `${frontmatter(meta)}\n\n${body}\n`;
  atomicWriteText(file, text);
  appendLog(base, 'diary-tool', {
    tool: 'write_diary', ok: true, status: 'written', id, path: file, bytes: Buffer.byteLength(text, 'utf8'),
  });
  return { ok: true, status: 'written', deduped: false, id, path: file, date, createdAt, contentHash };
}

export function listEntries(root = '', { limit = 20, from = '', to = '' } = {}) {
  const base = resolveDiaryRoot(root);
  if (from && !DATE_RE.test(from)) return { ok: false, error: 'from 必须是 YYYY-MM-DD' };
  if (to && !DATE_RE.test(to)) return { ok: false, error: 'to 必须是 YYYY-MM-DD' };
  const cap = Math.min(100, Math.max(1, Math.round(Number(limit) || 20)));
  const entries = [];
  let corrupt = 0;
  for (const file of listEntryFiles(base)) {
    const meta = readMeta(file);
    if (!meta) { corrupt += 1; continue; }
    if (from && meta.date < from) continue;
    if (to && meta.date > to) continue;
    entries.push({
      id: meta.id,
      date: meta.date,
      time: meta.time,
      createdAt: meta.createdAt,
      trigger: meta.trigger,
      topics: Array.isArray(meta.topics) ? meta.topics : [],
      mood: meta.mood ?? '',
      preview: meta.preview,
      path: meta.path,
    });
    if (entries.length >= cap) break;
  }
  return { ok: true, entries, count: entries.length, corrupt };
}

function findEntryFileByDate(root, date) {
  for (const file of listEntryFiles(root)) {
    const meta = readMeta(file);
    if (meta?.date === date) return file;
  }
  return '';
}

export function readEntry(root = '', { id = '', date = '' } = {}) {
  const base = resolveDiaryRoot(root);
  let file = '';
  if (id) {
    if (!ENTRY_ID_RE.test(id)) return { ok: false, error: 'id 格式无效' };
    file = entryFile(base, id);
  } else if (date) {
    if (!DATE_RE.test(date)) return { ok: false, error: 'date 必须是 YYYY-MM-DD' };
    file = findEntryFileByDate(base, date);
    if (!file) return { ok: false, error: '这一天没有日记' };
  } else {
    return { ok: false, error: '必须提供 id 或 date' };
  }
  try {
    const parsed = parseEntryText(fs.readFileSync(file, 'utf8'));
    if (!parsed) return { ok: false, error: '日记文件损坏或格式不兼容' };
    return { ok: true, entry: { ...parsed.meta, body: parsed.body, path: file } };
  } catch {
    return { ok: false, error: '日记文件不存在' };
  }
}

export function searchEntries(root = '', { query = '', limit = 20 } = {}) {
  const q = cleanLine(query, 100);
  if (!q) return { ok: false, error: 'query 不能为空' };
  const cap = Math.min(50, Math.max(1, Math.round(Number(limit) || 20)));
  const needle = q.toLowerCase();
  const hits = [];
  for (const file of listEntryFiles(root)) {
    let parsed;
    try { parsed = parseEntryText(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (!parsed) continue;
    const body = parsed.body;
    const topics = Array.isArray(parsed.meta.topics) ? parsed.meta.topics.join(' ') : '';
    const idxBody = body.toLowerCase().indexOf(needle);
    const idxTopics = topics.toLowerCase().indexOf(needle);
    if (idxBody < 0 && idxTopics < 0) continue;
    let snippet = '';
    if (idxBody >= 0) {
      const start = Math.max(0, idxBody - 50);
      snippet = cleanLine(body.slice(start, idxBody + needle.length + 100), 180);
    } else {
      snippet = cleanLine(topics, 180);
    }
    hits.push({
      id: parsed.meta.id,
      date: parsed.meta.date,
      time: parsed.meta.time,
      topics: Array.isArray(parsed.meta.topics) ? parsed.meta.topics : [],
      snippet,
      path: file,
    });
    if (hits.length >= cap) break;
  }
  return { ok: true, query: q, count: hits.length, entries: hits };
}


function normalizeDraftImages(images, outboundDir = dataPath('state/outbound-images')) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const out = [];
  for (const raw of images.slice(0, 9)) {
    const fn = path.basename(String(raw || '').trim());
    if (!/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp)$/i.test(fn)) continue;
    const abs = path.join(outboundDir, fn);
    if (fs.existsSync(abs) && !out.includes(fn)) out.push(fn);
  }
  return out;
}

export function createDraft(root = '', input = {}, { now = new Date() } = {}) {
  const base = ensureLayout(root);
  const cfg = loadDiaryConfig(base);
  if (!cfg.qzone.draftsEnabled) return { ok: false, error: 'QQ 空间草稿功能已关闭' };
  const body = normalizeBody(input.body);
  if (!body) return { ok: false, error: '草稿正文不能为空' };
  if (body.length > 1000) return { ok: false, error: '草稿过长（上限 1000 字）' };
  const secret = detectSecret(body);
  if (secret) return { ok: false, error: `检测到疑似凭证（${secret}），已拒绝生成草稿` };
  const sourceRaw = cleanLine(input.source, 20).toLowerCase();
  const source = DRAFT_SOURCES.has(sourceRaw) ? sourceRaw : 'unknown';
  const visibilityRaw = cleanLine(input.visibility, 20).toLowerCase();
  const visibility = VISIBILITIES.has(visibilityRaw) ? visibilityRaw : 'private';
  const sourceDiaryId = cleanLine(input.sourceDiaryId, 60);
  if (sourceDiaryId) {
    const ref = readEntry(base, { id: sourceDiaryId });
    if (!ref.ok) return { ok: false, error: 'sourceDiaryId 指向的日记不存在', detail: ref.error };
  }
  const topics = normalizeTopics(input.topics);
  const images = normalizeDraftImages(input.images);
  const idempotencyKey = cleanLine(input.idempotencyKey, 120);
  const contentHash = sha256(body);
  const warnings = [];
  if (/(?<!\d)\d{6,12}(?!\d)/.test(body)) warnings.push('possible_qq_number');
  if (/(私聊|聊天记录|群聊记录|群友说|对方说|截图)/.test(body)) warnings.push('possible_private_context');
  if (/https?:\/\//i.test(body)) warnings.push('contains_external_link');

  // 草稿去重：相同正文不重复生成。
  const files = walkFiles(path.join(base, 'drafts', 'qzone'))
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
  for (const file of files.slice(0, 100)) {
    const existing = readJsonSafe(file, null);
    if (!existing) continue;
    if (idempotencyKey && existing.idempotencyKey === idempotencyKey) {
      return { ok: true, status: 'deduped', deduped: true, id: existing.id, path: file, contentHash: existing.contentHash };
    }
    if (existing.contentHash === contentHash) {
      return { ok: true, status: 'deduped', deduped: true, id: existing.id, path: file, contentHash };
    }
  }

  const date = localDateKey(now);
  const time = localTimeKey(now);
  let id = '';
  let file = '';
  for (let i = 0; i < 8; i += 1) {
    id = `q-${date}-${time}-${crypto.randomBytes(3).toString('hex')}`;
    file = draftFile(base, id);
    if (!fs.existsSync(file)) break;
    id = '';
  }
  if (!id) return { ok: false, error: '无法分配草稿 id' };

  const draft = {
    version: DIARY_VERSION,
    id,
    status: 'draft',
    createdAt: now.toISOString(),
    date,
    time: `${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}`,
    source,
    sourceDiaryId,
    visibility,
    topics,
    images,
    body,
    contentHash,
    warnings,
    needsReview: warnings.length > 0,
    publishAuthorized: cfg.qzone.publishAuthorized === true,
    published: false,
    publishedAt: null,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
  atomicWriteJson(file, draft);
  appendLog(base, 'diary-tool', {
    tool: 'qzone_draft_create', ok: true, status: 'draft', id, path: file, bytes: Buffer.byteLength(body, 'utf8'),
    warnings,
  });
  return {
    ok: true, status: 'draft', id, path: file, date, createdAt: draft.createdAt,
    contentHash, warnings, needsReview: draft.needsReview,
    publishAuthorized: draft.publishAuthorized,
  };
}

/**
 * 未过期的「待主人确认」请求 → 草稿 id 映射。一次列表只扫一遍请求目录，
 * 避免每份草稿各读一次（列表最多 100 条）。
 */
function pendingConfirmationMap(base) {
  const map = new Map();
  const dir = path.join(base, 'state', 'qzone-requests');
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return map; }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const record = readJsonSafe(path.join(dir, file), null);
    if (!record || record.status !== 'pending' || !record.id) continue;
    if (!(Date.parse(record.expiresAt) > Date.now())) continue;
    const prev = map.get(record.id);
    if (!prev || String(record.at || '') > String(prev.at || '')) map.set(record.id, record);
  }
  return map;
}

/**
 * 发布回执 → 对外状态。列表和详情必须走同一份逻辑，否则会出现
 * 「列表显示未发布、详情显示已发布」这种自相矛盾（发布是不可逆操作，状态不能有两个版本）。
 * 优先级：已确认发布结果（published/failed）> 发布尝试中/未知 > 待主人确认 > 草稿本身状态。
 */
function publishStateOf(base, id, pendingMap = null) {
  const receipt = readJsonSafe(path.join(base, 'state', 'qzone-publish', id + '.json'), null);
  if (receipt?.status === 'published' && typeof receipt?.tid === 'string') {
    return { publishStatus: 'published', published: true, publishedAt: receipt.publishedAt ?? null, tid: String(receipt.tid),
      requestId: typeof receipt.requestId === 'string' ? receipt.requestId : '', failedAt: null, error: '' };
  }
  if (receipt?.status === 'failed') {
    return { publishStatus: 'failed', published: false, publishedAt: null, tid: '', failedAt: receipt.failedAt ?? null,
      error: typeof receipt.error === 'string' ? receipt.error : '', requestId: typeof receipt.requestId === 'string' ? receipt.requestId : '' };
  }
  if (receipt?.status === 'pending') {
    return { publishStatus: 'pending', published: false, publishedAt: null, tid: '', failedAt: null, error: '',
      requestId: typeof receipt.requestId === 'string' ? receipt.requestId : '' };
  }
  if (receipt) {
    return { publishStatus: 'unknown', published: false, publishedAt: null, tid: '', failedAt: receipt.failedAt ?? null,
      error: typeof receipt.error === 'string' ? receipt.error : '', requestId: typeof receipt.requestId === 'string' ? receipt.requestId : '' };
  }
  const pending = (pendingMap || pendingConfirmationMap(base)).get(id);
  if (pending) {
    return { publishStatus: 'pending_confirmation', published: false, publishedAt: null, tid: '', failedAt: null, error: '',
      requestId: String(pending.requestId || ''), expiresAt: pending.expiresAt ?? null };
  }
  return { publishStatus: 'none', published: false, publishedAt: null, tid: '', failedAt: null, error: '', requestId: '' };
}

function withPublishState(base, d, pendingMap = null) {
  const state = publishStateOf(base, d.id, pendingMap);
  // 回执丢了也不要丢掉草稿文件里已经写下的发布结果（发布是既成事实，不能被“没有回执”抹掉）。
  const draftStatus = d.status === 'published' || d.status === 'failed' ? d.status : '';
  const status = state.publishStatus === 'published' ? 'published'
    : state.publishStatus === 'failed' ? 'failed'
    : state.publishStatus === 'pending_confirmation' ? 'pending_confirmation'
    : state.publishStatus === 'pending' ? 'publish_pending'
    : state.publishStatus === 'unknown' ? 'unknown'
    : (draftStatus || d.status);
  const published = state.published || d.published === true;
  return {
    ...d,
    status,
    published,
    publishedAt: state.publishedAt ?? (published ? (d.publishedAt ?? null) : null),
    failedAt: state.failedAt ?? d.failedAt ?? null,
    error: state.error || (typeof d.error === 'string' ? d.error : ''),
    requestId: state.requestId || (typeof d.requestId === 'string' ? d.requestId : ''),
    ...(state.tid ? { tid: state.tid } : {}),
    publishStatus: state.publishStatus,
    ...(state.expiresAt ? { requestExpiresAt: state.expiresAt } : {}),
  };
}

export function listDrafts(root = '', { limit = 20 } = {}) {
  const base = resolveDiaryRoot(root);
  const cap = Math.min(100, Math.max(1, Math.round(Number(limit) || 20)));
  const files = walkFiles(path.join(base, 'drafts', 'qzone'))
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
  const drafts = [];
  let corrupt = 0;
  const pendingMap = pendingConfirmationMap(base);
  for (const file of files) {
    const d = readJsonSafe(file, null);
    if (!d || !DRAFT_ID_RE.test(String(d.id ?? ''))) { corrupt += 1; continue; }
    const merged = withPublishState(base, d, pendingMap);
    drafts.push({
      id: merged.id, status: merged.status, createdAt: merged.createdAt, date: merged.date, source: merged.source,
      visibility: merged.visibility, topics: Array.isArray(merged.topics) ? merged.topics : [],
      preview: cleanLine(merged.body, 160), warnings: merged.warnings ?? [],
      needsReview: merged.needsReview === true, published: merged.published, publishedAt: merged.publishedAt,
      publishStatus: merged.publishStatus, failedAt: merged.failedAt ?? null, error: merged.error || '',
      requestId: merged.requestId || '', ...(merged.requestExpiresAt ? { requestExpiresAt: merged.requestExpiresAt } : {}),
      ...(merged.tid ? { tid: merged.tid } : {}), path: file,
    });
    if (drafts.length >= cap) break;
  }
  return { ok: true, drafts, count: drafts.length, corrupt };
}

export function readDraft(root = '', { id = '' } = {}) {
  const base = resolveDiaryRoot(root);
  if (!DRAFT_ID_RE.test(String(id ?? ''))) return { ok: false, error: '草稿 id 格式无效' };
  const file = draftFile(base, id);
  const d = readJsonSafe(file, null);
  if (!d || d.id !== id) return { ok: false, error: '草稿不存在' };
  return { ok: true, draft: { ...withPublishState(base, d), path: file } };
}

export function previewDraft(root = '', { id = '' } = {}) {
  const got = readDraft(root, { id });
  if (!got.ok) return got;
  const cfg = loadDiaryConfig(root);
  return {
    ok: true,
    dryRun: true,
    id: got.draft.id,
    sent: false,
    publishAuthorized: cfg.qzone.publishAuthorized === true,
    wouldCall: 'send_qzone_msg',
    payloadDraft: {
      content: got.draft.body,
      images: [],
      // SnowLuma 的 ugc_right 取值需按实际版本确认；未授权前不猜测、不发送。
      ugc_right: 'requires-confirmation',
      target_uins: [],
    },
    visibility: got.draft.visibility,
    warnings: got.draft.warnings ?? [],
    note: '这是本地 dry-run：没有向 QQ / QQ 空间发送任何请求。真实发布尚未授权。',
  };
}
