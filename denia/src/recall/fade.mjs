// M4: owner-mention strength, protected memories and the three fade states.
// `stateOf(event, now)` is intentionally side-effect free; recall decides how much
// of an event survives based on the returned state.

import { extractPlanDates } from '../purpose-engine.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export const FADE_FULL_MIN = 0.35;
export const FADE_PARTIAL_MIN = 0.15;
export const FADE_STATES = Object.freeze({ FULL: 'full', PARTIAL: 'partial', NONE: 'none' });
export const FADE_DEFAULT_ENABLED = false;

const BODY_RE = /(?:身体|生病|发烧|低烧|高烧|感冒|咳嗽|头疼|头痛|胃疼|胃痛|胃胀|肚子疼|肚子不舒服|拉肚子|吃坏肚子|牙疼|牙痛|拔牙|智齿|体检|复查|复诊|吃药|服药|药盒|医院|诊所|手术|过敏|鼻炎|咽炎|喉咙|嗓子|失眠|没睡好|落枕|腰酸|腰疼|肩膀|颈椎|膝盖|脚踝|脚疼|受伤|拉伤|扭伤|抽筋|贫血|血压|血糖|心慌|生理期|月经|怀孕|不舒服|犯困|疼痛|头疼脑热|止疼药|止痛药|中成药|膏药|反胃|恶心|想吐|呕吐|碰不了|吃不了|喝不了|闻不了|吃不得|碰不得|喝不得|起疹|疹子|红疹|风团|发痒|痒得|胃里|吃坏|不能吃|不能碰|不能喝|不能闻|一吃.{0,16}(?:就|会|便)|一碰.{0,16}(?:就|会|便)|一闻.{0,16}(?:就|会|便)|一喝.{0,16}(?:就|会|便))/;
const BOUNDARY_RE = /(?:不喜欢|讨厌|受不了|不能接受|不接受|不喜欢吃|不爱吃|不想吃|不想提|别再提|不要提|别提|别问|别碰|不要碰|不许|禁止|禁忌|忌口|边界|底线|过敏|隐私|秘密|不要告诉|别告诉|不许说|不能说|以后别|以后不要|以后不许|以后不准|今后别|往后别|下次别|下次不要|别再|不要再|千万别|别在.{0,30}(?:的时候|时|之前|以后)|不要(?:在|当).{0,12}(?:面前|面|别人前|外人前|众人前)|不要当着|别当着|不要当.{0,8}面|不要在外人|别在别人|别跟别人|不要跟别人|别对别人|不要对别人|不许跟|不许对|别打听|不要问|不许提|少提|别再说|不想让别人知道|不想让人知道|别让人知道|不要让人知道|不能告诉|不能跟别人说|不能对别人说|不许告诉|不准告诉|(?:不要|别|不许|不准|禁止)(?:随便|乱|老是|总是|再|总)?(?:翻|动|碰|说|问|打听|跟|对|在|当|把|拿|看|拍|发|告诉|提|给|来|去|进))/;
const FEELING_WORDS = [
  '开心', '高兴', '难过', '伤心', '生气', '委屈', '紧张', '害怕', '放心', '安心',
  '感动', '心疼', '无聊', '惊喜', '轻松', '舒服', '温暖', '尴尬', '失望', '焦虑',
  '孤独', '满足', '踏实', '平静', '后悔', '嫉妒', '不安', '担心', '释然', '期待',
  '兴奋', '低落', '烦躁', '愧疚', '暖和', '累', '困', '暖和',
];

function parseTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : NaN;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function localDayNumber(ms, timeZone) {
  const n = parseTime(ms);
  if (!Number.isFinite(n)) return NaN;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: String(timeZone || 'Europe/London'),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(n));
    const map = {};
    for (const p of parts) if (p.type !== 'literal') map[p.type] = p.value;
    const y = Number(map.year);
    const m = Number(map.month);
    const d = Number(map.day);
    if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return NaN;
    return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
  } catch {
    return Math.floor(n / DAY_MS);
  }
}

