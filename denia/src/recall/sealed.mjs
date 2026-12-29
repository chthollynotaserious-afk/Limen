// M4: sealed zone + forget list. The authoritative list is a separate JSON file
// under stateDir (never inside the memory SQLite DB). The JSON file stores only
// identifiers, timestamps, hashes and safe impressions — never raw chat text.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { STATE_DIR } from '../paths.mjs';
import { extractExplicitFeeling, isProtectedEvent } from './fade.mjs';
import { createMessageHistory } from '../message-history.js'; // M4-R2: read chat by message id through the existing history index
import { createOpenItems } from './open-items.mjs'; // unfinished todos are never sealed at the source
import DAILY_TOPIC_DATA from './daily-topics.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
export const SEALED_FILE_NAME = 'memory-sealed.json';
export const SEALED_BACKUP_SUFFIX = '.bak';
export const SEALED_VERSION = 1;
export const SEAL_GROUP_DAYS = 180;
export const SEAL_PRIVATE_DAYS = 365;
export const IMPRESSION_WEEK_MS = 7 * DAY_MS;
export const SEALED_META_PRESENT = 'sealed_list_present';
export const SEALED_META_COUNT = 'sealed_list_count';
export const SEALED_META_VERSION = 'sealed_list_version';
export const SEALED_DEFAULT_ENABLED = true;
export const FORGET_DEFAULT_ENABLED = true;

const UNREADABLE_LOGGED = new Set();
const BACKUP_LOGGED = new Set();
const SNAPSHOT_CACHE = new Map();
const SNAPSHOT_INDEX = new WeakMap();
const IMPRESSION_INDEX = new WeakMap();
const HISTORY_READERS = new Map();
const LAST_SWEEP_AT = new Map();

function cloneState(state) {
  const s = state || emptyState();
  const served = {};
  for (const [k, v] of Object.entries(s.impressionServed || {})) {
    if (Number.isFinite(Number(v)) && Number(v) > 0) served[k] = Number(v);
  }
  return {
    version: s.version || SEALED_VERSION,
    updatedAt: s.updatedAt || 0,
    sealed: (s.sealed || []).map((e) => ({ ...e, hashes: Array.isArray(e.hashes) ? e.hashes.slice() : [] })),
    forgotten: (s.forgotten || []).map((e) => ({ ...e, hashes: Array.isArray(e.hashes) ? e.hashes.slice() : [] })),
    impressions: (s.impressions || []).map((imp) => ({
      ...imp,
      tokenHashes: Array.isArray(imp.tokenHashes) ? imp.tokenHashes.slice() : [],
      messageIds: Array.isArray(imp.messageIds) ? imp.messageIds.slice() : [],
    })),
    impressionServed: served,
  };
}

function indexesForSnapshot(snapshot) {
  let idx = SNAPSHOT_INDEX.get(snapshot);
  if (idx) return idx;
  const state = snapshot?.state || emptyState();
  const all = [...(state.sealed || []), ...(state.forgotten || [])];
  const byId = new Map();
  const byMessageId = new Map();
  const byKey = new Map();
  const byKeyNoAt = new Map();
  const allNoAt = [];
  const byBucket = new Map();
  for (const entry of all) {
    if (!entry) continue;
    byId.set(`${entry.key}\u0000${entry.messageId}`, entry);
    if (!byMessageId.has(entry.messageId)) byMessageId.set(entry.messageId, []);
    byMessageId.get(entry.messageId).push(entry);
    if (!byKey.has(entry.key)) byKey.set(entry.key, []);
    byKey.get(entry.key).push(entry);
    if (Number(entry.at) > 0) {
      const bucketKey = `${entry.key}\u0000${Math.floor(Number(entry.at) / 1000)}`;
      if (!byBucket.has(bucketKey)) byBucket.set(bucketKey, []);
      byBucket.get(bucketKey).push(entry);
    } else {
      allNoAt.push(entry);
      if (!byKeyNoAt.has(entry.key)) byKeyNoAt.set(entry.key, []);
      byKeyNoAt.get(entry.key).push(entry);
    }
  }
  idx = { all, byId, byMessageId, byKey, byKeyNoAt, allNoAt, byBucket };
  SNAPSHOT_INDEX.set(snapshot, idx);
  return idx;
}

const STOP_TOKENS = new Set([
  '我们', '你们', '他们', '她们', '自己', '大家', '别人', '这个', '那个', '这些', '那些',
  '这里', '那里', '这样', '那样', '什么', '怎么', '怎样', '为什么', '哪个', '哪里', '哪些',
  '是不是', '有没有', '能不能', '会不会', '可以', '还是', '就是', '但是', '可是', '不过',
  '因为', '所以', '然后', '如果', '虽然', '而且', '或者', '已经', '现在', '今天', '昨天',
  '明天', '刚才', '刚刚', '最近', '以前', '以后', '之前', '之后', '时候', '当时', '有点',
  '一点', '一下', '一起', '一个', '一些', '一直', '一样', '一般', '比较', '非常', '特别',
  '觉得', '知道', '记得', '记住', '忘记', '说过', '说的', '事情', '东西', '地方', '情况',
  '时间', '意思', '感觉', '告诉', '好像', '可能', '应该', '还有', '没有', '帮我', '帮忙',
  '真的', '其实', '算是', '多少', '起来', '出来', '回来', '过来', '上去', '下去', '进去',
  '朋友', '主人', '大概', '差不多', '比如说', '对了', '好的', '好吧', '行吧', '谢谢',
  '哈哈哈', '嗯嗯', '那个事', '那件事', '这件事', '一件', '有件', '一件', '东西', '事情',
]);
const FEELING_WORDS_SAFE = /^(?:开心|高兴|难过|伤心|生气|委屈|紧张|害怕|放心|安心|感动|心疼|无聊|惊喜|轻松|舒服|温暖|尴尬|失望|焦虑|孤独|满足|踏实|平静|后悔|嫉妒|不安|担心|释然|期待|兴奋|低落|烦躁|愧疚|暖和|累|困)$/;
// Ordinary words that can plausibly show up in two unrelated events; sharing
// one of these is not evidence that the owner re-told the same thing.
const COMMON_SHARED_TOKENS = new Set(`
东西 事情 时候 时间 地方 问题 情况 状态 感觉 心情 身体 朋友 家人 同事 同学 老师 医生 主人 自己 大家 别人 我们 你们 他们 她们
什么 怎么 为什么 因为 所以 然后 但是 不过 还是 或者 而且 如果 虽然 可以 可能 应该 需要 觉得 知道 记得 忘记 想起 告诉 说话 聊天 聊聊 问问 看看 试试 帮忙 帮我
一起 一直 一样 一般 比较 非常 特别 有点 有些 一点 一下 一些 还有 没有 不是 就是 也是 都是 只是 只要 只有 除了 关于 对于 按照 根据 通过 为了 由于 因此 比如 例如
确实 实在 真的 其实 好像 一定 必须 打算 决定 计划 安排 商量 讨论 联系 回复 回答 发现 整理 收拾 准备 开始 结束 完成 继续 已经 现在 最近 以前 以后 之前 之后 当时 刚才 刚刚
今天 昨天 明天 前天 后天 那天 这天 一天 两天 几天 每天 那次 这次 上回 下回 早上 上午 中午 下午 晚上 夜里 周末 假期 出去 回来 过来 起来 下来 上来 进去 过去 回去 出来 看到 听到 闻到 买到 吃到 用到 放到 拿到 带到 找到 想到 遇到 碰到 收到
送给 借给 还给 说完 做完 买完 吃完 回家 出门 上班 下班 打开 关上 拿起 放下 穿上 脱下 打扫 清理 变化 区别 关系 影响 作用 好处 坏处 优点 缺点 机会 条件 环境 气氛 味道 颜色 声音 样子 形状 大小 远近 左右 上下 前后 中间 旁边 对面 附近 周围
到处 这里 那里 哪里 这样 那样 怎样 这么 那么 多么 十分 相当 稍微 一点儿 许多 很多 不少 全部 所有 每个 各个 各种 另外 其他 别的 一切 任何 某些 某个 一个 两个 几个 半个 这次 那次 上次 下次 每次 这回 那回 上回 下回 第一 第二 最后 最初 起初 后来
接着 于是 可是 然而 尽管 即使 哪怕 除非 既然 假如 要是 否则 不然 并且 同时 此外 以及 要么 不但 不仅 而是 至少 最多 大约 差不多 几乎 简直 尤其 甚至 一同 单独 分别 各自 互相 彼此 当然 果然 居然
竟然 偶然 偶尔 常常 经常 往往 总是 始终 从来 向来 永远 暂时 临时 马上 立刻 立即 赶紧 赶快 连忙 急忙 慢慢 渐渐 逐渐 终于 到底 究竟 毕竟 不如 干脆 宁可 宁愿 万一 以免 免得 以便 用来
`.trim().split(/\s+/).filter(Boolean));

const SHARED_NON_TOPIC_CHARS = new Set('的了着过吗呢吧啊呀哦嗯啦嘛么把被在和与及跟给对是有就也都还又再很太最更不没我你他她它这那哪什么怎为以于或但而且因所如若则其此该每各种件个些点下来去到出回上下里外前后时候');
export function isCommonSharedToken(token) {
  const t = String(token ?? '');
  if (!t) return true;
  if (COMMON_SHARED_TOKENS.has(t)) return true;
  if (SHARED_NON_TOPIC_CHARS.has(t[0]) || SHARED_NON_TOPIC_CHARS.has(t[t.length - 1])) return true;
  return false;
}

export function isStoreCommonToken(token) {
  const t = String(token ?? '');
  if (!t) return true;
  if (COMMON_SHARED_TOKENS.has(t)) return true;
  for (const ch of t) {
    if ('的了着过吗呢吧啊呀哦嗯啦嘛么'.includes(ch)) return true;
  }
  return false;
}

function safeLog(log, line) {
  try { if (typeof log === 'function') log(line); } catch {}
}

function logUnreadableOnce(file, reason, log) {
  const key = `${file}\u0000${reason}`;
  if (UNREADABLE_LOGGED.has(key)) return;
  UNREADABLE_LOGGED.add(key);
  safeLog(log, `[memory-sealed] unavailable: ${reason}`);
}

export function backupFileFor(file) {
  const target = String(file ?? '');
  if (!target) return '';
  if (target.endsWith(SEALED_BACKUP_SUFFIX)) return target;
  return `${target}${SEALED_BACKUP_SUFFIX}`;
}

function logBackupOnce(file, reason, log) {
  if (typeof log !== 'function') return;
  const key = `${file}\u0000${reason}`;
  if (BACKUP_LOGGED.has(key)) return;
  BACKUP_LOGGED.add(key);
  safeLog(log, `[memory-sealed] warning: primary list unavailable (${reason}); using backup`);
}

function sha1(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex');
}

function normalizeKey(value) {
  return String(value ?? '').trim();
}

function isOwnerPrivateKey(key) {
  return /^private:\d+$/.test(String(key || ''));
}

function keysCompatible(a, b) {
  const ka = normalizeKey(a);
  const kb = normalizeKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  if (ka === 'owner_private' && /^private:/.test(kb)) return true;
  if (kb === 'owner_private' && /^private:/.test(ka)) return true;
  return false;
}

function parseTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : NaN;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
    const p = Date.parse(value);
    return Number.isFinite(p) ? p : NaN;
  }
  return NaN;
}

function cleanText(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').trim();
}

function stripQuoteSegments(text) {
  let s = String(text ?? '');
  if (!s.includes('[引用')) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    const start = s.indexOf('[引用', i);
    if (start < 0) { out += s.slice(i); break; }
    out += s.slice(i, start);
    let depth = 0;
    let end = -1;
    for (let j = start; j < s.length; j += 1) {
      if (s[j] === '[') depth += 1;
      else if (s[j] === ']') {
        depth -= 1;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end < 0) return s;
    i = end + 1;
  }
  return out;
}

function normLoose(text) {
  return cleanText(text)
    .toLowerCase()
    .replace(/\[(?:图片|语音|表情|动画表情|文件|视频|链接|转发消息|cq:[^\]]*)\]/g, ' ')
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
}

