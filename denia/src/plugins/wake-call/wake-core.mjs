// 叫醒来电：纯函数（无 IO，可单测）。闹钟时间按"主人所在时区"理解（IANA 名称，含夏令时），
// 默认 Europe/London；可在 schedule.json 顶层写 "tz"，或在单个闹钟上写 "tz" 覆盖。
import crypto from 'node:crypto';

export const DEFAULT_TZ = 'Europe/London';
const pad = (n) => String(n).padStart(2, '0');

const fmtCache = new Map();
function dtf(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function isValidTz(tz) {
  try { dtf(String(tz)); return true; } catch { return false; }
}

/** 某一时刻该时区相对 UTC 的偏移（毫秒，含夏令时） */
export function tzOffsetMs(tz, ms) {
  const parts = dtf(tz).formatToParts(new Date(ms));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second'));
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** "7:00" "07:30" "7点" "7点半" "7点30分" → {hour, minute}；不认识返回 null */
export function parseAlarmTime(input) {
  const s = String(input ?? '').trim().replace(/：/g, ':');
  const m = s.match(/^(\d{1,2})\s*(?::|点|时)\s*(半|\d{1,2})?\s*(?:分)?$/);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = m[2] === '半' ? 30 : m[2] ? Number(m[2]) : 0;
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59) return null;
  return { hour, minute };
}

export function formatClock({ hour, minute }) { return `${pad(hour)}:${pad(minute)}`; }

function localParts(ms, tz) {
  const d = new Date(ms + tzOffsetMs(tz, ms));
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate() };
}
function localToUtcMs(y, mo, d, hour, minute, tz) {
  const guess = Date.UTC(y, mo - 1, d, hour, minute);
  const first = guess - tzOffsetMs(tz, guess);
  return guess - tzOffsetMs(tz, first); // 再校一次，跨夏令时切换也对
}

/** 下一次响铃的 UTC 毫秒；alarm = {time:'07:00', repeat:'daily'|'once', date?:'YYYY-MM-DD', tz?, enabled?} */
export function nextFireAt(alarm, nowMs, tz = DEFAULT_TZ) {
  if (!alarm || alarm.enabled === false) return null;
  const t = parseAlarmTime(alarm.time);
  if (!t) return null;
  const zone = zoneFor(alarm, tz);
  if (alarm.repeat === 'once' && alarm.date) {
    const m = String(alarm.date).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const at = localToUtcMs(Number(m[1]), Number(m[2]), Number(m[3]), t.hour, t.minute, zone);
    return at > nowMs ? at : null;
  }
  const { y, mo, d } = localParts(nowMs, zone);
  const today = localToUtcMs(y, mo, d, t.hour, t.minute, zone);
  if (today > nowMs) return today;
  const n = new Date(Date.UTC(y, mo - 1, d + 1));
  return localToUtcMs(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate(), t.hour, t.minute, zone);
}

/** 响铃时刻的稳定键：YYYYMMDD-HHMM（该闹钟所在时区的本地时间） */
export function fireKey(fireAtMs, tz = DEFAULT_TZ) {
  const d = new Date(fireAtMs + tzOffsetMs(tz, fireAtMs));
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

const BAD_CHARS = /[\[\]{}<>*#`_|\\]|https?:|[\u{1F000}-\u{1FFFF}☀-➿]/u;
const BAD_WORDS = /做爱|性爱|裸体|上床|情趣|下体|勃起|湿了/;

/** 叫醒文案校验：口播可读、长度受限（桥接 TTS 上限 120，这里取 100 留余量） */
export function validateWakeText(raw, { minChars = 8, maxChars = 100 } = {}) {
  const text = String(raw ?? '').replace(/\s*\n+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!text) return { ok: false, reason: 'empty' };
  const len = [...text].length;
  if (len < minChars) return { ok: false, reason: 'too-short', text };
  if (len > maxChars) return { ok: false, reason: 'too-long', text };
  if (BAD_CHARS.test(text)) return { ok: false, reason: 'bad-chars', text };
  if (BAD_WORDS.test(text)) return { ok: false, reason: 'bad-words', text };
  return { ok: true, text };
}

/** 当天没有可用 LLM 文案时，从备用句里按日期稳定地挑一条 */
export function pickStock(items, key) {
  if (!Array.isArray(items) || !items.length) return null;
  const h = crypto.createHash('sha1').update(String(key)).digest();
  return items[h.readUInt32BE(0) % items.length];
}

export function tokenOk(provided, expected) {
  const a = Buffer.from(String(provided ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  if (!b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function bearerFrom(header) {
  const m = String(header ?? '').match(/^Bearer\s+([A-Za-z0-9_-]{16,128})$/);
  return m ? m[1] : '';
}

/** 内存滑动窗口限流：每个 key 在 windowMs 内最多 limit 次 */
export function makeRateLimiter({ limit = 30, windowMs = 60_000, now = Date.now } = {}) {
  const hits = new Map();
  return function allow(key) {
    const t = now();
    const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length >= limit) { hits.set(key, arr); return false; }
    arr.push(t);
    hits.set(key, arr);
    if (hits.size > 2000) for (const [k, v] of hits) if (!v.length || t - v[v.length - 1] >= windowMs) hits.delete(k);
    return true;
  };
}

export const ACK_EVENTS = Object.freeze(['fetched', 'ringing', 'answered', 'missed', 'ended']);

/** 某个闹钟实际使用的时区：自己的 tz 优先，其次日程的 tz */
export function zoneFor(alarm, tz = DEFAULT_TZ) {
  return alarm?.tz && isValidTz(alarm.tz) ? alarm.tz : tz;
}

/** 录音键 YYYYMMDD-HHMM → 响铃时刻（UTC 毫秒）；格式不对返回 null */
export function keyToFireAt(key, tz = DEFAULT_TZ) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(String(key));
  if (!m) return null;
  return localToUtcMs(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), tz);
}