function eventMentions(event, store) {
  if (Array.isArray(event?.mentions)) return event.mentions;
  if (event?.mentions && typeof event.mentions === 'object' && Array.isArray(event.mentions.items)) return event.mentions.items;
  if (store?.db && event?.id) {
    try {
      return store.db.prepare(
        'SELECT message_id, at, speaker, local_date FROM mentions WHERE event_id = ? ORDER BY at ASC, message_id ASC'
      ).all(String(event.id));
    } catch {}
  }
  if (event && Number.isFinite(parseTime(event.last_at ?? event.at))) {
    return [{ at: parseTime(event.last_at ?? event.at), speaker: event.speaker ?? 'owner' }];
  }
  return [];
}

function realPersonMention(mention) {
  const speaker = String(mention?.speaker ?? '').trim();
  if (speaker === 'self' || speaker === 'unknown') return false;
  if (speaker === 'owner' || speaker === 'other') return true;
  return mention?.isOwner === true;
}

function ownerMention(mention) {
  const speaker = String(mention?.speaker ?? '').trim();
  if (speaker === 'owner') return true;
  return mention?.isOwner === true;
}

function strengthOf(mentions, now, { includeRealPeople = false, timeZone = 'Europe/London' } = {}) {
  const nowMs = parseTime(now);
  if (!Number.isFinite(nowMs) || !Array.isArray(mentions)) return 0;
  const nowDay = localDayNumber(nowMs, timeZone);
  const byDay = new Map();
  for (const mention of mentions) {
    if (!mention || typeof mention !== 'object') continue;
    const keep = includeRealPeople ? realPersonMention(mention) : ownerMention(mention);
    if (!keep) continue;
    const at = parseTime(mention.at ?? mention.time ?? mention.ts);
    if (!Number.isFinite(at)) continue;
    let day = typeof mention.local_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(mention.local_date)
      ? Math.floor(Date.parse(`${mention.local_date}T00:00:00Z`) / DAY_MS)
      : localDayNumber(at, timeZone);
    if (!Number.isFinite(day)) day = Math.floor(at / DAY_MS);
    // Same local day counts once, regardless of how many times it is repeated.
    if (!byDay.has(day)) byDay.set(day, at);
  }
  let sum = 0;
  for (const [day, at] of byDay) {
    let days = Number.isFinite(nowDay) ? nowDay - day : Math.floor((nowMs - at) / DAY_MS);
    if (!Number.isFinite(days)) days = 1;
    if (days < 1) days = 1;
    sum += Math.pow(days, -0.5);
  }
  return sum;
}

function hasFuturePlanDate(text, baseMs, nowMs) {
  if (!text) return false;
  if (!/[0-9０-９]|年|月|天|日|号|周|星期|礼拜/.test(text)) return false;
  let candidate;
  try {
    candidate = extractPlanDates(text, baseMs);
  } catch {
    return true; // if a date cannot be ruled out safely, do not seal
  }
  if (!candidate?.day) return false;
  let dayMs;
  if (candidate.day instanceof Date) dayMs = candidate.day.getTime();
  else if (Number.isFinite(Number(candidate.day))) dayMs = Number(candidate.day) * DAY_MS;
  else dayMs = NaN;
  if (!Number.isFinite(dayMs)) return true;
  const nowDate = new Date(nowMs);
  const nowStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  return dayMs > nowStart;
}