function normCompact(text) {
  return normLoose(text).replace(/[\s，。！？；：、,.!?;:'"“”‘’（）()【】\[\]{}<>《》—\-_~～·…]/g, '');
}

function textHashesFor(text) {
  const out = new Set();
  const raw = cleanText(text);
  if (!raw) return out;
  for (const base of [raw, stripQuoteSegments(raw), normLoose(raw), normCompact(raw)]) {
    const s = String(base ?? '').trim();
    if (!s) continue;
    const lower = s.toLowerCase();
    out.add(sha1(lower));
    for (const len of [8, 12, 20, 36, 60, 100, 180, 300]) {
      if (lower.length >= len) out.add(`p${len}:${sha1(lower.slice(0, len))}`);
    }
    const compact = normCompact(s);
    if (compact) {
      out.add(`c:${sha1(compact)}`);
      for (const len of [8, 12, 20, 36, 60, 100]) {
        if (compact.length >= len) out.add(`c${len}:${sha1(compact.slice(0, len))}`);
      }
    }
  }
  return [...out].slice(0, 32);
}

function tokensFor(text) {
  const s = normLoose(text);
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9_]{2,}/g)) out.add(m[0]);
  for (const m of s.matchAll(/\p{Script=Han}+/gu)) {
    const run = m[0];
    if (run.length === 1) out.add(run);
    else for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
  }
  for (const t of [...out]) {
    if (STOP_TOKENS.has(t)) out.delete(t);
    if (/^\d+$/.test(t)) out.delete(t);
    if (/^(?:[0-9零一二两三四五六七八九十百千万]+[年月日号点天周岁个次元块])$/.test(t)) out.delete(t);
  }
  return [...out].slice(0, 96);
}

function tokenHashesOf(tokens) {
  return [...new Set((Array.isArray(tokens) ? tokens : []).map((t) => sha1(`t:${String(t)}`)))].slice(0, 96);
}

function hashesFromTokens(text) {
  return tokenHashesOf(tokensFor(text));
}

function normalizeEntry(raw, kind) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const key = normalizeKey(raw.key ?? raw.conversationKey ?? raw.conversation_key);
  const messageId = String(raw.messageId ?? raw.message_id ?? raw.id ?? '').trim();
  if (!key || !messageId) return null;
  const at = parseTime(raw.at ?? raw.time ?? raw.ts);
  const hashes = Array.isArray(raw.hashes)
    ? raw.hashes.map(String).filter(Boolean)
    : (Array.isArray(raw.textHashes) ? raw.textHashes.map(String).filter(Boolean) : []);
  return {
    key,
    messageId,
    at: Number.isFinite(at) ? at : 0,
    hashes: [...new Set(hashes)].slice(0, 40),
    eventId: String(raw.eventId ?? raw.event_id ?? ''),
    impressionId: String(raw.impressionId ?? raw.impression_id ?? ''),
    speaker: String(raw.speaker ?? ''),
    reason: String(raw.reason ?? ''),
    bytes: Math.max(0, Number(raw.bytes) || 0),
    [kind === 'forgotten' ? 'forgottenAt' : 'sealedAt']: Number.isFinite(parseTime(raw.forgottenAt ?? raw.sealedAt ?? raw.at))
      ? parseTime(raw.forgottenAt ?? raw.sealedAt ?? raw.at) : 0,
  };
}

function impressionByteSize(imp) {
  if (Number(imp?.bytes) > 0) return Math.max(0, Math.round(Number(imp.bytes)));
  try {
    return Buffer.byteLength(JSON.stringify(imp), 'utf8');
  } catch {
    return 0;
  }
}

function normalizeImpression(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = String(raw.id ?? '').trim();
  const key = normalizeKey(raw.key ?? raw.conversationKey);
  if (!id || !key) return null;
  const text = cleanText(raw.text ?? raw.gist ?? '');
  if (!text) return null;
  const at = parseTime(raw.at ?? raw.seasonAt);
  const sealedAt = parseTime(raw.sealedAt ?? raw.createdAt);
  const topic = cleanText(raw.topic ?? raw.short ?? '').replace(/^某件事$/, '');
  const impression = {
    id,
    key,
    eventId: String(raw.eventId ?? raw.event_id ?? ''),
    at: Number.isFinite(at) ? at : 0,
    sealedAt: Number.isFinite(sealedAt) ? sealedAt : (Number.isFinite(at) ? at : 0),
    season: String(raw.season ?? ''),
    withWhom: String(raw.withWhom ?? raw.with ?? ''),
    topic,
    short: String(raw.short ?? topic ?? ''),
    feeling: String(raw.feeling ?? ''),
    speaker: String(raw.speaker ?? 'unknown'),
    text,
    tokenHashes: (() => {
      const hashes = Array.isArray(raw.tokenHashes) ? raw.tokenHashes : (Array.isArray(raw.topicHashes) ? raw.topicHashes : []);
      return hashes.map(String).filter(Boolean).slice(0, 96);
    })(),
    messageIds: Array.isArray(raw.messageIds) ? raw.messageIds.map(String).filter(Boolean).slice(0, 64) : [],
  };
  const stored = Number(raw.bytes);
  impression.bytes = Number.isFinite(stored) && stored > 0 ? Math.round(stored) : impressionByteSize(impression);
  return impression;
}

function emptyState() {
  return { version: SEALED_VERSION, updatedAt: 0, sealed: [], forgotten: [], impressions: [], impressionServed: {} };
}

function normalizeServed(raw) {
  const out = {};
  const source = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw.impressionServed || raw.impression_served || raw.impressionThrottle || {})
    : {};
  for (const [key, value] of Object.entries(source || {})) {
    const k = normalizeKey(key);
    const ts = parseTime(value);
    if (k && Number.isFinite(ts) && ts > 0) out[k] = ts;
  }
  return out;
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hasKnown = Array.isArray(raw.sealed) || Array.isArray(raw.forgotten) || Array.isArray(raw.impressions) || raw.version != null;
  if (!hasKnown) return null;
  const sealed = (Array.isArray(raw.sealed) ? raw.sealed : []).map((e) => normalizeEntry(e, 'sealed')).filter(Boolean);
  const forgotten = (Array.isArray(raw.forgotten) ? raw.forgotten : []).map((e) => normalizeEntry(e, 'forgotten')).filter(Boolean);
  const impressions = (Array.isArray(raw.impressions) ? raw.impressions : []).map(normalizeImpression).filter(Boolean);
  return {
    version: SEALED_VERSION,
    updatedAt: Number.isFinite(parseTime(raw.updatedAt)) ? parseTime(raw.updatedAt) : 0,
    sealed,
    forgotten,
    impressions,
    impressionServed: normalizeServed(raw),
  };
}

export function countSealedState(state) {
  if (!state) return 0;
  return (state.sealed?.length || 0) + (state.forgotten?.length || 0) + (state.impressions?.length || 0);
}

export function resolveSealedFile(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const explicit = o.sealedFile || o.sealedPath || o.memorySealedFile || o.sealed?.file || o.sealed?.sealedFile;
  if (typeof explicit === 'string' && explicit.trim()) return path.resolve(explicit.trim());
  if (typeof o.stateDir === 'string' && o.stateDir.trim()) return path.join(path.resolve(o.stateDir.trim()), SEALED_FILE_NAME);
  for (const p of [o.stateFile, o.socialFile, o.historyFile, o.cardPath, o.file]) {
    if (typeof p === 'string' && p.trim()) {
      try { return path.join(path.dirname(path.resolve(p)), SEALED_FILE_NAME); } catch {}
    }
  }
  if (typeof o.dbPath === 'string' && o.dbPath.trim() && o.dbPath !== ':memory:') {
    return path.join(path.dirname(path.resolve(o.dbPath)), SEALED_FILE_NAME);
  }
  return path.join(path.resolve(STATE_DIR || '.'), SEALED_FILE_NAME);
}

function sqliteCandidatesInDir(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => /\.(?:sqlite|sqlite3|db)$/i.test(name) && !/\.index\.sqlite$/i.test(name));
  } catch {}
  const memoryNamed = names.filter((name) => /memory/i.test(name)).sort();
  const rest = names.filter((name) => !/memory/i.test(name)).sort();
  return [...new Set([...memoryNamed, 'memory-v2.sqlite', 'memory.sqlite', ...rest])];
}

function dbFromOptions(opts = {}) {
  if (opts?.store?.db) return { db: opts.store.db, owned: false };
  if (opts?.db && typeof opts.db.prepare === 'function') return { db: opts.db, owned: false };
  const dbPath = opts?.dbPath || opts?.store?.dbPath;
  if (typeof dbPath === 'string' && dbPath.trim() && dbPath !== ':memory:' && fs.existsSync(dbPath)) {
    try {
      const db = new DatabaseSync(path.resolve(dbPath), { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1000');
      return { db, owned: true };
    } catch {}
  }
  return null;
}

function readMetaRow(db, key) {
  try {
    return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
  } catch {
    return null;
  }
}

function readDbMeta(opts = {}) {
  let found = dbFromOptions(opts);
  if (!found) {
    const file = resolveSealedFile(opts);
    const dir = path.dirname(file);
    let fallback = null;
    for (const name of sqliteCandidatesInDir(dir)) {
      const candidate = path.join(dir, name);
      if (!fs.existsSync(candidate)) continue;
      let db = null;
      try {
        db = new DatabaseSync(candidate, { readOnly: true });
        db.exec('PRAGMA busy_timeout = 1000');
        // Only a memory DB has a meta table; skip unrelated SQLite files.
        const probe = db.prepare('SELECT value FROM meta WHERE key = ?').get(SEALED_META_PRESENT);
        if (probe && String(probe.value) === '1') {
          if (fallback) { try { fallback.db.close(); } catch {} fallback = null; }
          found = { db, owned: true };
          break;
        }
        if (!fallback) fallback = { db, owned: true };
        else db.close();
      } catch {
        try { db?.close(); } catch {}
      }
    }
    if (!found && fallback) found = fallback;
  }
  if (!found) return null;
  try {
    const present = readMetaRow(found.db, SEALED_META_PRESENT);
    if (present == null || String(present) !== '1') return { present: false, count: 0 };
    const countRaw = Number(readMetaRow(found.db, SEALED_META_COUNT));
    return { present: true, count: Number.isFinite(countRaw) && countRaw >= 0 ? countRaw : null };
  } catch {
    return null;
  } finally {
    if (found.owned) { try { found.db.close(); } catch {} }
  }
}

function writeMetaToDb(db, state, { forceCount = false, fileSig = '' } = {}) {
  if (!db || typeof db.prepare !== 'function') return false;
  try {
    const present = db.prepare('SELECT value FROM meta WHERE key = ?').get(SEALED_META_PRESENT)?.value;
    const count = countSealedState(state);
    const stmt = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
    if (String(present ?? '') !== '1') stmt.run(SEALED_META_PRESENT, '1');
    const oldCount = Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(SEALED_META_COUNT)?.value);
    if (forceCount || !Number.isFinite(oldCount) || count >= oldCount) stmt.run(SEALED_META_COUNT, String(count));
    if (!db.prepare('SELECT value FROM meta WHERE key = ?').get(SEALED_META_VERSION)?.value) {
      stmt.run(SEALED_META_VERSION, String(SEALED_VERSION));
    }
    // M4b: mirror sealed-zone byte totals so capacity usage is O(1).
    let sealedBytes = 0;
    let impressionBytes = 0;
    for (const entry of [...(state?.sealed || []), ...(state?.forgotten || [])]) {
      sealedBytes += Math.max(0, Number(entry?.bytes) || 0);
    }
    for (const imp of state?.impressions || []) {
      impressionBytes += impressionByteSize(imp);
    }
    stmt.run('capacity_sealed_bytes', String(sealedBytes));
    stmt.run('capacity_impression_bytes', String(impressionBytes));
    if (fileSig) stmt.run('capacity_sealed_sig', String(fileSig));
    return true;
  } catch {
    return false;
  }
}

function writeDbMeta(state, opts = {}, metaOpts = {}) {
  const found = dbFromOptions(opts);
  if (found) {
    try {
      if (found.owned) {
        try { found.db.close(); } catch {}
        const db = new DatabaseSync(path.resolve(opts.dbPath || opts.store?.dbPath), { readOnly: false });
        db.exec('PRAGMA busy_timeout = 1000');
        try { writeMetaToDb(db, state, metaOpts); } finally { try { db.close(); } catch {} }
        return true;
      }
      return writeMetaToDb(found.db, state, metaOpts);
    } finally {
      if (found.owned) { try { found.db.close(); } catch {} }
    }
  }
  // If sealed was constructed without a store/dbPath, still mirror the marker
  // into the adjacent default memory DB when one exists.
  const dir = path.dirname(resolveSealedFile(opts));
  for (const name of sqliteCandidatesInDir(dir)) {
    const candidate = path.join(dir, name);
    if (!fs.existsSync(candidate)) continue;
    let db = null;
    try {
      db = new DatabaseSync(candidate);
      db.exec('PRAGMA busy_timeout = 1000');
      if (writeMetaToDb(db, state, metaOpts)) return true;
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }
  return false;
}

function writeStateFile(file, state) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify({
    version: SEALED_VERSION,
    updatedAt: Date.now(),
    sealed: state.sealed,
    forgotten: state.forgotten,
    impressions: state.impressions,
    impressionServed: state.impressionServed || {},
  }, null, 2)}\n`;
  const backup = backupFileFor(file);
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`;
  const tmp = `${file}.${suffix}.tmp`;
  const tmpBackup = `${backup}.${suffix}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(tmpBackup, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.renameSync(tmpBackup, backup);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    try { fs.unlinkSync(tmpBackup); } catch {}
    throw error;
  }
}

function statCandidate(file) {
  try {
    const st = fs.statSync(file);
    return { exists: true, sig: `${st.isFile() ? 1 : 0}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}` };
  } catch (error) {
    return { exists: false, sig: error?.code === 'ENOENT' ? 'missing' : `err:${error?.code || 'stat'}` };
  }
}

function statePassesMeta(state, meta) {
  if (!meta?.present || meta.count == null) return true;
  return countSealedState(state) >= meta.count;
}

function readStateCandidate(candidateFile, meta) {
  const sig = statCandidate(candidateFile);
  if (!sig.exists) return { ok: false, exists: false, reason: sig.sig === 'missing' ? 'missing' : 'stat-error' };
  try {
    const rawText = fs.readFileSync(candidateFile, 'utf8');
    if (!rawText.trim()) throw new Error('empty');
    const normalized = normalizeState(JSON.parse(rawText));
    if (!normalized) throw new Error('invalid-state');
    if (!statePassesMeta(normalized, meta)) return { ok: false, exists: true, reason: 'count-decreased', state: emptyState() };
    return { ok: true, exists: true, reason: '', state: normalized };
  } catch {
    return { ok: false, exists: true, reason: 'corrupt', state: emptyState() };
  }
}

export function readSealedSnapshot(opts = {}) {
  const file = resolveSealedFile(opts);
  const backup = backupFileFor(file);
  const meta = readDbMeta(opts);
  const primaryStat = statCandidate(file);
  const backupStat = statCandidate(backup);
  let sig = primaryStat.sig;
  const cacheKey = `${file}\u0000${primaryStat.sig}\u0000${backupStat.sig}\u0000${meta?.present ? 1 : 0}:${meta?.count ?? ''}`;
  const cached = SNAPSHOT_CACHE.get(file);
  if (cached && cached.cacheKey === cacheKey) {
    if (cached.snapshot?.usedBackup) logBackupOnce(file, cached.snapshot?.backupReason || 'primary-unavailable', opts.log);
    return cached.snapshot;
  }
  const primary = readStateCandidate(file, meta);
  let state = emptyState();
  let exists = primary.exists || backupStat.exists;
  let unreadable = false;
  let reason = '';
  let usedBackup = false;
  let backupReason = '';
  if (primary.ok) {
    state = primary.state;
  } else {
    const backupRead = readStateCandidate(backup, meta);
    if (backupRead.ok) {
      state = backupRead.state;
      usedBackup = true;
      backupReason = primary.reason;
      exists = true;
    } else if (!primary.exists && !backupRead.exists && !meta?.present) {
      state = emptyState();
      unreadable = false;
      reason = '';
    } else {
      unreadable = true;
      reason = primary.exists ? primary.reason : (backupRead.exists ? backupRead.reason : primary.reason || backupRead.reason || 'missing');
      state = emptyState();
    }
  }
  const snapshot = {
    file,
    backupFile: backup,
    exists,
    readable: !unreadable,
    unreadable,
    reason,
    usedBackup,
    backupReason,
    meta,
    state,
    signature: cacheKey,
    count: unreadable ? 0 : countSealedState(state),
  };
  SNAPSHOT_CACHE.set(file, { cacheKey, snapshot });
  if (SNAPSHOT_CACHE.size > 16) {
    const first = SNAPSHOT_CACHE.keys().next().value;
    if (first !== undefined && first !== file) SNAPSHOT_CACHE.delete(first);
  }
  if (snapshot.usedBackup) logBackupOnce(file, snapshot.backupReason || 'primary-unavailable', opts.log);
  return snapshot;
}

/** Hook used by memory store construction/sync to record that the list existed and its count. */
const SYNC_META_CACHE = new WeakMap();
export function syncSealedMetaForDb(db, opts = {}) {
  if (!db || typeof db.prepare !== 'function') return null;
  const dbPath = opts.dbPath || opts.store?.dbPath || '';
  const file = resolveSealedFile({ ...opts, dbPath });
  const backup = backupFileFor(file);
  const primarySig = statCandidate(file).sig;
  const backupSig = statCandidate(backup).sig;
  const cacheKey = `${file}\u0000${primarySig}\u0000${backupSig}`;
  const cached = SYNC_META_CACHE.get(db);
  if (cached && cached.cacheKey === cacheKey) return cached.result;
  const source = primarySig !== 'missing' ? file : backup;
  if (statCandidate(source).sig === 'missing') {
    // Keep an earlier marker intact: missing-after-existing must stay unreadable.
    const result = { file, exists: false };
    SYNC_META_CACHE.set(db, { cacheKey, result });
    return result;
  }
  let state = null;
  try {
    const normalized = normalizeState(JSON.parse(fs.readFileSync(source, 'utf8')));
    if (!normalized) throw new Error('invalid-state');
    state = normalized;
  } catch {
    // The list existed even if its bytes cannot be parsed. Record existence so
    // that removing/corrupting it later can never fall back to an empty list.
    try {
      db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(SEALED_META_PRESENT, '1');
    } catch {}
    const result = { file, exists: true, readable: false };
    SYNC_META_CACHE.set(db, { cacheKey, result });
    return result;
  }
  writeMetaToDb(db, state, { fileSig: source === file ? primarySig : backupSig });
  // Warm the snapshot cache with the state just read so a newly created recall
  // instance reuses it instead of parsing the list file again.
  try {
    const presentNow = String(readMetaRow(db, SEALED_META_PRESENT) ?? '') === '1';
    const countNow = Number(readMetaRow(db, SEALED_META_COUNT));
    const stateCount = countSealedState(state);
    if (presentNow && Number.isFinite(countNow) && stateCount >= countNow) {
      const metaNow = { present: true, count: countNow };
      const cacheKey = `${file}\u0000${primarySig}\u0000${backupSig}\u0000${metaNow.present ? 1 : 0}:${metaNow.count ?? ''}`;
      const snapshot = {
        file,
        backupFile: backup,
        exists: true,
        readable: true,
        unreadable: false,
        reason: '',
        usedBackup: source !== file,
        backupReason: source !== file ? 'primary-unavailable' : '',
        meta: metaNow,
        state,
        signature: cacheKey,
        count: stateCount,
      };
      try { indexesForSnapshot(snapshot); } catch {}
      SNAPSHOT_CACHE.set(file, { cacheKey, snapshot });
      if (SNAPSHOT_CACHE.size > 16) {
        const first = SNAPSHOT_CACHE.keys().next().value;
        if (first !== undefined && first !== file) SNAPSHOT_CACHE.delete(first);
      }
    }
  } catch {}
  const result = { file, exists: true, readable: true, count: countSealedState(state) };
  SYNC_META_CACHE.set(db, { cacheKey, result });
  return result;
}

function resolveSwitches(opts = {}) {
  const sealedOpt = opts.sealed;
  const forgetOpt = opts.forget;
  const sealedEnabled = !(
    opts.sealedEnabled === false || opts.enableSealed === false ||
    sealedOpt === false || sealedOpt?.enabled === false ||
    opts.sealedDisabled === true
  );
  const forgetEnabled = !(
    opts.forgetEnabled === false || opts.enableForget === false ||
    forgetOpt === false || forgetOpt?.enabled === false ||
    opts.forgetDisabled === true
  );
  const memoryV2 = opts.memoryV2 === true || opts.memoryV2Enabled === true ||
    opts.memoryV2?.enabled === true || opts.cfg?.memoryV2?.enabled === true;
  return { sealedEnabled, forgetEnabled, memoryV2 };
}

function buildIndexes(state) {
  const byId = new Map();
  const byKeyAt = new Map();
  for (const entry of [...(state?.sealed || []), ...(state?.forgotten || [])]) {
    if (!entry) continue;
    byId.set(`${entry.key}\u0000${entry.messageId}`, entry);
    const atKey = `${entry.key}\u0000${Math.round(Number(entry.at) || 0)}`;
    if (!byKeyAt.has(atKey)) byKeyAt.set(atKey, []);
    byKeyAt.get(atKey).push(entry);
  }
  return { byId, byKeyAt };
}

function hashSetFor(text) {
  const raw = cleanText(text);
  if (!raw) return new Set();
  return new Set(textHashesFor(raw));
}

const ENTRY_HASH_CACHE = new WeakMap();
function entryHashSet(entries) {
  let set = ENTRY_HASH_CACHE.get(entries);
  if (set) return set;
  set = new Set();
  for (const entry of entries || []) {
    for (const h of entry?.hashes || []) set.add(h);
  }
  ENTRY_HASH_CACHE.set(entries, set);
  return set;
}

const LINE_HASH_LENS = [2, 3, 4, 5, 6, 7, 8, 12, 20, 36, 60, 100, 180, 300];
function lineMatchesEntryHashes(raw, entries) {
  if (!raw || !entries?.length) return false;
  const hashSet = entryHashSet(entries);
  if (!hashSet.size) return false;
  const variants = [
    { s: normLoose(raw), prefix: 'p', compact: false },
    { s: normCompact(raw), prefix: 'c', compact: true },
  ];
  for (const { s, prefix } of variants) {
    if (!s) continue;
    const full = sha1(s);
    if (hashSet.has(full) || hashSet.has(`${prefix}:${full}`)) return true;
    // Any entry text of length >= 8 stores its p8/c8 prefix hash, so an
    // 8-character window anywhere in the candidate is sufficient to find it.
    for (let offset = 0; offset + 8 <= s.length; offset += 1) {
      const h = sha1(s.slice(offset, offset + 8));
      if (hashSet.has(h) || hashSet.has(`p8:${h}`) || hashSet.has(`c8:${h}`)) return true;
    }
    // Shorter hidden entries only have full hashes; match their short windows.
    for (let offset = 0; offset < s.length; offset += 1) {
      const remain = s.length - offset;
      for (const len of LINE_HASH_LENS) {
        if (len >= 8 || len > remain) continue;
        if (hashSet.has(sha1(s.slice(offset, offset + len)))) return true;
      }
    }
  }
  return false;
}

function textMatchesEntry(entry, hashes, at) {
  if (!entry) return false;
  if (Number.isFinite(Number(at)) && Number(entry.at) > 0) {
    if (Math.abs(Number(at) - Number(entry.at)) > 2500) return false;
  }
  if (!entry.hashes?.length) return false; // M4-R2: empty hashes only match by message id, never by text
  for (const h of entry.hashes) if (hashes.has(h)) return true;
  return false;
}

function recordFields(record) {
  const key = normalizeKey(
    record?.key ?? record?.conversationKey ?? record?.conversation_key ?? record?.scope ?? ''
  );
  const messageId = String(
    record?.messageId ?? record?.message_id ?? record?.messageID ?? ''
  ).trim();
  const at = parseTime(
    record?.at ?? record?.time ?? record?.ts ?? record?.ts_utc ?? record?.createdAt ?? record?.created_at ?? record?.timestamp
  );
  const text = cleanText(
    record?.text ?? record?.gist ?? record?.content ?? record?.plain ?? record?.body ??
    record?.summary ?? record?.title ?? ''
  );
  return { key, messageId, at, text };
}

function isForgottenEntry(entry) {
  return Boolean(entry) && Object.prototype.hasOwnProperty.call(entry, 'forgottenAt');
}

function isAllowedEntry(entry, { sealedEnabled, forgetEnabled }) {
  return isForgottenEntry(entry) ? forgetEnabled : sealedEnabled;
}

function textEntriesForSnapshot(snapshot, key, sealedEnabled, forgetEnabled) {
  const idx = indexesForSnapshot(snapshot);
  const k = String(key ?? '');
  const cacheKey = `${sealedEnabled ? 1 : 0}${forgetEnabled ? 1 : 0}\u0000${k}`;
  let cache = idx.textKeyCache;
  if (!cache) {
    cache = new Map();
    idx.textKeyCache = cache;
  }
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const list = idx.all.filter((entry) => entry
    && isAllowedEntry(entry, { sealedEnabled, forgetEnabled })
    && (!k || keysCompatible(entry.key, k)));
  cache.set(cacheKey, list);
  return list;
}

function impressionIndexForState(state) {
  let idx = IMPRESSION_INDEX.get(state);
  if (idx) return idx;
  idx = new Map();
  for (const imp of state?.impressions || []) {
    for (const h of imp?.tokenHashes || []) {
      let list = idx.get(h);
      if (!list) {
        list = [];
        idx.set(h, list);
      }
      list.push(imp);
    }
  }
  IMPRESSION_INDEX.set(state, idx);
  return idx;
}

function isHiddenBySnapshot(snapshot, record, options = {}) {
  const { sealedEnabled, forgetEnabled, memoryV2 } = { ...resolveSwitches(options), ...(options.switches || {}) };
  if (!sealedEnabled && !forgetEnabled) return false;
  if (!snapshot) return true;
  if (snapshot.unreadable) return true;
  const state = snapshot.state;
  const idx = indexesForSnapshot(snapshot);
  const anyEntries = (sealedEnabled ? state.sealed : []).length + (forgetEnabled ? state.forgotten : []).length;
  if (!anyEntries) return false;
  const { key, messageId, at, text } = recordFields(record);
  if (messageId) {
    if (key) {
      const direct = idx.byId.get(`${key}\u0000${messageId}`);
      if (direct && isAllowedEntry(direct, { sealedEnabled, forgetEnabled })) return true;
    }
    const byMsg = idx.byMessageId.get(messageId);
    if (byMsg) {
      for (const entry of byMsg) {
        if (!isAllowedEntry(entry, { sealedEnabled, forgetEnabled })) continue;
        if (!key || keysCompatible(entry.key, key)) return true;
      }
    }
  }
  if (text) {
    let candidates;
    if (key) {
      if (key === 'owner_private') {
        candidates = idx.all.filter((e) => isAllowedEntry(e, { sealedEnabled, forgetEnabled }) && keysCompatible(e.key, key));
      } else {
        const indexed = idx.byKey.get(key) || [];
        if (key.startsWith('private:')) {
          const alias = idx.byKey.get('owner_private');
          candidates = alias?.length ? indexed.concat(alias) : indexed;
        } else {
          candidates = indexed;
        }
      }
    } else {
      candidates = idx.all;
    }
    if (Number.isFinite(at) && key && candidates.length > 4) {
      const buckets = new Set();
      for (let delta = -3; delta <= 3; delta += 1) {
        const b = Math.floor((at + delta * 1000) / 1000);
        buckets.add(`${key}\u0000${b}`);
      }
      const near = [];
      for (const bk of buckets) {
        const list = idx.byBucket.get(bk);
        if (list) near.push(...list);
      }
      if (near.length) candidates = near;
      else if (key === 'owner_private') candidates = idx.allNoAt;
      else if (key.startsWith('private:')) {
        const noAt = idx.byKeyNoAt.get(key) || [];
        const alias = idx.byKeyNoAt.get('owner_private');
        candidates = alias?.length ? noAt.concat(alias) : noAt;
      } else candidates = idx.byKeyNoAt.get(key) || [];
    }
    if (candidates.length) {
      const hashes = hashSetFor(text);
      for (const entry of candidates) {
        if (!isAllowedEntry(entry, { sealedEnabled, forgetEnabled })) continue;
        if (key && !keysCompatible(entry.key, key)) continue;
        if (textMatchesEntry(entry, hashes, at)) return true;
      }
    }
  }
  if (memoryV2) {
    const hasIdentity = Boolean(key) && Boolean(text) && Number.isFinite(at);
    if (!messageId && !hasIdentity) return true;
    if (!key) return true;
  }
  return false;
}

export function createHiddenChecker(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const switches = resolveSwitches(options);
  let snapshot = readSealedSnapshot(options);
  if (snapshot.unreadable && snapshot.reason && options.log) {
    logUnreadableOnce(snapshot.file, snapshot.reason, options.log);
  }
  const fn = (record) => isHiddenBySnapshot(snapshot, record, { ...switches, memoryV2: switches.memoryV2 || resolveSwitches(options).memoryV2 });
  const activeEntries = () => textEntriesForSnapshot(snapshot, '', switches.sealedEnabled, switches.forgetEnabled);
  const keyedEntries = (key) => textEntriesForSnapshot(snapshot, key, switches.sealedEnabled, switches.forgetEnabled);
  fn.refresh = () => {
    snapshot = readSealedSnapshot(options);
    if (snapshot.unreadable && snapshot.reason) logUnreadableOnce(snapshot.file, snapshot.reason, options.log);
    return fn;
  };
  fn.snapshot = () => snapshot;
  fn.signature = () => String(snapshot?.signature || '');
  fn.unreadable = () => snapshot.unreadable;
  fn.hasEntries = () => snapshot.readable && countSealedState(snapshot.state) > 0;
  fn.isEmpty = () => snapshot.readable && countSealedState(snapshot.state) === 0;
  fn.isTextHidden = (text, key = '', at = NaN) => {
    if (!snapshot.readable) return true;
    if (!switches.sealedEnabled && !switches.forgetEnabled) return false;
    const entries = keyedEntries(key);
    if (!entries.length) return false;
    const s = String(text ?? '');
    if (!s) return false;
    if (lineMatchesEntryHashes(s, entries)) return true;
    const hashes = hashSetFor(s);
    if (!hashes.size) return false;
    for (const entry of entries) if (textMatchesEntry(entry, hashes, at)) return true;
    return false;
  };
  fn.safeLine = (line, key = '') => {
    if (!snapshot.readable) return '';
    if (!switches.sealedEnabled && !switches.forgetEnabled) return String(line ?? '');
    const entries = keyedEntries(key);
    if (!entries.length) return String(line ?? '');
    const raw = String(line ?? '');
    if (lineMatchesEntryHashes(raw, entries)) return '';
    return raw;
  };
  fn.hiddenTextSnippets = () => [];
  fn.entries = () => {
    if (!snapshot.readable) return [];
    return activeEntries();
  };
  return fn;
}

function monthSeason(ms) {
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return { season: '冬天', at: 0 };
  const month = d.getUTCMonth() + 1;
  const year = d.getUTCFullYear();
  if (month >= 3 && month <= 5) return { season: '春天', at: Date.UTC(year, 2, 1) };
  if (month >= 6 && month <= 8) return { season: '夏天', at: Date.UTC(year, 5, 1) };
  if (month >= 9 && month <= 11) return { season: '秋天', at: Date.UTC(year, 8, 1) };
  if (month === 12) return { season: '冬天', at: Date.UTC(year, 11, 1) };
  return { season: '冬天', at: Date.UTC(year - 1, 11, 1) };
}

function speakerRoleOf(speaker) {
  const s = String(speaker || '').trim().toLowerCase();
  if (s === 'owner') return 'owner';
  if (s === 'self') return 'self';
  if (s === 'other') return 'other';
  return 'unknown';
}

const TOPIC_WORDS = (() => {
  const groups = DAILY_TOPIC_DATA && typeof DAILY_TOPIC_DATA === 'object' ? (DAILY_TOPIC_DATA['分类'] || {}) : {};
  const set = new Set();
  for (const list of Object.values(groups)) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const word = cleanText(raw);
      if (word.length >= 1 && word.length <= 12) set.add(word);
    }
  }
  // Pin the locale: the server runs in English, and an unpinned order picks different topics.
  return [...set].sort((a, b) => (b.length - a.length) || a.localeCompare(b, 'zh-CN'));
})();
const UNSAFE_TOPIC_RE = /[\d０-９]|(?:今天|昨天|明天|前天|后天|星期[一二三四五六日天]|周[一二三四五六日天])|(?:成功|失败|通过|录取|获奖|赢了|输了|合格|优秀|结果|中奖|被拒|取消|完成|开心|难过|高兴|伤心|生气|害怕|喜欢|讨厌|很好|不错|糟糕)/;

function topicFor(gist) {
  const text = cleanText(gist);
  if (!text) return '';
  for (const word of TOPIC_WORDS) {
    if (!word || UNSAFE_TOPIC_RE.test(word)) continue;
    if (text.includes(word)) return word;
  }
  return '';
}

function buildImpression({ key, eventId, gist, at, sealedAt, speaker, messageIds = [], existingId = '' }) {
  const topic = topicFor(gist);
  if (!topic) return null;
  const ts = Number.isFinite(Number(at)) && Number(at) > 0 ? Number(at) : Number(sealedAt) || Date.now();
  const { season, at: seasonAt } = monthSeason(ts);
  const role = speakerRoleOf(speaker);
  const withWhom = role === 'owner' ? '主人' : role === 'self' ? '自己' : '某个人';
  const text = role === 'self'
    ? `大概是${season}的时候，自己做过${topic}的事，具体的想不起来了。`
    : `大概是${season}的时候，和${withWhom}聊过${topic}的事，具体的想不起来了。`;
  const id = existingId || `imp_${sha1(`${key}\u0000${eventId || messageIds[0] || ts}`).slice(0, 20)}`;
  const impression = {
    id,
    key,
    eventId: String(eventId || ''),
    at: seasonAt,
    sealedAt: Number(sealedAt) || Date.now(),
    season,
    withWhom,
    topic,
    short: topic,
    feeling: '',
    speaker: role,
    text,
    tokenHashes: hashesFromTokens(topic),
    messageIds: [...new Set(messageIds.map(String).filter(Boolean))].slice(0, 64),
  };
  impression.bytes = impressionByteSize(impression);
  return impression;
}

function publicImpression(imp) {
  const topic = imp.topic || (imp.short && imp.short !== '某件事' ? imp.short : '');
  const item = {
    kind: 'impression',
    gist: imp.text,
    details: [],
    at: Number(imp.at) || 0,
    speaker: imp.speaker || 'unknown',
    sourceIds: [],
    origin: 'sealed',
    season: imp.season || '',
    with: imp.withWhom || '',
    short: topic || imp.short || '',
    feeling: imp.feeling || '',
  };
  try {
    Object.defineProperty(item, 'text', { value: imp.text, enumerable: false });
  } catch {}
  return item;
}

function mentionRowsForDb(db, key, messageId) {
  try {
    const row = db.prepare(
      'SELECT event_id, at, speaker FROM mentions WHERE conversation_key = ? AND message_id = ? LIMIT 1'
    ).get(String(key), String(messageId));
    return row || null;
  } catch {
    return null;
  }
}

function eventRowsFor(db, eventId) {
  try {
    return db.prepare('SELECT * FROM events WHERE id = ?').all(String(eventId));
  } catch {
    return [];
  }
}

function mentionsForEvent(db, eventId) {
  try {
    return db.prepare(
      'SELECT message_id, conversation_key, at, speaker, local_date FROM mentions WHERE event_id = ? ORDER BY at ASC, message_id ASC'
    ).all(String(eventId));
  } catch {
    return [];
  }
}

function firstClauseNorm(text) {
  const s = normCompact(stripQuoteSegments(text));
  if (!s) return '';
  return s.slice(0, Math.min(36, s.length));
}

function textRepeatsClause(text, clauseNorm) {
  if (!clauseNorm || clauseNorm.length < 4) return false;
  const c = normCompact(stripQuoteSegments(text));
  if (!c) return false;
  return c.includes(clauseNorm) || clauseNorm.includes(c) && c.length >= 6;
}

function historyReaderFor(historyFile) {
  let reader = HISTORY_READERS.get(historyFile);
  if (reader) return reader;
  reader = createMessageHistory({ file: historyFile, log: () => {} });
  HISTORY_READERS.set(historyFile, reader);
  if (HISTORY_READERS.size > 16) {
    const first = HISTORY_READERS.keys().next().value;
    if (first !== undefined && first !== historyFile) HISTORY_READERS.delete(first);
  }
  return reader;
}

// M4-R2: use the existing message-history SQLite index by message id instead of
// reading the whole JSONL into memory / caching up to four full copies.
function lookupHistoryTexts(historyFile, key, ids) {
  const wanted = (Array.isArray(ids) ? ids : [ids])
    .map((id) => String(id ?? '').trim())
    .filter(Boolean);
  const out = new Map();
  if (!historyFile || !wanted.length) return out;
  try {
    if (!fs.existsSync(historyFile)) return out;
  } catch {
    return out;
  }
  const consume = (records) => {
    const wantedSet = new Set(wanted);
    for (const rec of records || []) {
      const mid = String(rec?.messageId ?? '').trim();
      if (!mid || !wantedSet.has(mid)) continue;
      const text = cleanText(rec?.text ?? '');
      const at = Number(rec?.ts) || parseTime(rec?.at ?? rec?.time);
      if (!text || !Number.isFinite(at) || at <= 0) continue;
      const speaker = rec?.isSelf ? 'self' : (rec?.isOwner ? 'owner' : (rec?.senderId ? 'other' : 'unknown'));
      const prev = out.get(mid);
      if (!prev || (text && !prev.text)) out.set(mid, { text, at, speaker });
    }
  };
  try {
    const reader = historyReaderFor(historyFile);
    const unique = [...new Set(wanted)];
    const exact = typeof reader?.lookupByMessageIds === 'function'
      ? reader.lookupByMessageIds(unique, { conversationKey: key })
      : [];
    consume(exact);
    const missing = unique.filter((id) => !out.has(id));
    if (missing.length && typeof reader?.lookupByMessageIds === 'function') {
      consume(reader.lookupByMessageIds(missing, {}));
    }
  } catch {
    return out;
  }
  return out;
}

function historyEntryFor(historyFile, key, messageId) {
  const mid = String(messageId ?? '').trim();
  if (!mid) return null;
  const hit = lookupHistoryTexts(historyFile, key, [mid]).get(mid);
  if (!hit) return null;
  const text = cleanText(hit.text);
  const at = Number(hit.at) || 0;
  if (!text || !(at > 0)) return null;
  return { text, at, speaker: hit.speaker || '' };
}

function collectExclusion({ db, historyFile, key, messageId, ownerQQ = '', useHistory = true, includeRepeats = true, includeReplies = false }) {
  const k = normalizeKey(key);
  const mid = String(messageId ?? '').trim();
  const map = new Map();
  const add = (entry) => {
    if (!entry.key || !entry.messageId) return;
    const id = `${entry.key}\u0000${entry.messageId}`;
    const old = map.get(id);
    if (!old || (entry.reason && !old.reason) || (entry.text && !old.text)) map.set(id, { ...old, ...entry });
  };
  if (!k || !mid) return { entries: [], eventId: '', gist: '' };
  let eventId = '';
  let gist = '';
  let targetAt = 0;
  let targetSpeaker = '';
  let historyEntryLoaded = false;
  let historyEntry = null;
  const getHistoryEntry = () => {
    if (!historyEntryLoaded) {
      historyEntryLoaded = true;
      historyEntry = useHistory ? historyEntryFor(historyFile, k, mid) : null;
    }
    return historyEntry;
  };
  if (db) {
    const mention = mentionRowsForDb(db, k, mid);
    if (mention?.event_id) {
      eventId = String(mention.event_id);
      const evRows = eventRowsFor(db, eventId);
      const ev = evRows[0] || null;
      gist = cleanText(ev?.gist ?? ev?.summary ?? '');
      const speaker = mention.speaker || ev?.speaker || '';
      const mentions = mentionsForEvent(db, eventId);
      targetSpeaker = String(speaker || '');
      targetAt = Math.max(Number(mention.at) || 0, ...mentions.map((m) => Number(m.at) || 0));
      const hist = useHistory ? lookupHistoryTexts(historyFile, k, mentions.map((m) => m.message_id).concat(mid)) : new Map();
      for (const m of mentions) {
        const h = hist.get(String(m.message_id));
        add({
          key: m.conversation_key || k,
          messageId: String(m.message_id),
          at: Number(m.at) || Number(h?.at) || 0,
          text: h?.text || gist,
          speaker: m.speaker || speaker,
          eventId,
          reason: 'event',
        });
      }
      if (!mentions.some((m) => String(m.message_id) === mid)) {
        add({ key: k, messageId: mid, at: Number(mention.at) || 0, text: gist, speaker, eventId, reason: 'event' });
      }
      const clause = firstClauseNorm(gist);
      if (includeRepeats && clause.length >= 4) {
        try {
          const rows = db.prepare(
            `SELECT e.id AS event_id, e.gist AS gist, e.speaker AS speaker, m.conversation_key AS ckey,
                    m.message_id AS message_id, m.at AS at, m.speaker AS mspeaker
               FROM events e JOIN mentions m ON m.event_id = e.id
              WHERE e.conversation_key = ? AND e.id <> ?
              ORDER BY ABS(m.at - ?) ASC LIMIT 400`
          ).all(k, eventId, Number(gist ? mention.at : 0) || 0);
          const repeatRows = rows.filter((r) => textRepeatsClause(r.gist, clause));
          if (repeatRows.length) {
            const histIds = repeatRows.map((r) => r.message_id).concat(mid);
            const hist = useHistory ? lookupHistoryTexts(historyFile, k, histIds) : new Map();
            for (const r of repeatRows) {
              const h = hist.get(String(r.message_id));
              add({
                key: r.ckey || k,
                messageId: String(r.message_id),
                at: Number(r.at) || Number(h?.at) || 0,
                text: h?.text || r.gist || '',
                speaker: r.mspeaker || r.speaker || '',
                eventId: String(r.event_id || ''),
                reason: 'repeat',
              });
            }
          }
        } catch {}
      }
    } else {
      const h = getHistoryEntry();
      if (h) {
        targetAt = Number(h.at) || 0;
        targetSpeaker = String(h.speaker || '');
        add({
          key: k,
          messageId: mid,
          at: h.at,
          text: h.text,
          speaker: h.speaker || '',
          eventId: '',
          reason: 'message',
        });
      } else {
        add({ key: k, messageId: mid, at: 0, text: '', speaker: '', eventId: '', reason: 'message' });
      }
    }
  } else {
    const h = getHistoryEntry();
    if (h) {
      targetAt = Number(h.at) || 0;
      targetSpeaker = String(h.speaker || '');
      add({
        key: k,
        messageId: mid,
        at: h.at,
        text: h.text,
        speaker: h.speaker || '',
        eventId: '',
        reason: 'message',
      });
    } else {
      add({ key: k, messageId: mid, at: 0, text: '', speaker: '', eventId: '', reason: 'message' });
    }
  }
  // Her immediate replies can paraphrase the same private fact; keep them out
  // of every read path when the line they answer is sealed or forgotten.
  // Only for an explicit seal/forget; the nightly sweep ages her replies on their own.
  if (includeReplies && targetAt > 0 && targetSpeaker !== 'self') {
    const endAt = targetAt + 15 * 60 * 1000;
    const replyIds = new Set();
    const addReply = (key, messageId, at, text, replyEventId = '') => {
      const rid = String(messageId ?? '').trim();
      const clean = cleanText(text);
      const when = Number(at) || 0;
      if (!rid || !clean || !(when > 0)) return;
      replyIds.add(rid);
      add({
        key: normalizeKey(key) || k,
        messageId: rid,
        at: when,
        // “好呀”这类短回应只按消息本身封存；按文字匹配会把所有带这两个字的句子都藏掉。
        text: clean,
        idOnly: normCompact(clean).length < 8,
        speaker: 'self',
        eventId: String(replyEventId || ''),
        reason: 'reply',
      });
    };
    if (db && eventId) {
      try {
        const rows = db.prepare(
          `SELECT m.message_id AS message_id, m.conversation_key AS ckey, m.at AS at,
                  m.speaker AS mspeaker, e.id AS event_id, e.speaker AS espeaker, e.gist AS gist
             FROM mentions m JOIN events e ON e.id = m.event_id AND e.conversation_key = m.conversation_key
            WHERE m.conversation_key = ? AND m.at > ? AND m.at <= ?
            ORDER BY m.at ASC, m.rowid ASC LIMIT 16`
        ).all(k, targetAt, endAt);
        const replyHist = useHistory
          ? lookupHistoryTexts(historyFile, k, rows.map((r) => r.message_id))
          : new Map();
        for (const row of rows) {
          const speaker = String(row.mspeaker || row.espeaker || '');
          if (speaker !== 'self') break;
          const h = replyHist.get(String(row.message_id));
          addReply(row.ckey || k, row.message_id, row.at, h?.text || row.gist || '', row.event_id);
        }
      } catch {}
    }
    if (!replyIds.size) {
      try {
        const reader = historyReaderFor(historyFile);
        const page = reader.query({
          conversationKeys: [k],
          since: targetAt,
          until: endAt,
          order: 'asc',
          limit: 32,
        });
        const items = Array.isArray(page?.items) ? page.items : (Array.isArray(page) ? page : []);
        for (const rec of items) {
          const at = Number(rec?.time ?? rec?.ts ?? 0) || parseTime(rec?.at ?? rec?.iso);
          if (!Number.isFinite(at) || at <= targetAt) continue;
          if (at > endAt) break;
          const rid = String(rec?.messageId ?? rec?.message_id ?? rec?.id ?? '').trim();
          if (rid === mid) continue;
          const own = rec?.isSelf === true || rec?.direction === 'out';
          if (!own) break;
          addReply(rec?.conversationKey ?? rec?.key ?? k, rid, at, rec?.text ?? rec?.plain ?? '', '');
        }
      } catch {}
    }
  }
  return {
    entries: [...map.values()],
    eventId,
    gist,
  };
}

function subjectTextForRetell(gist) {
  let s = cleanText(stripQuoteSegments(gist));
  if (!s) return '';
  s = s.split(/[。！？!?；;\n\r]/)[0] || s;
  const timeLead = /^(?:(?:那|这)?(?:天|次|回)|今天|昨天|明天|前天|后天|昨晚|今晚|明晚|今早|明早|昨早|早上|上午|中午|下午|晚上|夜里|凌晨|刚才|刚刚|最近|上周|下周|这周|本周|周末|当时|后来|然后|本来|原本|之前|以前|去年|今年|那天|这天|有一天|有次|上个月|下个月)[，,\s]*/;
  for (let i = 0; i < 3 && timeLead.test(s); i += 1) s = s.replace(timeLead, '');
  // Drop a leading location adjunct such as 阁楼那台 / 阳台上 / 厨房窗台的.
  s = s.replace(/^(?:在|从|到|去|回)?[^，,。！？!?；;\s]{1,10}?(?:里|上|中|下|边|旁|面|前|后|内|外|口|顶|底)?(?:那|这)(?:一)?(?:个|台|只|条|件|本|张|盆|瓶|盒|把|辆|架|块|片|根|盏|部|份|堆|套|双|座|间|栋|层|扇|面|棵|株|串|袋|箱|包|罐|桶|壶|杯|碗|盘|碟)?的?/, '');
  s = s.replace(/^(?:在|从|到|去|回)?[\p{Script=Han}]{1,6}?(?:角落|门口|出口|入口|附近|旁边|对面|中间|里面|外面|上面|下面|前面|后面|顶上|底下|窗台|桌面|台面|地面|墙面|墙上|地上|桌上|床上|台上|楼下|楼上|房里|屋里|家里|店里|馆里|园里|院里|车里|手里|最上层|最下层|顶层|上层|下层|[台床墙地楼层边角口间房厅室院园场店馆站路街巷村镇山河湖海桥屋棚库柜箱架屉窗桌](?:里|中|上|下|旁|边|前|后|内|外|顶|底|层|角|落|台|侧|处)?)(?:的)?[，,\s]*/u, '');
  s = s.replace(/^(?:那|这)(?:一)?(?:个|台|只|条|件|本|张|盆|瓶|盒|把|辆|架|块|片|根|盏|部|份|堆|套|双|座|间|栋|层|扇|面|棵|株|串|袋|箱|包|罐|桶|壶|杯|碗|盘|碟)/, '');
  s = s.replace(/^(?:我们|咱们|他们|她们|我|咱|俺|自己|本人|你|他|她)(?:的)?/, '');
  s = s.replace(/^(?:把|将|给|对|跟|和|与|同|被|让|叫)/, '');
  return s.trim();
}

function retellSubjectTokens(gist) {
  const subject = subjectTextForRetell(gist);
  if (!subject) return new Set();
  const out = new Set();
  for (const token of tokensFor(subject)) {
    if (!token || isCommonSharedToken(token)) continue;
    out.add(token);
  }
  return out;
}

export function eventHasOtherDayMention(db, event, key, mentions) {
  if (!db) return false;
  const ownDays = new Set();
  for (const m of mentions || []) {
    if (m?.local_date) ownDays.add(String(m.local_date));
  }
  if (ownDays.size !== 1) return false;
  const ownDay = [...ownDays][0];
  let tokens = [];
  try {
    tokens = db.prepare(
      'SELECT token FROM event_tokens WHERE conversation_key = ? AND event_id = ?'
    ).all(key, String(event.id))
      .map((row) => String(row.token || ''))
      .filter((token) => token && !isCommonSharedToken(token));
  } catch {
    return false;
  }
  if (!tokens.length) return false;
  const unique = [...new Set(tokens)].slice(0, 96);
  const rare = [];
  try {
    const ph = unique.map(() => '?').join(', ');
    const dfRows = db.prepare(
      `SELECT token, COUNT(*) AS c
         FROM event_tokens
        WHERE conversation_key = ? AND token IN (${ph})
        GROUP BY token`
    ).all(key, ...unique);
    for (const row of dfRows) {
      const df = Number(row.c) || 0;
      if (df > 0 && df <= 3) rare.push(String(row.token));
      if (rare.length >= 32) break;
    }
  } catch {
    return false;
  }
  if (!rare.length) return false;
  const placeholders = rare.map(() => '?').join(', ');
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT DISTINCT et.event_id AS event_id, et.token AS token, e.gist AS gist,
              m.local_date AS local_date, m.speaker AS speaker
         FROM event_tokens et INDEXED BY idx_event_tokens_token
         JOIN events e ON e.id = et.event_id
         CROSS JOIN mentions m
        WHERE et.conversation_key = ? AND et.event_id <> ? AND et.token IN (${placeholders})
          AND m.event_id = et.event_id AND m.conversation_key = et.conversation_key`
    ).all(key, String(event.id), ...rare);
  } catch {
    return false;
  }
  const isGroup = String(key).startsWith('group:');
  const byEvent = new Map();
  for (const row of rows) {
    const speaker = String(row.speaker || '');
    if (isGroup) {
      if (!speaker || speaker === 'self' || speaker === 'unknown') continue;
    } else if (speaker !== 'owner') {
      continue;
    }
    if (String(row.local_date || '') === ownDay) continue;
    const id = String(row.event_id);
    if (!byEvent.has(id)) byEvent.set(id, { tokens: new Set(), gist: String(row.gist || '') });
    byEvent.get(id).tokens.add(String(row.token));
  }
  if (!byEvent.size) return false;
  const subjectTokens = retellSubjectTokens(event.gist ?? event.summary ?? event.text ?? '');
  for (const candidate of byEvent.values()) {
    if (candidate.tokens.size >= 2) return true;
    if (!subjectTokens.size) continue;
    for (const token of candidate.tokens) {
      if (subjectTokens.has(token)) return true;
    }
  }
  return false;
}