export function isProtectedEvent(event, { mentions = [], store = null, now = Date.now() } = {}) {
  if (!event || typeof event !== 'object') return false;
  if (event.pinned === true || Number(event.pinned) > 0) return true;
  if (String(event.kind ?? '').toLowerCase() === 'remember') return true;
  if (event.remember === true || event.remembered === true) return true;
  const nowMs = parseTime(now);
  const expiryFields = ['expires_at', 'expiresAt', 'expireAt', 'expires', 'due_at', 'dueAt', 'until'];
  for (const field of expiryFields) {
    const value = parseTime(event[field]);
    if (Number.isFinite(value) && value > nowMs) return true;
  }
  if (event.unexpired === true) return true;
  const text = String(event.gist ?? event.summary ?? event.text ?? event.content ?? '');
  if (BODY_RE.test(text)) return true;
  if (BOUNDARY_RE.test(text)) return true;
  let baseMs = parseTime(event.last_at ?? event.at ?? event.first_at ?? event.createdAt);
  if (!Number.isFinite(baseMs) && Array.isArray(mentions)) {
    for (const m of mentions) {
      const t = parseTime(m?.at ?? m?.time ?? m?.ts);
      if (Number.isFinite(t) && (!Number.isFinite(baseMs) || t > baseMs)) baseMs = t;
    }
  }
  if (!Number.isFinite(baseMs) || baseMs <= 0) baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (hasFuturePlanDate(text, baseMs, Number.isFinite(nowMs) ? nowMs : Date.now())) return true;
  const tags = Array.isArray(event.tags) ? event.tags.map(String) : [];
  if (tags.some((tag) => /^(?:remember|body|boundary|health|边界|身体)$/i.test(tag))) return true;
  if (store?.db) {
    try {
      const row = store.db.prepare(
        `SELECT kind FROM marks
          WHERE kind IN ('remember', 'dislike', 'boundary', 'health')
            AND (event_id = ? OR (conversation_key = ? AND message_id IN (
              SELECT message_id FROM mentions WHERE event_id = ?
            )))
          LIMIT 1`
      ).get(String(event.id ?? ''), String(event.conversation_key ?? event.key ?? ''), String(event.id ?? ''));
      if (row?.kind) return true;
    } catch {}
  }
  // A mention in the protected categories is also caught when only the mention
  // note/body exists on a synthetic event.
  if (Array.isArray(mentions) && mentions.some((m) => m && (M_BODY_RE.test(String(m.text ?? '')) || M_BOUNDARY_RE.test(String(m.text ?? ''))))) return true;
  return false;
}

const M_BODY_RE = BODY_RE;
const M_BOUNDARY_RE = BOUNDARY_RE;

export function extractExplicitFeeling(text) {
  const s = String(text ?? '');
  if (!s) return '';
  const sorted = [...new Set(FEELING_WORDS)].sort((a, b) => b.length - a.length);
  for (const word of sorted) {
    let from = 0;
    while (from <= s.length) {
      const idx = s.indexOf(word, from);
      if (idx < 0) break;
      const before = s.slice(Math.max(0, idx - 2), idx);
      const after = s.slice(idx + word.length, idx + word.length + 3);
      if (!/[不没别]/.test(before) && !/^(?:不起来|不了|不成)/.test(after)) return word;
      from = idx + 1;
    }
  }
  return '';
}

export function createFade(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const store = opts.store || null;
  const timeZone = typeof opts.timeZone === 'string' && opts.timeZone.trim() ? opts.timeZone.trim() : 'Europe/London';

  function mentionsFor(event) {
    return eventMentions(event, store);
  }

  function strength(mentions, now) {
    return strengthOf(mentions, now, { includeRealPeople: false, timeZone });
  }

  function stateOf(event, now = Date.now()) {
    const mentions = mentionsFor(event);
    if (isProtectedEvent(event, { mentions, store, now })) return FADE_STATES.FULL;
    const isGroup = String(event?.conversation_key ?? event?.key ?? event?.conversationKey ?? '').startsWith('group:');
    const value = strengthOf(mentions, now, { includeRealPeople: isGroup, timeZone });
    if (value >= FADE_FULL_MIN) return FADE_STATES.FULL;
    if (value > FADE_PARTIAL_MIN) return FADE_STATES.PARTIAL;
    return FADE_STATES.NONE;
  }

  return { strength, stateOf };
}

export const __test = { strengthOf, extractExplicitFeeling, isProtectedEvent, localDayNumber };

export default { createFade, FADE_FULL_MIN, FADE_PARTIAL_MIN, FADE_STATES, FADE_DEFAULT_ENABLED };