function implKeyForEvent(event) {
  return normalizeKey(event?.conversation_key ?? event?.conversationKey ?? event?.key);
}

// Store event status updates directly update the recallable capacity counter
// (events are accounted in batches by the store; there is no per-row trigger).
function markEventSealedInStore(db, eventId) {
  try {
    const row = db.prepare('SELECT status, gist, reminder_only FROM events WHERE id = ?').get(String(eventId));
    if (!row) return;
    const counted = ['active', 'current', 'corrected'].includes(String(row.status || 'active')) && !Number(row.reminder_only);
    const bytes = counted ? Buffer.byteLength(String(row.gist ?? ''), 'utf8') : 0;
    db.prepare("UPDATE events SET status = 'sealed' WHERE id = ?").run(String(eventId));
    if (bytes) {
      try { db.prepare("UPDATE capacity_totals SET bytes = MAX(0, bytes - ?) WHERE name = 'recallable'").run(bytes); } catch {}
    }
  } catch {}
}

function dbOf(storeLike) {
  if (!storeLike) return null;
  if (storeLike.db && typeof storeLike.db.prepare === 'function') return storeLike.db;
  if (typeof storeLike.prepare === 'function') return storeLike;
  return null;
}

export function createSealed(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const file = resolveSealedFile(opts);
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const store = opts.store || null;
  const switches = resolveSwitches(opts);
  const baseDir = typeof opts.stateDir === 'string' && opts.stateDir.trim()
    ? path.resolve(opts.stateDir.trim())
    : path.dirname(file);
  let autoHistoryFile = opts.historyFile || opts.store?.options?.historyFile || '';
  if (!autoHistoryFile) {
    const candidate = path.join(baseDir, 'message-history.jsonl');
    if (fs.existsSync(candidate)) autoHistoryFile = candidate;
  }
  let autoDbPath = opts.dbPath || opts.store?.dbPath || '';
  if (!autoDbPath && !opts.db && !opts.store) {
    for (const name of sqliteCandidatesInDir(baseDir)) {
      const candidate = path.join(baseDir, name);
      if (!fs.existsSync(candidate)) continue;
      let probeDb = null;
      try {
        probeDb = new DatabaseSync(candidate, { readOnly: true });
        probeDb.prepare('SELECT 1 FROM meta LIMIT 1').get();
        autoDbPath = candidate;
        break;
      } catch {} finally {
        try { probeDb?.close(); } catch {}
      }
    }
  }
  function historyFileFor(args = {}) {
    return args.historyFile || opts.historyFile || args.store?.options?.historyFile || opts.store?.options?.historyFile || autoHistoryFile || '';
  }
  function ownerQQFor(args = {}) {
    return args.ownerQQ || opts.ownerQQ || args.store?.options?.ownerQQ || opts.store?.options?.ownerQQ || '';
  }
  function dbHandle(args = {}) {
    const direct = dbOf(args.store || store) ||
      (args.db && typeof args.db.prepare === 'function' ? args.db : null) ||
      (opts.db && typeof opts.db.prepare === 'function' ? opts.db : null);
    if (direct) return { db: direct, owned: false };
    const target = args.dbPath || opts.dbPath || store?.dbPath || autoDbPath;
    if (typeof target === 'string' && target.trim() && target !== ':memory:' && fs.existsSync(target)) {
      try {
        const db = new DatabaseSync(path.resolve(target));
        db.exec('PRAGMA busy_timeout = 1000');
        return { db, owned: true };
      } catch {}
    }
    return { db: null, owned: false };
  }
  function withDb(args, fn) {
    const handle = dbHandle(args);
    try {
      return fn(handle.db);
    } finally {
      if (handle.owned) { try { handle.db.close(); } catch {} }
    }
  }
  let snapshot = null;
  let signature = '';
  let unreadable = false;
  let unreadableReason = '';
  let state = emptyState();
  let stateOwned = false;
  let hadExistingEntries = false;

  function ensureOwnedState() {
    if (!stateOwned) {
      state = cloneState(state);
      stateOwned = true;
    }
  }

  function currentSignature() {
    try {
      const st = fs.statSync(file);
      return `${st.exists}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
    } catch (error) {
      if (error?.code === 'ENOENT') return 'missing';
      return `error:${error?.code || 'stat'}`;
    }
  }

  function refresh(force = false) {
    const sig = currentSignature();
    if (!force && snapshot && sig === signature) return snapshot;
    const next = readSealedSnapshot({ ...opts, store: opts.store || store, sealedFile: file });
    // If we had entries/sealed in this instance and the file vanished, fail closed
    // even when no DB marker was recorded.
    if (!next.exists && (hadExistingEntries || (next.meta?.present === true))) {
      next.unreadable = true;
      next.readable = false;
      next.reason = next.reason || 'missing';
      next.state = emptyState();
      next.count = 0;
    }
    if (!next.unreadable && next.exists) hadExistingEntries = countSealedState(next.state) > 0;
    snapshot = next;
    signature = sig;
    unreadable = next.unreadable;
    unreadableReason = next.unreadable ? next.reason : '';
    state = next.state || emptyState();
    stateOwned = false;
    if (unreadable) logUnreadableOnce(file, unreadableReason, log);
    return snapshot;
  }

  function ensureReadable() {
    refresh();
    if (unreadable) return false;
    return true;
  }

  function commit() {
    try {
      writeStateFile(file, state);
    } catch (error) {
      safeLog(log, `[memory-sealed] write-failed: ${error?.name || 'Error'}`);
      return false;
    }
    writeDbMeta(state, {
      ...opts,
      store: opts.store || store,
      dbPath: opts.dbPath || opts.store?.dbPath || autoDbPath,
      sealedFile: file,
    }, { forceCount: true, fileSig: statCandidate(file).sig });
    hadExistingEntries = countSealedState(state) > 0;
    snapshot = null;
    signature = '';
    SNAPSHOT_CACHE.delete(file);
    refresh(true);
    return true;
  }

  function entryHashesFor(entryText, eventGist) {
    const out = new Set();
    for (const t of [entryText, eventGist]) {
      for (const h of textHashesFor(t)) out.add(h);
    }
    return [...out].slice(0, 40);
  }

  function eventTextFor(db, eventId, eventGist) {
    return cleanText(eventGist || '');
  }

  function collectBodyForEvent(db, eventId, key, messageId, historyFile, ownerQQ) {
    return collectExclusion({ db, historyFile, key, messageId, ownerQQ });
  }

  function upsertSealed(entry) {
    const existing = state.sealed.find((e) => e.key === entry.key && e.messageId === entry.messageId);
    if (existing) {
      Object.assign(existing, entry, { hashes: [...new Set([...(existing.hashes || []), ...(entry.hashes || [])])].slice(0, 40) });
      return existing;
    }
    state.sealed.push(entry);
    return entry;
  }

  function upsertForgotten(entry) {
    const existing = state.forgotten.find((e) => e.key === entry.key && e.messageId === entry.messageId);
    if (existing) {
      Object.assign(existing, entry, { hashes: [...new Set([...(existing.hashes || []), ...(entry.hashes || [])])].slice(0, 40) });
      return existing;
    }
    state.forgotten.push(entry);
    return entry;
  }

  function removeSealedFor(entries, eventId) {
    const ids = new Set(entries.map((e) => `${e.key}\u0000${e.messageId}`));
    const msgIds = new Set(entries.map((e) => e.messageId));
    state.sealed = state.sealed.filter((e) => {
      if (ids.has(`${e.key}\u0000${e.messageId}`)) return false;
      if (eventId && e.eventId === eventId) return false;
      return true;
    });
    state.impressions = state.impressions.filter((imp) => {
      if (eventId && imp.eventId === eventId) return false;
      if (imp.messageIds?.some((id) => msgIds.has(String(id)))) return false;
      return true;
    });
  }

  function seal(args = {}) {
    const key = normalizeKey(args.key ?? args.conversationKey);
    const messageId = String(args.messageId ?? args.message_id ?? '').trim();
    if (!key || !messageId) return { ok: false, error: 'invalid-args' };
    if (!ensureReadable()) return { ok: false, error: 'unreadable', reason: unreadableReason };
    ensureOwnedState();
    return withDb(args, (db) => {
    const historyFile = historyFileFor(args);
    const ownerQQ = ownerQQFor(args);
    const collected = collectExclusion({ db, historyFile, key, messageId, ownerQQ, includeReplies: true });
    let entries = collected.entries;
    if (!entries.length) entries = [{ key, messageId, at: Number(args.at) || 0, text: String(args.text ?? ''), speaker: args.speaker || '', eventId: '', reason: 'message' }];
    let targetResolved = false;
    for (const e of entries) {
      if (!e || !e.messageId) continue;
      let text = cleanText(e.text);
      let eAt = Number(e.at) || 0;
      if (!text || !(eAt > 0)) {
        const h = historyEntryFor(historyFile, e.key || key, String(e.messageId));
        if (h) {
          text = h.text;
          eAt = h.at;
          if (!e.speaker) e.speaker = h.speaker;
        } else if (String(e.messageId) === messageId && cleanText(args.text) && Number(args.at) > 0) {
          text = cleanText(args.text);
          eAt = Number(args.at);
          if (!e.speaker) e.speaker = String(args.speaker || '');
        }
      }
      if (text) e.text = text;
      if (eAt > 0) e.at = eAt;
      if (String(e.messageId) === messageId && cleanText(e.text) && Number(e.at) > 0) targetResolved = true;
    }
    entries = entries.filter((e) => e && e.messageId && cleanText(e.text) && Number(e.at) > 0);
    if (!targetResolved || !entries.length) return { ok: false, error: 'not-found' };
    const fallbackText = cleanText(args.text || collected.gist || entries.find((e) => e.text)?.text || '');
    const eventId = collected.eventId || String(args.eventId || '');
    const speaker = args.speaker || entries.find((e) => e.speaker)?.speaker || '';
    const at = Number(args.at) || Number(entries[0]?.at) || 0;
    if (!fallbackText || !(at > 0)) return { ok: false, error: 'not-found' };
    const nowMs = Number(args.now) || Date.now();
    const protectionStore = args.store || store || (db ? { db } : null);
    const eventRow = eventId && db ? eventRowsFor(db, eventId)[0] : null;
    const protectionEvent = eventRow || {
      id: eventId,
      conversation_key: key,
      gist: collected.gist || fallbackText,
      last_at: at,
    };
    if (isProtectedEvent(protectionEvent, {
      mentions: eventRow && db ? mentionsForEvent(db, eventId) : entries,
      store: protectionStore,
      now: nowMs,
    })) return { ok: false, error: 'protected' };
    const forgottenKeySet = new Set(state.forgotten.map((e) => `${e.key}\u0000${e.messageId}`));
    const forgottenEventSet = new Set(state.forgotten.map((e) => String(e.eventId || '')).filter(Boolean));
    const hasForgotten = entries.some((e) => forgottenKeySet.has(`${e.key || key}\u0000${e.messageId}`) ||
      (e.eventId && forgottenEventSet.has(String(e.eventId))) ||
      (eventId && forgottenEventSet.has(String(eventId))));
    const existingImp = state.impressions.find((imp) => imp.eventId && eventId && imp.eventId === eventId);
    let impression = null;
    if (!hasForgotten) {
      impression = buildImpression({
        key,
        eventId,
        gist: collected.gist || fallbackText,
        at,
        sealedAt: Number(args.now) || Date.now(),
        speaker,
        messageIds: entries.map((e) => e.messageId),
        existingId: existingImp?.id || '',
      });
      if (impression) {
        if (existingImp) Object.assign(existingImp, impression);
        else state.impressions.push(impression);
      }
    } else if (existingImp) {
      // Forget always wins, even if seal() is invoked again later for the same message.
      state.impressions = state.impressions.filter((imp) => imp.id !== existingImp.id);
    }
    const now = Number(args.now) || Date.now();
    let sealedAdded = 0;
    for (const e of entries) {
      const ek = `${e.key || key}\u0000${String(e.messageId)}`;
      const ef = (e.eventId && forgottenEventSet.has(String(e.eventId))) ||
        (eventId && forgottenEventSet.has(String(eventId)));
      if (forgottenKeySet.has(ek) || ef) continue;
      const entryText = e.text || fallbackText;
      upsertSealed({
        key: e.key || key,
        messageId: String(e.messageId),
        at: Number(e.at) || at || 0,
        hashes: e.idOnly ? [] : entryHashesFor(entryText, fallbackText),
        bytes: Buffer.byteLength(String(entryText || ''), 'utf8'),
        eventId: e.eventId || eventId,
        impressionId: impression?.id || '',
        speaker: e.speaker || speaker,
        reason: e.reason || 'seal',
        sealedAt: now,
      });
      sealedAdded += 1;
    }
    const currentImp = impression ? state.impressions.find((imp) => imp.id === impression.id) : null;
    if (currentImp) currentImp.messageIds = [...new Set([...(currentImp.messageIds || []), ...entries.map((e) => String(e.messageId))])];
    // Forget entries always win: do not re-expose a forgotten id if seal() is called later.
    state.sealed = state.sealed.filter((e) => !forgottenKeySet.has(`${e.key}\u0000${e.messageId}`));
    if (!commit()) return { ok: false, error: 'write-failed' };
    return { ok: true, sealed: sealedAdded, eventId, impression: impression ? publicImpression(impression) : null, file };
    });
  }

  function forget(args = {}) {
    const key = normalizeKey(args.key ?? args.conversationKey);
    const messageId = String(args.messageId ?? args.message_id ?? '').trim();
    if (!key || !messageId) return { ok: false, error: 'invalid-args' };
    if (!ensureReadable()) return { ok: false, error: 'unreadable', reason: unreadableReason };
    ensureOwnedState();
    return withDb(args, (db) => {
    const historyFile = historyFileFor(args);
    const ownerQQ = ownerQQFor(args);
    const collected = collectExclusion({ db, historyFile, key, messageId, ownerQQ, includeReplies: true });
    let entries = collected.entries;
    if (!entries.length) entries = [{ key, messageId, at: Number(args.at) || 0, text: String(args.text ?? ''), speaker: '', eventId: '', reason: 'message' }];
    let targetResolved = false;
    for (const e of entries) {
      if (!e || !e.messageId) continue;
      let text = cleanText(e.text);
      let eAt = Number(e.at) || 0;
      if (!text || !(eAt > 0)) {
        const h = historyEntryFor(historyFile, e.key || key, String(e.messageId));
        if (h) {
          text = h.text;
          eAt = h.at;
          if (!e.speaker) e.speaker = h.speaker;
        } else if (String(e.messageId) === messageId && cleanText(args.text) && Number(args.at) > 0) {
          text = cleanText(args.text);
          eAt = Number(args.at);
        }
      }
      if (text) e.text = text;
      if (eAt > 0) e.at = eAt;
      if (String(e.messageId) === messageId && cleanText(e.text) && Number(e.at) > 0) targetResolved = true;
    }
    entries = entries.filter((e) => e && e.messageId && cleanText(e.text) && Number(e.at) > 0);
    if (!targetResolved || !entries.length) return { ok: false, error: 'not-found' };
    const eventId = collected.eventId || String(args.eventId || '');
    const now = Number(args.now) || Date.now();
    removeSealedFor(entries, eventId);
    for (const e of entries) {
      upsertForgotten({
        key: e.key || key,
        messageId: String(e.messageId),
        at: Number(e.at) || 0,
        hashes: e.idOnly ? [] : entryHashesFor(e.text || args.text || '', collected.gist || ''),
        bytes: Buffer.byteLength(String(e.text || args.text || ''), 'utf8'),
        eventId: e.eventId || eventId,
        impressionId: '',
        speaker: e.speaker || '',
        reason: e.reason || 'forget',
        forgottenAt: now,
      });
    }
    if (!commit()) return { ok: false, error: 'write-failed' };
    return {
      ok: true,
      forgotten: entries.length,
      eventId,
      excluded: entries.map((e) => ({ conversationKey: e.key || key, messageId: String(e.messageId), at: Number(e.at) || 0, reason: e.reason || 'forget' })),
    };
    });
  }

  function isHidden(args = {}) {
    if (!ensureReadable()) return true;
    return isHiddenBySnapshot(snapshot, args, switches);
  }

  function lastServedFor(key) {
    let last = 0;
    for (const [k, v] of Object.entries(state.impressionServed || {})) {
      if (!keysCompatible(k, key)) continue;
      const ts = Number(v) || 0;
      if (ts > last) last = ts;
    }
    return last;
  }

  function impressionMatchesQuery(imp, query, qHashes) {
    const topic = cleanText(imp?.topic || '');
    if (!topic) return false;
    const topicNorm = normCompact(topic);
    const queryNorm = normCompact(query);
    if (topicNorm && queryNorm && queryNorm.includes(topicNorm)) return true;
    const topicHashes = hashesFromTokens(topic);
    if (!topicHashes.length) return false;
    let overlap = 0;
    for (const h of topicHashes) if (qHashes.has(h)) overlap += 1;
    const need = Math.min(2, topicHashes.length);
    return overlap >= need;
  }

  function impressions(args = {}) {
    if (!ensureReadable()) return [];
    const key = normalizeKey(args.key ?? args.conversationKey);
    const now = parseTime(args.now ?? Date.now());
    const nowMs = Number.isFinite(now) ? now : Date.now();
    const query = cleanText(args.query ?? args.text ?? '');
    const qHashes = query ? new Set(hashesFromTokens(query)) : null;
    let list = state.impressions.filter((imp) => imp && cleanText(imp.topic || ''));
    list = list.filter((imp) => !key || keysCompatible(imp.key, key));
    list = list.filter((imp) => !imp.sealedAt || imp.sealedAt <= nowMs + 1000 || !Number.isFinite(imp.sealedAt));
    if (query) {
      if (!qHashes || !qHashes.size) return [];
      list = list.filter((imp) => impressionMatchesQuery(imp, query, qHashes));
    }
    const stampOf = (imp) => Number(imp.sealedAt) || Number(imp.at) || 0;
    list.sort((a, b) => (stampOf(b) - stampOf(a)) || String(b.id).localeCompare(String(a.id)));
    // Any rolling seven-day window carries at most one impression, even when
    // switching to a different impression for the same conversation.
    const picked = [];
    for (const imp of list) {
      const stamp = stampOf(imp);
      if (picked.some((p) => Math.abs(stamp - stampOf(p)) < IMPRESSION_WEEK_MS)) continue;
      picked.push(imp);
    }
    const limit = Number.isFinite(Number(args.limit)) && Number(args.limit) > 0 ? Math.floor(Number(args.limit)) : 20;
    let result = picked.slice(0, limit);
    if (query && key && result.length) {
      const last = lastServedFor(key);
      if (Number.isFinite(last) && last > 0 && Math.abs(nowMs - last) < IMPRESSION_WEEK_MS) return [];
      ensureOwnedState();
      const existingKey = Object.keys(state.impressionServed || {}).find((k) => keysCompatible(k, key)) || key;
      state.impressionServed = state.impressionServed || {};
      state.impressionServed[existingKey] = nowMs;
      if (!commit()) return [];
    }
    return result.map(publicImpression);
  }

  function status() {
    refresh(true);
    return {
      ok: !unreadable,
      readable: !unreadable,
      unreadable,
      reason: unreadableReason,
      file,
      exists: Boolean(snapshot?.exists),
      version: state.version,
      sealed: state.sealed.length,
      forgotten: state.forgotten.length,
      impressions: state.impressions.length,
      sealedCount: state.sealed.length,
      forgottenCount: state.forgotten.length,
      impressionCount: state.impressions.length,
      count: countSealedState(state),
    };
  }

  function sealEligibleRun(args = {}) {
    const storeLike = args.store || store;
    return withDb(args, (db) => {
    if (!db) return { ok: true, sealed: 0, skipped: true };
    if (!ensureReadable()) return { ok: false, error: 'unreadable', reason: unreadableReason };
    const nowMs = Number(args.now) || Number(opts.now) || Date.now();
    const historyFile = historyFileFor(args);
    const ownerQQ = ownerQQFor(args);
    let rows;
    try {
      let prevSweep = LAST_SWEEP_AT.get(file) || 0;
      if (nowMs < prevSweep) prevSweep = 0;
      const upperGroup = nowMs - SEAL_GROUP_DAYS * DAY_MS;
      const upperPrivate = nowMs - SEAL_PRIVATE_DAYS * DAY_MS;
      const clauses = [];
      const binds = [];
      if (prevSweep > 0) {
        clauses.push("e.conversation_key LIKE 'group:%' AND e.last_at <= ? AND e.last_at > ?");
        binds.push(upperGroup, prevSweep - SEAL_GROUP_DAYS * DAY_MS);
        clauses.push("e.conversation_key NOT LIKE 'group:%' AND e.last_at <= ? AND e.last_at > ?");
        binds.push(upperPrivate, prevSweep - SEAL_PRIVATE_DAYS * DAY_MS);
      } else {
        clauses.push("e.conversation_key LIKE 'group:%' AND e.last_at <= ?");
        binds.push(upperGroup);
        clauses.push("e.conversation_key NOT LIKE 'group:%' AND e.last_at <= ?");
        binds.push(upperPrivate);
      }
      const sql = `
        SELECT e.*
          FROM events e
         WHERE e.status IN ('active', 'current')
           AND (${clauses.join(' OR ')})
         ORDER BY e.last_at ASC`;
      rows = db.prepare(sql).all(...binds);
      LAST_SWEEP_AT.set(file, nowMs);
    } catch {
      return { ok: true, sealed: 0, skipped: true };
    }
    let sealedCount = 0;
    let changed = false;
    if (rows.length) ensureOwnedState();
    const forgottenSet = state.forgotten;
    const sealedKeySet = new Set(state.sealed.map((s) => `${s.key}\u0000${s.messageId}`));
    const forgottenKeySet = new Set(forgottenSet.map((f) => `${f.key}\u0000${f.messageId}`));
    let activeFactStmt = null;
    try {
      activeFactStmt = db.prepare(
        'SELECT 1 AS x FROM profile_facts WHERE conversation_key = ? AND superseded_at IS NULL AND instr(source_ids_json, ?) > 0 LIMIT 1'
      );
    } catch {}
    const openItemsByKey = new Map();
    const unfinishedSourcesFor = (key) => {
      if (openItemsByKey.has(key)) return openItemsByKey.get(key);
      let ids = new Set();
      try {
        const virtualStore = {
          db,
          dbPath: opts.dbPath || autoDbPath || store?.dbPath || '',
          options: { timeZone: opts.timeZone || store?.options?.timeZone || 'Europe/London', historyFile, ownerQQ },
        };
        const oi = createOpenItems({
          store: virtualStore,
          dbPath: virtualStore.dbPath,
          stateDir: opts.stateDir,
          sealedFile: opts.sealedFile,
          historyFile,
          ownerQQ,
          timeZone: virtualStore.options.timeZone,
          log,
        });
        const list = oi.unfinishedSourceIds ? oi.unfinishedSourceIds({ key, now: nowMs }) : [];
        ids = new Set(list.map((id) => String(id)));
      } catch {}
      openItemsByKey.set(key, ids);
      return ids;
    };
    for (const event of rows) {
      const key = implKeyForEvent(event);
      if (!key) continue;
      const mentions = mentionsForEvent(db, event.id);
      if (!mentions.length) continue;
      if (mentions.some((m) => forgottenKeySet.has(`${m.conversation_key || key}\u0000${String(m.message_id)}`) ||
        forgottenSet.some((f) => keysCompatible(f.key, m.conversation_key || key) && f.messageId === String(m.message_id)))) continue;
      const isGroup = key.startsWith('group:');
      const thresholdDays = isGroup ? SEAL_GROUP_DAYS : SEAL_PRIVATE_DAYS;
      const lastAt = Number(event.last_at) || Math.max(...mentions.map((m) => Number(m.at) || 0));
      if (!Number.isFinite(lastAt) || nowMs - lastAt < thresholdDays * DAY_MS) continue;
      const days = new Set();
      for (const m of mentions) {
        if (m.local_date) days.add(String(m.local_date));
        else {
          const ts = Number(m.at) || 0;
          const d = new Date(ts);
          days.add(Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : String(Math.floor(ts / DAY_MS)));
        }
      }
      if (days.size !== 1) continue;
      if (isProtectedEvent(event, { mentions, store: storeLike || { db }, now: nowMs })) continue;
      // M4 merge: a still-active owner profile fact is a current recognition,
      // not an ordinary old story; do not seal its source message.
      if (activeFactStmt) {
        let protectedByFact = false;
        for (const m of mentions) {
          const mid = String(m.message_id || '');
          if (!mid) continue;
          try {
            if (activeFactStmt.get(key, `"${mid}"`)) { protectedByFact = true; break; }
          } catch {}
        }
        if (protectedByFact) continue;
      }
      // Unfinished open items keep their source message unsealed.
      if (Number(event.open_candidate) === 1) {
        const unfinished = unfinishedSourcesFor(key);
        if (event.summary_message_id && unfinished.has(String(event.summary_message_id))) continue;
        if (mentions.some((m) => unfinished.has(String(m.message_id)))) continue;
      }
      // M4-R2: if another real mention on a different day re-tells the same thing,
      // it was not "only mentioned on one day"; when unsure, keep it unsealed.
      if (eventHasOtherDayMention(db, event, key, mentions)) continue;
      // Skip anything already sealed for all mentions.
      if (mentions.every((m) => sealedKeySet.has(`${m.conversation_key || key}\u0000${String(m.message_id)}`))) continue;
      const collected = collectExclusion({
        db, historyFile, key, messageId: String(mentions[0].message_id), ownerQQ,
        useHistory: true,
        includeRepeats: rows.length <= 200,
      });
      const entries = collected.entries.length ? collected.entries : mentions.map((m) => ({
        key: m.conversation_key || key,
        messageId: String(m.message_id),
        at: Number(m.at) || 0,
        text: cleanText(event.gist || ''),
        speaker: m.speaker || event.speaker || '',
        eventId: String(event.id),
        reason: 'sealed',
      }));
      const gist = cleanText(event.gist || collected.gist || '');
      const existingImp = state.impressions.find((imp) => imp.eventId === String(event.id));
      const impression = buildImpression({
        key,
        eventId: String(event.id),
        gist,
        at: lastAt,
        sealedAt: nowMs,
        speaker: event.speaker || entries[0]?.speaker || '',
        messageIds: entries.map((e) => e.messageId),
        existingId: existingImp?.id || '',
      });
      if (impression) {
        if (existingImp) Object.assign(existingImp, impression);
        else state.impressions.push(impression);
      }
      for (const e of entries) {
        const sk = `${e.key || key}\u0000${String(e.messageId)}`;
        sealedKeySet.add(sk);
        upsertSealed({
          key: e.key || key,
          messageId: String(e.messageId),
          at: Number(e.at) || 0,
          hashes: entryHashesFor(e.text || gist, gist),
          bytes: Buffer.byteLength(String(e.text || gist || ''), 'utf8'),
          eventId: e.eventId || String(event.id),
          impressionId: impression?.id || '',
          speaker: e.speaker || event.speaker || '',
          reason: e.reason || 'sealed',
          sealedAt: nowMs,
        });
      }
      // Mark sealed event out of the live set so a re-telling creates a new event
      // instead of mutating/unsealing the old one. The authoritative list is still the file.
      markEventSealedInStore(db, event.id);
      sealedCount += 1;
      changed = true;
    }
    if (changed) {
      if (!commit()) return { ok: false, error: 'write-failed' };
    }
    return { ok: true, sealed: sealedCount, impressions: state.impressions.length };
    });
  }

  const instance = {
    file,
    seal,
    forget,
    isHidden,
    impressions,
    status,
    sealEligible: sealEligibleRun,
    runSealEligible: sealEligibleRun,
    // M4b: capacity module reads/updates the impression set through the same
    // atomic file/backup commit path as every other sealed-zone write.
    readImpressions() {
      if (!ensureReadable()) return { ok: false, error: 'unreadable', impressions: [], bytes: 0 };
      const list = state.impressions.map((imp) => ({
        ...imp,
        tokenHashes: Array.isArray(imp.tokenHashes) ? imp.tokenHashes.slice() : [],
        messageIds: Array.isArray(imp.messageIds) ? imp.messageIds.slice() : [],
      }));
      const bytes = list.reduce((sum, imp) => sum + impressionByteSize(imp), 0);
      return { ok: true, impressions: list, bytes };
    },
    updateImpressions(next) {
      if (!ensureReadable()) return { ok: false, error: 'unreadable' };
      if (!Array.isArray(next)) return { ok: false, error: 'invalid-args' };
      ensureOwnedState();
      const normalized = [];
      for (const raw of next) {
        const imp = normalizeImpression(raw);
        if (!imp) continue;
        imp.bytes = impressionByteSize(imp);
        normalized.push(imp);
      }
      state.impressions = normalized;
      if (!commit()) return { ok: false, error: 'write-failed' };
      return { ok: true, impressions: state.impressions.length };
    },
    // exported for CLI dry-run / tests
    previewForget(args = {}) {
      const key = normalizeKey(args.key ?? args.conversationKey);
      const messageId = String(args.messageId ?? args.message_id ?? '').trim();
      if (!key || !messageId) return { ok: false, error: 'invalid-args', willExclude: [] };
      if (!ensureReadable()) return { ok: false, error: 'unreadable', reason: unreadableReason, willExclude: [] };
      const historyFile = historyFileFor(args);
      const ownerQQ = ownerQQFor(args);
      const collected = withDb(args, (db) => collectExclusion({ db, historyFile, key, messageId, ownerQQ, includeReplies: true }));
      let entries = collected.entries.length ? collected.entries : [{ key, messageId, at: 0, text: String(args.text ?? ''), eventId: '', reason: 'message' }];
      let targetResolved = false;
      const key2 = String(args.key ?? args.conversationKey ?? '').trim();
      const messageId2 = String(args.messageId ?? args.message_id ?? '').trim();
      if (!key2 || !messageId2) return { ok: false, error: 'invalid-args', willExclude: [] };
      for (const e of entries) {
        if (!e || !e.messageId) continue;
        let text = cleanText(e.text);
        let eAt = Number(e.at) || 0;
        if (!text || !(eAt > 0)) {
          const h = historyEntryFor(historyFile, e.key || key, String(e.messageId));
          if (h) { text = h.text; eAt = h.at; if (!e.speaker) e.speaker = h.speaker; }
        }
        if (text) e.text = text;
        if (eAt > 0) e.at = eAt;
        if (String(e.messageId) === messageId2 && cleanText(e.text) && Number(e.at) > 0) targetResolved = true;
      }
      entries = entries.filter((e) => e && e.messageId && cleanText(e.text) && Number(e.at) > 0);
      if (!targetResolved || !entries.length) return { ok: false, error: 'not-found', willExclude: [] };
      return {
        ok: true,
        dryRun: true,
        eventId: collected.eventId,
        willExclude: entries.map((e) => ({
          conversationKey: e.key || key,
          messageId: String(e.messageId),
          at: Number(e.at) || 0,
          reason: e.reason || 'forget',
        })),
      };
    },
    close() {},
  };
  if (opts.nightlyRun === true) {
    try { sealEligibleRun({ store, now: opts.now }); } catch (error) {
      safeLog(log, `[memory-sealed] sweep-failed: ${error?.name || 'Error'}`);
    }
  }
  return instance;
}

export const __test = {
  textHashesFor, tokensFor, hashesFromTokens, normalizeState, buildImpression, publicImpression,
  isHiddenBySnapshot, keysCompatible, monthSeason,
};

function parseCliArgs(argv) {
  const out = { yes: false, dryRun: false, forget: null, seal: null, status: false, sweep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--yes' || arg === '-y') out.yes = true;
    else if (arg === '--status') out.status = true;
    else if (arg === '--sweep') out.sweep = true;
    else if (arg === '--state-dir') out.stateDir = argv[++i];
    else if (arg === '--db') out.dbPath = argv[++i];
    else if (arg === '--history') out.historyFile = argv[++i];
    else if (arg === '--owner-qq') out.ownerQQ = argv[++i];
    else if (arg === '--now') out.now = Number(argv[++i]);
    else if (arg === '--forget' || arg === '--seal') {
      const kind = arg === '--forget' ? 'forget' : 'seal';
      let value = argv[++i];
      let key = '';
      let messageId = '';
      if (value && value.includes(':')) {
        const idx = value.lastIndexOf(':');
        key = value.slice(0, idx);
        messageId = value.slice(idx + 1);
      } else {
        key = value || '';
        messageId = argv[++i] || '';
      }
      out[kind] = { key, messageId };
    } else if (arg.startsWith('--forget=')) {
      const value = arg.slice('--forget='.length);
      const idx = value.lastIndexOf(':');
      out.forget = { key: value.slice(0, idx), messageId: value.slice(idx + 1) };
    } else if (arg.startsWith('--seal=')) {
      const value = arg.slice('--seal='.length);
      const idx = value.lastIndexOf(':');
      out.seal = { key: value.slice(0, idx), messageId: value.slice(idx + 1) };
    }
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  let db = null;
  const dbPath = args.dbPath || '';
  if (dbPath && fs.existsSync(dbPath)) {
    try { db = new DatabaseSync(path.resolve(dbPath)); } catch {}
  }
  const sealed = createSealed({
    stateDir: args.stateDir,
    dbPath,
    db: db || undefined,
    historyFile: args.historyFile,
    ownerQQ: args.ownerQQ,
    now: args.now,
    log: (line) => console.error(line),
  });
  try {
    if (args.status) {
      console.log(JSON.stringify(sealed.status()));
    } else if (args.sweep) {
      const res = sealed.sealEligible({ now: args.now });
      console.log(JSON.stringify(res));
      if (!res.ok) process.exitCode = 1;
    } else if (args.forget) {
      if (!args.yes) {
        const preview = sealed.previewForget(args.forget);
        console.log(JSON.stringify(preview));
        if (!preview.ok) process.exitCode = 1;
      } else {
        const res = sealed.forget(args.forget);
        console.log(JSON.stringify({ dryRun: false, ...res }));
        if (!res.ok) process.exitCode = 1;
      }
    } else if (args.seal) {
      const res = sealed.seal(args.seal);
      console.log(JSON.stringify(res));
      if (!res.ok) process.exitCode = 1;
    } else {
      console.log(JSON.stringify({ ok: true, ...sealed.status() }));
    }
  } finally {
    try { db?.close(); } catch {}
  }
}

export default createSealed;
