// Memory v2 persistent store: SQLite schema, incremental JSONL ingest,
// deterministic event grouping, marks, and source-preserving summaries.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { meaningfulTokens, localDateString, __test as recallTest } from './recall.mjs';
import { syncSealedMetaForDb } from './sealed.mjs'; // M4: record sealed-list existence/count in the new DB
import { ensureCapacitySchema, resetCapacityRaw, addCapacityRawBytes, addCapacityIndexBytes, addCapacityBytes, eventContribution, setEventStatusWithCapacity, resetCapacityTotalsForReset } from './capacity.mjs'; // M4b: layered capacity counters
import { couldBeOpenItem } from '../purpose-engine.js'; // M3-R2: mark open-item candidates during sync
import { ensureProfileSchema, resetProfileTables, indexProfileMessage, beginProfileBatch, flushProfileBatch, endProfileBatch } from './profile.mjs'; // [M5]
import { ensureSelfSchema, resetSelfTables, indexSelfMessage } from './self.mjs'; // [M5]
import { subjectTokens, sharedSubjectTokens, aspectTypes, hasDifferentAspectValue, firstSentencePart } from './correction-rules.mjs';

const STOP_WORDS = recallTest.STOP_WORDS;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCHEMA_VERSION = 2;
const CLUSTER_WINDOW_MS = 3 * DAY_MS;
const CORRECTION_WINDOW_MS = 180 * DAY_MS;
const RAW_CHUNK_BYTES = 2 * 1024 * 1024;
const HEAD_BYTES = 4096;
const REMEMBER_CHAT_RE = /(帮我记住|帮我记一下|帮我记着|记住这|记住：|记住:|记一下|记下来|别忘了|别忘记|提醒我|要记得|记牢)/;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  conversation_key TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  gist TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'event',
  status TEXT NOT NULL DEFAULT 'active',
  speaker TEXT NOT NULL DEFAULT 'unknown',
  speaker_id TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0,
  replaced_by TEXT,
  summary_message_id TEXT,
  origin TEXT NOT NULL DEFAULT 'message',
  open_candidate INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_events_conv_time ON events(conversation_key, last_at);
CREATE INDEX IF NOT EXISTS idx_events_status ON events(status);
CREATE TABLE IF NOT EXISTS mentions (
  event_id TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  speaker TEXT NOT NULL,
  local_date TEXT NOT NULL,
  speaker_id TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'message',
  PRIMARY KEY(conversation_key, message_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_mentions_event ON mentions(event_id);
CREATE INDEX IF NOT EXISTS idx_mentions_message ON mentions(conversation_key, message_id);
CREATE TABLE IF NOT EXISTS marks (
  kind TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  source TEXT NOT NULL,
  event_id TEXT,
  replaced_by TEXT,
  note TEXT,
  PRIMARY KEY(kind, conversation_key, message_id, at, source)
);
CREATE INDEX IF NOT EXISTS idx_marks_msg ON marks(conversation_key, message_id);
CREATE TABLE IF NOT EXISTS legacy (
  id TEXT PRIMARY KEY,
  conversation_key TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  at INTEGER,
  origin TEXT NOT NULL DEFAULT '来源不明',
  label TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS event_tokens (
  conversation_key TEXT NOT NULL,
  token TEXT NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY(conversation_key, token, event_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_event_tokens_event ON event_tokens(event_id);
CREATE INDEX IF NOT EXISTS idx_event_tokens_token ON event_tokens(token, conversation_key, event_id);
CREATE TABLE IF NOT EXISTS token_df (
  token TEXT PRIMARY KEY,
  df INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
`;

function sha1(value) {
  return crypto.createHash('sha1').update(value).digest('hex');
}

function normalizeKey(value) {
  const key = String(value ?? '').trim();
  return /^(private|group):\S+$/.test(key) ? key : '';
}

function parseTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : NaN;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : NaN;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function cleanText(value) {
  return String(value ?? '').trim();
}

function firstSentence(text) {
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i += 1) {
    if ('。！？!?；;\n'.includes(s[i])) return s.slice(0, i + 1);
  }
  return s;
}

function coreComparableTokens(text) {
  let s = firstSentence(String(text ?? ''))
    .replace(TIME_EXPR_RE, ' ')
    .replace(QUANTITY_EXPR_RE, ' ')
    .replace(/[不没别]/g, ' ');
  const out = new Set();
  for (const token of meaningfulTokens(s)) {
    if (isGenericAnchorToken(token)) continue;
    if (isLocationToken(s, token) || tokenTouchesLocationPhrase(s, token)) continue;
    out.add(token);
  }
  return out;
}

function overlapCoefficient(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / Math.min(a.size, b.size);
}

function textualSimilarity(a, b) {
  const clean = (s) => String(s ?? '').replace(/[\s，。！？；：、,.!?:;]/g, '');
  const grams = (s) => {
    const t = clean(s);
    const set = new Set();
    if (t.length === 1) set.add(t);
    for (let i = 0; i < t.length - 1; i += 1) set.add(t.slice(i, i + 2));
    return set;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (!ga.size || !gb.size) return 0;
  let shared = 0;
  for (const g of ga) if (gb.has(g)) shared += 1;
  return shared / (ga.size + gb.size - shared);
}

function negationNearAnchor(text, anchors) {
  const s = String(text ?? '');
  const negs = /[不没别]/g;
  let m;
  while ((m = negs.exec(s))) {
    for (const token of anchors) {
      let from = 0;
      while (from <= s.length) {
        const idx = s.indexOf(token, from);
        if (idx < 0) break;
        if (idx + token.length >= m.index - 4 && idx <= m.index + 5) return true;
        from = idx + 1;
      }
    }
  }
  return false;
}

function isLocationToken(text, token) {
  const s = String(text ?? '');
  let from = 0;
  while (from <= s.length) {
    const idx = s.indexOf(token, from);
    if (idx < 0) return false;
    const before = s.slice(Math.max(0, idx - 5), idx);
    if (/(?:放在|放到|搬到|收在|搁在|约在|定在|地点在|安排在|位于|在)[^，。！？,.;；]{0,4}$/.test(before)) return true;
    from = idx + 1;
  }
  return false;
}

function tokenTouchesLocationPhrase(text, token) {
  const s = String(text ?? '');
  const spans = [];
  const re = /(?:放在|放到|搬到|收在|搁在|约在|定在|地点在|安排在|位于|(?<![现正实所存既])在)/g;
  let m;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    let end = Math.min(s.length, start + 5);
    while (end > start && /[，。！？；,.;!?\n]/.test(s[end - 1])) end -= 1;
    spans.push([start, end]);
  }
  if (!spans.length) return false;
  let from = 0;
  while (from <= s.length) {
    const idx = s.indexOf(token, from);
    if (idx < 0) return false;
    const end = idx + token.length;
    for (const [a, b] of spans) {
      if (idx < b && end > a) return true;
    }
    from = idx + 1;
  }
  return false;
}

function bracketBalanced(text) {
  let depth = 0;
  for (const ch of text) {
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function roleFromQuoteName(name) {
  const s = String(name ?? '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (/denia|当前角色/.test(s)) return 'self';
  if (/主人|owner|master/.test(s)) return 'owner';
  return 'other';
}

function parseQuoteBody(raw) {
  const text = String(raw ?? '');
  if (!text.includes('[引用')) return { clean: true, ownText: text.trim(), quoted: null };
  if (!bracketBalanced(text)) return { clean: false, ownText: text.trim(), quoted: null };
  const pieces = [];
  let out = '';
  let i = 0;
  while (i < text.length) {
    const idx = text.indexOf('[引用', i);
    if (idx < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, idx);
    let depth = 0;
    let close = -1;
    for (let j = idx; j < text.length; j += 1) {
      if (text[j] === '[') depth += 1;
      else if (text[j] === ']') {
        depth -= 1;
        if (depth === 0) {
          close = j;
          break;
        }
      }
    }
    if (close < 0) return { clean: false, ownText: text.trim(), quoted: null };
    const inner = text.slice(idx + 1, close);
    const rest = inner.slice('引用'.length);
    const match = /^\s*([^：:]*?)\s*[：:]([\s\S]*)$/.exec(rest);
    if (!match || !match[1].trim() || !match[2].trim()) {
      return { clean: false, ownText: text.trim(), quoted: null };
    }
    pieces.push({ name: match[1].trim(), text: match[2].trim() });
    i = close + 1;
  }
  if (!pieces.length) return { clean: false, ownText: text.trim(), quoted: null };
  if (out.includes('[引用')) return { clean: false, ownText: text.trim(), quoted: null };
  const ownText = out.replace(/\s+/g, ' ').trim();
  const roles = new Set(pieces.map((p) => roleFromQuoteName(p.name)));
  const speaker = roles.size === 1 ? [...roles][0] : 'unknown';
  const quotedText = pieces.map((p) => p.text).join(' ');
  return {
    clean: true,
    ownText,
    quoted: { speaker, name: pieces[0].name, text: quotedText },
  };
}

const QUOTE_ACK_RE = /^(?:(?:好的?|嗯+|哦+|噢+|行|可以的?|收到|明白|知道了|了解|谢谢|辛苦|好吧|行吧|没问题|嗯嗯|哦哦)[呀啊了呢吧，,。.!！\s]*)+$/;
const QUOTE_ACK_LONG_RE = /^(?:好的?|嗯+|哦+|行|可以|收到|明白)[，,。.!！\s]*(?:我)?(?:知道了|明白了|了解了|收到|好的?)[。.!！\s]*$/;
const QUOTE_SPEECH_RE = /(?:说|告诉|交代|提到|讲|发消息|问我|让我|叫我|转告|回复|写道|通知)/;

// An owner's own sentence after a quote is usually their own statement, not a
// repetition of the quoted speaker. Short acknowledgements and relay framing
// ("小贺说……，让我记一下") stay attributed to the quoted content instead.
function isSubstantiveOwnText(ownText, quoted) {
  const s = String(ownText ?? '').trim();
  if (!s) return false;
  if (QUOTE_ACK_RE.test(s) || QUOTE_ACK_LONG_RE.test(s)) return false;
  const name = String(quoted?.name ?? '').trim();
  if (QUOTE_SPEECH_RE.test(s)) {
    if (name && s.includes(name)) return false;
    if (/(?:他|她|对方|那边)/.test(s)) return false;
    if (/(?:让我|叫我|帮忙|帮他|帮她|替他|替她|转告|记一下|别忘了|别记)/.test(s)) return false;
  }
  return true;
}

function normalizeHistoryRecord(record, { ownerQQ = '', timeZone = 'Europe/London' } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const key = normalizeKey(record.conversationKey ?? record.key ?? record.conversation_key);
  if (!key) return null;
  const at = parseTime(record.ts ?? record.time ?? record.at ?? record.timestamp);
  if (!Number.isFinite(at) || at <= 0) return null;
  const rawText = cleanText(record.text ?? record.plain ?? record.content ?? '');
  if (!rawText) return null;
  const isSelf = record.isSelf === true || record.direction === 'out';
  const isOwner = record.isOwner === true;
  const senderId = String(record.senderId ?? record.speakerId ?? record.sender_id ?? '').trim();
  let speaker = 'unknown';
  if (isSelf) speaker = 'self';
  else if (isOwner) speaker = 'owner';
  else if (record.isOwner === false) speaker = senderId ? 'other' : 'unknown';
  else if (senderId) speaker = ownerQQ && senderId === String(ownerQQ) ? 'owner' : 'other';
  const authorSpeaker = speaker; // [M5] author before quote attribution
  let id = record.messageId ?? record.message_id ?? record.id;
  id = id != null ? String(id).trim() : '';
  if (!id) id = `h_${sha1(`${key}\u0000${at}\u0000${rawText}`).slice(0, 24)}`;
  const parsed = parseQuoteBody(rawText);
  let finalSpeaker = speaker;
  let speakerId = senderId;
  let quoted = null;
  let displayText = rawText.trim();
  let searchText = displayText;
  let origin = 'message';
  let quotedPart = null;
  const m5 = { // [M5] normalized author/own text for profile/self indexing
    author: authorSpeaker,
    ownText: parsed.clean ? parsed.ownText : '',
    quoteValid: parsed.clean,
    hasQuote: Boolean(parsed.quoted),
  };
  if (!parsed.clean) {
    finalSpeaker = 'unknown';
    speakerId = '';
  } else if (parsed.quoted) {
    quoted = parsed.quoted;
    if (parsed.ownText && isSubstantiveOwnText(parsed.ownText, parsed.quoted)) {
      // Keep the sender's own sentence attributed to them; the quoted words
      // become a separate part attributed to the quoted speaker.
      displayText = parsed.ownText;
      searchText = parsed.ownText;
      finalSpeaker = speaker;
      origin = 'message';
      quotedPart = {
        text: parsed.quoted.text,
        searchText: parsed.quoted.text,
        speaker: parsed.quoted.speaker || 'unknown',
        speakerId: '',
        origin: 'relay',
      };
    } else {
      displayText = parsed.ownText || parsed.quoted.text;
      searchText = [parsed.ownText, parsed.quoted.text].filter(Boolean).join(' ');
      finalSpeaker = parsed.quoted.speaker || 'unknown';
      origin = 'relay';
    }
  }
  return {
    id,
    key,
    at,
    text: displayText,
    rawText,
    searchText,
    speaker: finalSpeaker,
    speakerId,
    quoted,
    quotedPart,
    origin,
    localDate: localDateString(at, timeZone),
    m5,
  };
}

const RELATIVE_TIME_VALUE = String.raw`(?:(?:大概|大约|差不多|将近|接近|约|快)\s*)?(?:[0-9零一二两三四五六七八九十百千万几半]+|好几)(?:\s*个)?(?:\s*(?:来|多|左右))?\s*(?:年|月|周|星期|天|日|季度|季|小时|分钟)前`;
const TIME_EXPR_RE = new RegExp(`(?:今天早上|今天上午|今天下午|今天晚上|明天早上|明天上午|明天下午|明天晚上|昨天早上|昨天上午|昨天下午|昨天晚上|前天|后天|今天|明天|昨天|今晚|明晚|昨晚|明早|今年|去年|明年|下个月|这个月|上个月|月底|月初|下周[一二三四五六日天]?|上周[一二三四五六日天]?|这周|本周|下周|周[一二三四五六日天]|星期[一二三四五六日天]|上午|下午|中午|早上|晚上|凌晨|傍晚|白天|夜里|周末|平时|刚才|刚刚|最近|之前|以后|现在|后来|最后|原本|原来|本来|${RELATIVE_TIME_VALUE}|前阵子|那阵子|早先|那会儿|前不久|不久前|前几天|这两天|[0-9零一二两三四五六七八九十]+\\s*点(?:半|钟)?|[0-9零一二两三四五六七八九十]+\\s*月\\s*[0-9零一二两三四五六七八九十]+\\s*[号日]|[0-9零一二两三四五六七八九十]+\\s*[号日])`, 'g');
const QUANTITY_EXPR_RE = /[0-9零一二两三四五六七八九十百千万整]+\s*(?:个|次|块|元|天|年|月|日|号|岁|分钟|小时|层|楼|斤|公里|人|只|本|台|张|瓶|包|件|杯|碗|盒|支|把|位|份|点|周|盆|箱|袋|罐|桶|壶|盘|碟|束|朵|棵|双|套|批|堆|串|颗|粒|片|根|条)/g;

const ANCHOR_STOP_TOKENS = new Set([
  '放在', '放到', '搬到', '收在', '搁在', '约在', '定在', '地点', '安排', '安排在',
  '买了', '看了', '说了', '去了', '来了', '一下', '了一', '也没', '一个', '一些', '这个',
  '那个', '我们', '他们', '你们', '自己', '还是', '最后', '后来', '现在', '今天', '明天',
  '昨天', '事情', '东西', '地方', '时候', '这里', '那里', '什么', '怎么', '可以', '应该',
  '我先', '先记', '记过', '过一', '一笔', '我跟', '跟人', '人提', '提过', '我记', '记了',
  '事记', '有件', '件事', '这回', '回听', '听我', '说个', '个准', '准信', '拍板', '更正',
  '打算', '计划', '原本', '当时', '后来', '现在', '先按', '定稿', '新安排',
]);

const ANCHOR_FILLER_CHARS = new Set([
  ...'的了和跟给把被在是有我你他她它这那个吗呢吧啊呀哦嗯啦嘛么就还也都才又再很太更最不会能可让对从到为以于与及或但而且虽因所如若则其此该每各某种件事样怎什哪谁几多少好来去上下里外前后时候现已曾正将请别勿着过一二三四五六七八九十两半几没不要',
]);

function stripTimeExpressions(text) {
  return String(text ?? '').replace(TIME_EXPR_RE, ' ');
}

function stripAnchorNoise(text) {
  return stripTimeExpressions(String(text ?? '').replace(QUANTITY_EXPR_RE, ' '));
}

function extractTimeSig(text) {
  const matches = String(text ?? '').match(TIME_EXPR_RE) || [];
  return matches.map((s) => s.replace(/\s+/g, '')).sort().join('|');
}

function extractQuantitySig(text) {
  const matches = String(text ?? '').match(QUANTITY_EXPR_RE) || [];
  return matches.map((s) => s.replace(/\s+/g, '')).sort().join('|');
}

function extractPlaceSig(text) {
  const matches = [];
  const re = /(?:放在|放到|搬到|收在|搁在|约在|定在|地点在|安排在|位于)([^，。！？；,.;!?\s]{1,14})/g;
  const s = String(text ?? '');
  let m;
  while ((m = re.exec(s))) matches.push(m[1]);
  return matches.join('|');
}

function hasNegation(text) {
  return /(?:不|没|别|取消|算了)/.test(String(text ?? ''));
}

function tokenSetJaccard(a, b) {
  const ua = new Set([...a, ...b]);
  if (!ua.size) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  return shared / ua.size;
}

function longestCommonPrefixLength(a, b) {
  const s = String(a ?? '');
  const t = String(b ?? '');
  const max = Math.min(s.length, t.length);
  let i = 0;
  while (i < max && s[i] === t[i]) i += 1;
  return i;
}

function isGenericAnchorToken(token) {
  if (ANCHOR_STOP_TOKENS.has(token)) return true;
  for (const ch of String(token)) {
    if (!ANCHOR_FILLER_CHARS.has(ch)) return false;
  }
  return true;
}

function focusClause(text) {
  const first = firstSentence(text);
  const clauses = first.split(/[，,：:]/).map((s) => s.trim()).filter(Boolean);
  for (const clause of clauses) {
    const noise = stripAnchorNoise(clause);
    const tokens = meaningfulTokens(noise);
    for (const token of tokens) {
      if (isGenericAnchorToken(token)) continue;
      if (isLocationToken(clause, token) || tokenTouchesLocationPhrase(clause, token)) continue;
      return clause;
    }
  }
  return clauses[0] || first;
}

function tokenOverlapsStopWord(text, token) {
  const s = String(text ?? '');
  let from = 0;
  while (from <= s.length) {
    const idx = s.indexOf(token, from);
    if (idx < 0) return false;
    for (let start = Math.max(0, idx - 4); start <= idx; start += 1) {
      for (let len = 2; len <= 5; len += 1) {
        const end = start + len;
        if (end <= idx || end > s.length) continue;
        if (STOP_WORDS.has(s.slice(start, end))) return true;
      }
    }
    from = idx + 1;
  }
  return false;
}

function hasAdditiveClause(text) {
  return /(?:^|[，。；！？,.;!?])\s*(?:还(?!是)|也|又|另外|顺便)/.test(String(text ?? ''));
}

function bothRequirementLike(a, b) {
  const requirementRe = /(?:^|[，。；：,.;:])(?:[^，。；：,.;:]{0,8})(?:需要|必须|不要|(?<![纪需重主概摘提索想纲])要(?![点求是]))/;
  return requirementRe.test(String(a ?? '')) && requirementRe.test(String(b ?? ''))
    && !/[0-9一二两三四五六七八九十]+\s*(?:点|分|号|日|月|年|天|周|斤|个|元|块|次)/.test(`${a} ${b}`);
}

// ── R3 correction classification ───────────────────────────────────────────
// A later statement replaces an earlier one only when it is an explicit
// revision of the same subject/object and the same aspect (time/place/count/
// object). Forget commands are never corrections. Unclear cases keep both.
const FORGET_COMMAND_RE = /(?:忘掉|忘了吧|忘了那|别记(?!岔|错|混)|不要记|不用记|别再提|不用提|删掉|删了|删除|翻篇)/;

// Explicit statements that something is being changed/corrected. Pure
// similarity or a differing number/date is deliberately not a cue.
const CHANGE_CUE_RE = /(?:改(?:到|成|为|在|去|来|放在|放到|一下|了|过|口|主意|期|约|正|错|掉|换|用|做|叫|借|交|送|给|还|发|寄|带|拿|放|收|留|当|作|吃|喝|看|听|学|练|穿|戴|买|卖|选|约|定|排|挪|搬)|更正|纠正|修改|更改|调整|调换|更换|替换|换成|换到|换为|换在|换个|换作|换用|换掉|换了|换过|换去|挪到|挪在|挪成|挪去|搬到|搬去|移到|移去|调到|调成|调去|推迟|延期|延后|顺延|往后推|推到|延到|提前(?![0-9零一二两三四五六七八九十半几]+\s*(?:天|日|周|星期|小时|分钟|个月|年)(?:再|去|来|到|做|办|确认|准备|买|订|通知)?)|提至|取消|作罢|不要了|不用了|不去了|不来了|不买了|不吃了|不做了|不办了|不参加了|不弄了|不看了|不选了|不去(?:了|啦)|不(?:去|来|买|吃|做|办|用|要|参加|弄|看|选|玩|上课|上班|出门|开始|继续|打算|准备|再|想)[^，。！？；,.;!?]{0,8}了|现在是|现在改|现在定|现在确定|现在按|如今是|目前是|其实是|其实(?:停|放|在|改|换|去|来|买|吃|做|要|不|没|已经|让|叫|选)|实际上|事实上|记错了|说错了|搞错了|弄错了|记混了|说岔了|口误|说反了|写错了|重新定|重新安排|重新约|重定|重约|重新(?:选|订|买|安排)|新安排|新的安排|新说法|新的说法|最?新(?:说法|安排|版本|决定)|更正一下|最后定|最终定|定下来|定成|定为|拍板|定稿|确定下来|现在确定了|还是选|还是按|还是用|还是吃|还是去|还是买|还是定|就按|按这个|就这么|别记岔|先按|选的是|后来(?:定|改|换|决定|是)|最终(?:是|版本|定|改|换|选|拍板)|最后(?:是|定|改|选|还是)|结果是|结果就是|(?:还是|发现|想了想|觉得)[^。！？；]{0,12}更合适|按[^。！？；]{1,40}?(?:办|来)|拿[^，。！？；,.;!?]{1,12}吧)/;

const NOT_IS_CUE_RE = /(?<!是)不是[^。！？；\n]{1,24}?(?:而是|(?<![还于但可])是)|并非[^。！？；\n]{1,24}?(?:而是|(?<![还于但可])是)/;
const DISCOURSE_TIME = new Set([
  '之前', '以前', '以后', '后来', '最后', '原本', '原来', '本来', '当时', '现在', '目前',
  '其实', '最近', '刚才', '刚刚', '平时', '早先', '那阵子', '前阵子', '这几天', '这两天',
  '这会儿', '那会儿', '这次', '上次', '下回', '这回', '一开始', '最终', '说到底',
]);

const PEOPLE_WORDS = [
  '妈妈', '爸爸', '母亲', '父亲', '姐姐', '哥哥', '弟弟', '妹妹', '奶奶', '爷爷',
  '外婆', '外公', '姥姥', '姥爷', '朋友', '同事', '同学', '老师', '老板', '宠物',
  '小猫', '小狗', '大家', '自己',
];
const PEOPLE_WORD_RE = new RegExp(PEOPLE_WORDS.join('|'), 'g');

const GENERIC_ANCHOR_TOKENS = new Set([
  '放在', '放到', '搬到', '搬去', '收在', '搁在', '改到', '改成', '改为', '换成', '换到',
  '现在', '其实', '最后', '最终', '重新', '安排', '确定', '决定', '还是', '就是', '可以',
  '应该', '这个', '那个', '什么', '怎么', '事情', '东西', '地方', '地点', '位置', '时候',
  '一下', '一个', '一些', '一起', '已经', '后来', '之前', '以后', '原来', '本来', '当时',
  '大概', '好像', '可能', '真的', '确实', '比较', '非常', '特别', '觉得', '知道', '记得',
  '告诉', '去了', '来了', '买了', '吃了', '打了', '做了', '用了', '看了', '吃饭', '去吃',
  '去体', '约在', '定在', '搬到', '挪到', '调到', '换成', '改成', '现在是', '其实是',
  '说起', '起来', '想起来', '听说', '听到', '看到', '忙活', '当时', '那会儿', '这会儿',
  '印象', '细节', '具体', '清楚', '样子', '一起', '完成', '做过', '一整天', '有点',
]);
const GENERIC_ANCHOR_CHARS = new Set(
  '的了和跟给把被在是有我你他她它这那个吗呢吧啊呀哦嗯啦嘛么就还也都才又再很太更最不会能可让对从到为以于与及或但而且虽因所如若则其此该每各某种件事样怎什哪谁几多少好来去上下里外前后时候现已曾正将请别勿着过不没要想做买卖吃喝看说拿选用放搬挪推提取送交打洗修约改换调整定选位安排记'.split('')
);

function isTimeValueToken(token) {
  const s = String(token ?? '').trim();
  if (!s || DISCOURSE_TIME.has(s)) return false;
  return /^(?:今天|明天|昨天|后天|前天|今晚|明晚|昨晚|明早|今年|去年|明年|下个月|这个月|上个月|月底|月初|下周|上周|这周|本周|周[一二三四五六日天]|星期[一二三四五六日天]|上午|下午|中午|早上|晚上|凌晨|傍晚|白天|夜里|周末|[0-9零一二两三四五六七八九十]+\s*(?:点|号|日|月|年|周|天)|[0-9零一二两三四五六七八九十]+\s*月\s*[0-9零一二两三四五六七八九十]+\s*[号日])/.test(s);
}

function slotTimeTokens(text) {
  const source = stripVagueTime(String(text ?? ''));
  const out = [];
  for (const m of source.matchAll(new RegExp(TIME_EXPR_RE.source, 'g'))) {
    const raw = m[0];
    const token = raw.replace(/\s+/g, '');
    if (!token || DISCOURSE_TIME.has(token)) continue;
    if (/^[一两二]点$/.test(token)) {
      const before = source.slice(0, m.index);
      if (!/(?:上午|下午|中午|早上|晚上|凌晨|今晚|明晚|昨晚|白天|夜里|周[一二三四五六日天]|星期[一二三四五六日天])\s*$/.test(before)) continue;
    }
    out.push(token);
  }
  return Array.from(new Set(out)).sort();
}

function isTimeLikePhrase(value) {
  const s = String(value ?? '').trim();
  if (!s) return false;
  const tokens = s.match(new RegExp(TIME_EXPR_RE.source, 'g')) || [];
  if (!tokens.length) return false;
  const cleaned = tokens.map((t) => t.replace(/\s+/g, '')).filter((t) => !DISCOURSE_TIME.has(t));
  if (!cleaned.length) return false;
  return cleaned.some((t) => isTimeValueToken(t)) && s.length <= cleaned.reduce((n, t) => n + t.length, 0) + 2;
}

function extractPlaceValues(text) {
  const s = String(text ?? '');
  const out = [];
  const markers = [
    /(?:改放在|改放到|改在|改到|换到|换在|挪到|挪在|挪去|调到|调成|搬到|搬去|移到|移去|放到了?|放到|放在|收在|搁在|约在|定在|安排在|地点在|位于|停在)([^，。！？；,.;!?\s]{1,14})/g,
    /(?:是|在|去|到)([^，。！？；,.;!?\s]{1,12}(?:医院|诊所|药店|学校|公园|广场|商场|超市|饭店|餐厅|火锅店|面馆|咖啡厅|图书馆|办公室|公司|楼|层|室|街|路|号|站|柜|抽屉|桌|床|阳台|窗边|电视柜|鞋柜|架子|纸箱|花架|洗手间|厨房|客厅|卧室|书房))/g,
  ];
  for (const re of markers) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s))) {
      const value = String(m[1] || '').trim();
      if (!value || isTimeLikePhrase(value)) continue;
      out.push(value);
    }
  }
  return out;
}

const VAGUE_TIME_RE = /(?:一年前|两年前|三年前|几年前|很久以前|更早之前|上回|上次|这回|这次|这会儿|那会儿|那阵子|前阵子|早先|当时|后来|最后|原本|原来|本来|平时|最近|刚才|刚刚|之前|以前|以后|一直)/g;

function stripVagueTime(text) {
  return String(text ?? '').replace(VAGUE_TIME_RE, ' ');
}

function stripPlaceValues(text) {
  let s = String(text ?? '');
  for (const value of extractPlaceValues(s)) {
    if (value) s = s.split(value).join(' ');
  }
  return s;
}

function normalizeEntityCapture(raw) {
  let s = String(raw ?? '').replace(/[\s，。！？；：,.;:!?]/g, '');
  s = s.replace(/^(?:带上?|给|帮|替|为|和|跟|陪|把|将|对|向|问|让|叫)/, '');
  s = s.replace(/(?:了|着|过|吧|呢|啊|呀|嘛|的)+$/g, '');
  s = s.replace(/^(?:我的|你的|他的|她的|它的)/, '');
  if (!s) return '';
  if (/^(?:我|自己|本人|我自己|自我)$/.test(s)) return 'self';
  if (/^(?:你|您|你们)$/.test(s)) return 'you';
  return s;
}

function extractEntities(text) {
  const s = String(text ?? '');
  const subjects = new Set();
  const objects = new Set();
  const add = (set, value) => {
    const v = normalizeEntityCapture(value);
    if (v) set.add(v);
  };
  if (/我|自己|本人/.test(s)) add(subjects, 'self');
  if (/你|您/.test(s)) add(subjects, 'you');
  // Named people with common Chinese name prefixes / kin & pet words.
  const nameRe = /(?:小|老|阿)[\p{Script=Han}](?=$|[，。！？；：,.;:!?\s]|的|说|问|答|让|叫|带|去|来|要|想|和|跟|把|给|帮|替|约|买|吃|做|看|打|穿|住|回|在|不|没|已|刚|也|都|还|就|周[一二三四五六日天]|明天|今天|昨天|周末|上午|下午|晚上|中午|一起|自己|家|那边|这边)/gu;
  let m;
  while ((m = nameRe.exec(s))) add(subjects, m[0]);
  PEOPLE_WORD_RE.lastIndex = 0;
  while ((m = PEOPLE_WORD_RE.exec(s))) {
    if (m[0] === '自己') add(subjects, 'self');
    else if (m[0] !== '大家') add(subjects, m[0]);
  }
  const possessiveRe = /(我|你|您|他|她|自己|(?:小|老|阿)[\p{Script=Han}]|妈妈|爸爸|母亲|父亲|姐姐|哥哥|弟弟|妹妹|奶奶|爷爷|外婆|外公|姥姥|姥爷|朋友|同事|同学|老师|老板|宠物|小猫|小狗)的/gu;
  while ((m = possessiveRe.exec(s))) add(subjects, m[1]);
  const markerRes = [
    /(?:带上?)([\p{Script=Han}]{1,5}?)(?=去|来|到|回|看|打|做|买|吃|玩|散步|接|送|出门)/gu,    /(?:给|帮|替|为)([\p{Script=Han}]{1,5}?)(?=买|做|打|洗|喂|送|带|准备|预约|挂|修|剪|取|交|写|画|留|捎|寄|记|收|放)/gu,
    /(?:和|跟|陪)([\p{Script=Han}]{1,5}?)(?=一起|去|来|吃|喝|看|玩|逛|聊|见|买|做|打|散步|爬山|旅游|旅行|打球|开会|吃饭)/gu,
    /把([\p{Script=Han}]{1,8}?)(?=放|收|搁|搬|挪|换|改|留|忘|丢|送|拿|带|借|还|洗|修|买|吃|用|装|挂|摆|存|寄|扔|卖)/gu,
    /(?:对|向|问)([\p{Script=Han}]{1,5}?)(?=说|讲|问|借|要|提|笑|发火|道歉)/gu,
    /让([\p{Script=Han}]{1,4}?)(?=帮|去|来|买|做|交|给|记住|提醒|别|不要)/gu,
  ];
  for (const re of markerRes) {
    re.lastIndex = 0;
    while ((m = re.exec(s))) add(objects, m[1]);
  }
  return { subjects, objects };
}

function entitySetsOverlap(a, b) {
  if (!a.size || !b.size) return true;
  for (const x of a) {
    if (b.has(x)) return true;
    if (x !== 'self' && x !== 'you' && x.length >= 2) {
      for (const y of b) {
        if (y !== 'self' && y !== 'you' && y.length >= 2 && (x.includes(y) || y.includes(x))) return true;
      }
    }
  }
  return false;
}

function hasParticipantConflict(oldText, newText) {
  const a = extractEntities(oldText);
  const b = extractEntities(newText);
  if (/我自己/.test(String(oldText ?? ''))) a.objects.add('self');
  if (/我自己/.test(String(newText ?? ''))) b.objects.add('self');
  if (!entitySetsOverlap(a.subjects, b.subjects)) return true;
  const namedOnly = (set) => new Set([...set].filter((x) => x !== 'self' && x !== 'you'));
  const na = namedOnly(a.subjects);
  const nb = namedOnly(b.subjects);
  if (na.size && nb.size && !entitySetsOverlap(na, nb)) return true;
  if (a.objects.size && b.objects.size && !entitySetsOverlap(a.objects, b.objects)) return true;
  if (a.objects.size && !b.objects.size && !a.subjects.size && b.subjects.size
    && !entitySetsOverlap(a.objects, b.subjects)) return true;
  if (b.objects.size && !a.objects.size && !b.subjects.size && a.subjects.size
    && !entitySetsOverlap(b.objects, a.subjects)) return true;
  return false;
}

function stripParticipantsForAnchor(text, entities) {
  let s = String(text ?? '');
  const words = new Set([...entities.subjects]);
  for (const word of Array.from(words).sort((x, y) => y.length - x.length)) {
    if (!word || word === 'self' || word === 'you' || word.length < 2) continue;
    s = s.split(word).join(' ');
  }
  s = s.replace(/我自己|自己|本人|我们|你们|他们|她们|大家/g, ' ');
  s = s.replace(/(?:小|老|阿)[\p{Script=Han}]/gu, ' ');
  s = s.replace(PEOPLE_WORD_RE, ' ');
  return s;
}

const CUE_STRIP_WORDS = [
  '改放在', '改放到', '更正一下', '补充一下', '新的安排', '新说法', '新安排',
  '改在', '改到', '改成', '改为', '改一下', '改主意', '改期', '改约', '改了', '改过',
  '换到', '换成', '换为', '换在', '换个', '换作', '换掉', '换了', '换过', '挪到', '挪在', '挪成', '搬到',
  '搬去', '移到', '调到', '调成', '调去', '推迟', '延期', '延后', '顺延', '提前', '提早',
  '取消', '作罢', '现在确定', '现在改', '现在定', '现在按', '现在是', '如今是', '目前是',
  '其实是', '实际上', '事实上', '记错了', '说错了', '搞错了', '弄错了', '记混了', '说岔了',
  '口误', '说反了', '写错了', '重新安排', '重新定', '重新约', '重定', '重约', '重新',
  '最后定', '最终定', '定下来', '定成', '定为', '定了', '拍板', '定稿', '确定下来',
  '还是选', '还是按', '还是用', '还是吃', '还是去', '还是买', '还是定',
  '想了想', '就按', '按这个', '就这么', '别记岔', '先按', '选的是',
  '选了', '后来定', '后来改', '后来换', '后来发现', '后来决定', '后来是', '最终', '最后',
  '结果是', '结果就是', '更合适', '现在', '其实', '更正', '纠正', '修改', '更改', '调整',
  '更换', '替换', '确定', '决定', '安排', '重新', '还是', '不是', '而是', '并非', '算了',
  '拿', '吧',
].sort((a, b) => b.length - a.length);

function stripCueWords(text) {
  let s = String(text ?? '');
  for (const word of CUE_STRIP_WORDS) {
    if (s.includes(word)) s = s.split(word).join(' ');
  }
  return s;
}

function anchorUnits(text, entities) {
  let s = stripParticipantsForAnchor(text, entities);
  s = stripPlaceValues(stripVagueTime(stripTimeExpressions(s)).replace(QUANTITY_EXPR_RE, ' '));
  s = stripCueWords(s);
  s = s.replace(/[把被将让给跟和带陪在是到放搬挪推提取送交打约我你您他她它]/g, ' ');
  s = s.replace(/[的了着过地得之等啊呀呢吧吗哦嗯啦嘛么]/g, ' ');
  const units = new Set();
  for (const token of meaningfulTokens(s)) {
    if (GENERIC_ANCHOR_TOKENS.has(token)) continue;
    if (/^[0-9]+$/.test(token)) continue;
    units.add(token);
  }
  for (const ch of s) {
    if (!/\p{Script=Han}/u.test(ch)) continue;
    if (GENERIC_ANCHOR_CHARS.has(ch)) continue;
    units.add(ch);
  }
  return units;
}

function intersectionSize(a, b) {
  let n = 0;
  for (const x of a) if (b.has(x)) n += 1;
  return n;
}

function normalizedComparable(text) {
  let s = String(text ?? '');
  s = stripPlaceValues(stripVagueTime(stripTimeExpressions(s)).replace(QUANTITY_EXPR_RE, ' '));
  s = stripCueWords(s);
  return s.replace(/[\s，。！？；：、,.!?:;]/g, '');
}

function lookLikeForgetCommand(text) {
  return FORGET_COMMAND_RE.test(String(text ?? ''));
}

// ── R4 hard correction rule ─────────────────────────────────────────────────
// No explicit change wording means no correction, ever. For a cue found in a
// subclause, only the text before that cue is the thing being changed: if it
// contains any substantive word the old sentence lacks, it is another thing.
// Empty/pronoun-only subjects are accepted only for an immediate same-day
// follow-up (or an explicit meta-correction such as 更正一下).

function clauseStartAt(text, index) {
  const s = String(text ?? '');
  let i = Math.max(0, Math.min(s.length, Number(index) || 0));
  while (i > 0 && !'，,：:。！？!?；;\n'.includes(s[i - 1])) i -= 1;
  return i;
}

function clauseEndAt(text, index) {
  const s = String(text ?? '');
  let i = Math.max(0, Math.min(s.length, Number(index) || 0));
  while (i < s.length && !'，,：:。！？!?；;\n'.includes(s[i])) i += 1;
  return i;
}

function sentenceStartAt(text, index) {
  const s = String(text ?? '');
  let i = Math.max(0, Math.min(s.length, Number(index) || 0));
  while (i > 0 && !'。！？!?；;\n'.includes(s[i - 1])) i -= 1;
  return i;
}

function findChangeCueCandidates(text) {
  const s = String(text ?? '');
  const out = [];
  const push = (index, end, kind = 'change') => {
    if (!Number.isFinite(index) || index < 0) return;
    out.push({ index, end: end ?? index, kind });
  };
  let re = new RegExp(CHANGE_CUE_RE.source, 'g');
  let m;
  while ((m = re.exec(s))) {
    push(m.index, m.index + m[0].length, 'change');
    if (m[0].length === 0) re.lastIndex += 1;
  }
  re = new RegExp(NOT_IS_CUE_RE.source, 'g');
  while ((m = re.exec(s))) {
    push(m.index, m.index + m[0].length, 'not-is');
    if (m[0].length === 0) re.lastIndex += 1;
  }
  if (/(?:想了想|考虑过|考虑了一下|比较过|比较了一下|权衡)/.test(s)) {
    re = /还是/g;
    while ((m = re.exec(s))) push(m.index, m.index + m[0].length, 'deliberated-still');
  }
  if (/(?:最后|最终|讨论完|商量完|比较完|讨论后|商量后)/.test(s)) {
    re = /选(?:了|的是)/g;
    while ((m = re.exec(s))) push(m.index, m.index + m[0].length, 'selected');
  }
  const seen = new Set();
  return out
    .sort((a, b) => (a.index - b.index) || (b.end - a.end))
    .filter((cue) => {
      const key = `${cue.index}:${cue.end}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function meaningfulContentTokens(before) {
  let s = stripCueWords(String(before ?? ''));
  s = s.replace(/(?:现在|目前|如今|其实|实际上|事实上|最后|最终|后来|原本|原来|本来|当时|刚才|刚刚|最近|平时|早先|那阵子|前阵子|这会儿|那会儿|这次|上次|下回|这回|一开始|说到底|反正|重新|还是|就是|一下|这个|那个|这些|那些|这边|那边|关于|对于|按照|根据|讨论完|商量完|比较完|事情|东西|地方|时候|回事|原因|样子|意思|这件事|那件事)/g, ' ');
  s = s.replace(/[我你您他她它们咱们自己大家本人别人这那哪谁什么怎么]/g, ' ');
  s = s.replace(/[的了和跟给把被在是有吗呢吧啊呀哦嗯啦嘛么就还也都才又再很太更最不会能可让对从到为以于与及或但而且虽因所如若则其此该每各件事来去]/g, ' ');
  const out = [];
  for (const token of meaningfulTokens(s)) {
    if (DISCOURSE_TIME.has(token)) continue;
    if (/^(?:这个|那个|这些|那些|什么|怎么|怎样|事情|东西|地方|时候|一下|一个|一些|可以|应该|还是|就是)$/.test(token)) continue;
    out.push(token);
  }
  return out;
}

function beforeExtraContentToken(before, oldText) {
  const oldStr = String(oldText ?? '');
  const oldCompact = oldStr
    .replace(/[，,。！？；;：:、\s"'“”‘’（）()【】\[\]]/g, '')
    .replace(/[我你您他她它们咱们自己大家本人别人这那哪谁什么怎么]/g, '')
    .replace(/[的了和跟给把被在是有吗呢吧啊呀哦嗯啦嘛么就还也都才又再很太更最不会能可让对从到为以于与及或但而且虽因所如若则其此该每各件事]/g, '');
  const oldChars = new Set([...oldCompact]);
  for (const token of meaningfulContentTokens(before)) {
    if (oldStr.includes(token) || oldCompact.includes(token)) continue;
    const chars = [...token].filter((ch) => /\p{Script=Han}/u.test(ch) || /[a-zA-Z0-9]/.test(ch));
    if (chars.length && chars.every((ch) => oldChars.has(ch))) continue;
    return token;
  }
  return '';
}

function isOnlyPronounOrFunction(before) {
  let s = String(before ?? '').replace(/\s+/g, '');
  if (!s) return true;
  s = s.replace(/(?:其实|实际上|事实上|最后|最终|后来|原本|原来|本来|当时|刚才|刚刚|最近|平时|早先|那阵子|前阵子|这会儿|那会儿|这次|上次|下回|这回|一开始|说到底|反正|重新|还是|就是|一下|这个|那个|这些|那些|这边|那边|关于|对于|按照|根据|想了想|考虑过|考虑了一下|比较过|比较了一下|讨论完|商量完|比较完|事情|东西|地方|时候|件事)/g, '');
  s = s.replace(/[我你您他她它们咱们自己大家本人别人这那哪谁什么怎么]/g, '');
  s = s.replace(/[的了和跟给把被在是有吗呢吧啊呀哦嗯啦嘛么就还也都才又再很太更最不会能可让对从到为以于与及或但而且虽因所如若则其此该每各件事]/g, '');
  return s.length === 0;
}

function sharedSubstantiveToken(oldText, newText) {
  const clean = (value) => String(value ?? '')
    .replace(TIME_EXPR_RE, ' ')
    .replace(/[我你您他她它们咱们自己大家本人别人这那哪谁什么怎么了的和跟给把被在是有吗呢吧啊呀哦嗯啦嘛么就还也都才又再很太更最不会能可让对从到为以于与及或但而且虽因所如若则其此该每各]/g, '')
    .replace(/\s+/g, '');
  const a = clean(oldText);
  const b = clean(newText);
  if (a.length < 2 || b.length < 2) return false;
  for (let i = 0; i < a.length - 1; i += 1) {
    const gram = a.slice(i, i + 2);
    if (b.includes(gram)) return true;
  }
  return false;
}

function aspectCompatible(oldText, newText) {
  const oldTime = slotTimeTokens(oldText).length > 0;
  const newTime = slotTimeTokens(newText).length > 0;
  const oldPlace = extractPlaceValues(oldText).length > 0;
  const newPlace = extractPlaceValues(newText).length > 0;
  // A time-only change and a place-only change are different aspects.
  if (oldTime && !newTime && newPlace && !oldPlace) return false;
  if (oldPlace && !newPlace && newTime && !oldTime) return false;
  return true;
}

// 真实聊天里最常见的误标：普通的“不是 A，是 B”，和聊干活时的“修改、换个、改一下”。
// 前者要求被否定的 A 就是旧句说的内容；后者要求共享的词不止一个，或给出了不同的时间、地点、数量。
const LOOSE_WORK_CUE_RE = /^(?:修改|更改|调整|调换|更换|替换|改一下|改了|改过|改掉|改用|换个|换了|换过|换掉|换用|就按|先按|就这么|定下来|拍板)$/;

function cueTouchesOldFact(cue, cueText, oldFirst, cueClause, shared) {
  if (cue.kind === 'not-is') {
    const denied = /^(?:不是|并非)([\s\S]*?)(?:而是|是)$/.exec(cueText)?.[1] ?? '';
    const deniedTokens = subjectTokens(denied, {});
    return shared.some((token) => deniedTokens.has(token));
  }
  if (!LOOSE_WORK_CUE_RE.test(cueText)) return true;
  if (shared.length >= 2) return true;
  const oldTypes = aspectTypes(oldFirst);
  return [...aspectTypes(cueClause)].some((type) => oldTypes.has(type) && hasDifferentAspectValue(oldFirst, cueClause, type));
}

function correctionStrength(oldText, newText, gapMs, options = {}) {
  if (lookLikeForgetCommand(newText)) return 0;
  const oldStr = String(oldText ?? '');
  const newStr = String(newText ?? '');
  if (!oldStr.trim() || !newStr.trim()) return 0;
  const cues = findChangeCueCandidates(newStr);
  if (!cues.length) return 0;
  const gap = Number(gapMs);
  const withinTenMinutes = Number.isFinite(gap) && gap >= 0 && gap <= 10 * 60 * 1000;
  const subjectOptions = {
    dfOf: typeof options?.dfOf === 'function' ? options.dfOf : undefined,
    rareLimit: Number(options?.rareLimit) || 0,
  };
  const sharedCache = new Map();
  const oldFirst = firstSentencePart(oldStr);
  const sharedForScope = (scope) => {
    if (sharedCache.has(scope)) return sharedCache.get(scope);
    const shared = sharedSubjectTokens(oldFirst, scope, subjectOptions);
    sharedCache.set(scope, shared);
    return shared;
  };
  let best = 0;
  for (const cue of cues) {
    // If the old sentence already contains the same cue wording in the same
    // local phrase, this is a repeated description, not a new correction.
    const context = newStr.slice(Math.max(0, cue.index - 3), Math.min(newStr.length, cue.end + 3));
    if (context.length > 4 && oldStr.includes(context)) continue;
    const cueText = newStr.slice(cue.index, cue.end);
    const metaCue = /(?:更正|纠正|记错|说错|搞错|弄错|记混|说岔|口误|说反|写错)/.test(cueText);
    const cancelCue = /^(?:不|没|别|取消|作罢|算了)/.test(cueText)
      || /不(?:去|来|买|吃|做|办|参加|弄|看|选|玩|上课|上班|出门|开始|继续)|取消|作罢|作废/.test(cueText);
    const starts = [clauseStartAt(newStr, cue.index), sentenceStartAt(newStr, cue.index)];
    const seenStarts = new Set();
    const cueClauseStart = clauseStartAt(newStr, cue.index);
    const cueClauseEnd = clauseEndAt(newStr, Math.max(cue.end, cue.index));
    const cueClause = newStr.slice(cueClauseStart, cueClauseEnd);
    const cueClauseSubjects = subjectTokens(newStr.slice(cueClauseStart, cue.index), {});
    for (const start of starts) {
      if (seenStarts.has(start)) continue;
      seenStarts.add(start);
      const before = newStr.slice(start, cue.index);
      if (!metaCue && beforeExtraContentToken(before, oldStr)) continue;
      const sharedAll = sharedForScope(newStr.slice(start, cueClauseEnd));
      const sharedSet = new Set(sharedAll);
      const beforeSubjects = subjectTokens(before, {});
      const sharedBefore = [...beforeSubjects].filter((token) => sharedSet.has(token));
      const beforeNonEmpty = String(before).trim().length > 0;
      if (sharedAll.length && (sharedBefore.length || beforeNonEmpty || cancelCue || metaCue)) {
        if (!aspectCompatible(oldStr, newStr)) continue;
        if (!cueTouchesOldFact(cue, cueText, oldFirst, cueClause, sharedAll)) continue;
        best = Math.max(best, sharedBefore.length ? 3 : 2);
        continue;
      }
      // Elliptical follow-up: the clause before the change cue names no new
      // subject; accept only an immediate same-speaker follow-up that changes
      // the same content type (time/place/quantity) with a concrete new value.
      if (cueClauseSubjects.size) continue;
      if (!options?.immediate || !withinTenMinutes) continue;
      if (!aspectCompatible(oldFirst, cueClause)) continue;
      const newTypes = aspectTypes(cueClause);
      if (!newTypes.size) continue;
      const oldTypes = aspectTypes(oldFirst);
      let sameTypeChanged = true;
      for (const type of newTypes) {
        if (!oldTypes.has(type)) { sameTypeChanged = false; break; }
        if (!hasDifferentAspectValue(oldFirst, cueClause, type)) { sameTypeChanged = false; break; }
      }
      if (!sameTypeChanged) continue;
      best = Math.max(best, 2);
    }
  }
  return best;
}

function classifyCorrection(oldText, newText, gapMs, options = {}) {
  return correctionStrength(oldText, newText, gapMs, options) > 0;
}

export class MemoryStore {
  constructor(options = {}) {
    const opts = typeof options === 'string' ? { dbPath: options } : (options || {});
    this.options = {
      dbPath: opts.dbPath || opts.path || ':memory:',
      historyFile: String(opts.historyFile || opts.history || ''),
      ownerQQ: opts.ownerQQ != null ? String(opts.ownerQQ).trim() : '',
      timeZone: typeof opts.timeZone === 'string' && opts.timeZone.trim() ? opts.timeZone.trim() : 'Europe/London',
      log: typeof opts.log === 'function' ? opts.log : null,
      stateDir: typeof opts.stateDir === 'string' ? opts.stateDir : '', // M4
      sealedFile: typeof opts.sealedFile === 'string' ? opts.sealedFile : '', // M4
    };
    this.dbPath = this.options.dbPath;
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.db.exec('PRAGMA synchronous = NORMAL');
      if (this.dbPath !== ':memory:') {
        try { this.db.exec('PRAGMA journal_mode = WAL'); } catch {}
      }
      this.db.exec('PRAGMA foreign_keys = ON');
      this._initSchema();
      this._prepare();
      this._loadState();
      // M4: the separate sealed/forgotten list is mirrored in meta as existence + count.
      try { syncSealedMetaForDb(this.db, { ...opts, dbPath: this.dbPath, historyFile: this.options.historyFile, ownerQQ: this.options.ownerQQ }); } catch {}
    } catch (error) {
      try { this.db.close(); } catch {}
      throw error;
    }
    this.txOpen = false;
    this.explicitTx = 0;
    this.recent = new Map();
    this.dfCache = new Map();
    this.anchorByKey = new Map();
    this.eventCountDirty = false;
    this.lastAtDirty = false;
    this._capIndexDelta = 0; // M4b batched index accounting
    this._capRecallableDelta = 0; // M4b batched recallable accounting
    this._closed = false;
    this.m5Revision = 0; // [M5]
    try { // [M5] warm normalization/date formatting outside the first chat sync window
      normalizeHistoryRecord({ conversationKey: 'private:0', ts: 1, text: 'warm', messageId: 'warm', isOwner: true, senderId: this.options.ownerQQ }, { ownerQQ: this.options.ownerQQ, timeZone: this.options.timeZone });
      localDateString(1, this.options.timeZone);
    } catch {}
  }

  _ensureKeyIndex(key) {
    const existing = this.anchorByKey.get(key);
    if (existing?.loaded) return existing;
    const entry = { loaded: true, events: new Map(), byToken: new Map() };
    this.anchorByKey.set(key, entry);
    try {
      const eventRows = this.db.prepare(
        "SELECT id, gist, last_at, speaker, speaker_id, status FROM events WHERE conversation_key = ? AND status = 'active'"
      ).all(key);
      for (const row of eventRows) {
        entry.events.set(String(row.id), {
          id: String(row.id),
          gist: String(row.gist ?? ''),
          lastAt: Number(row.last_at) || 0,
          speaker: String(row.speaker || 'unknown'),
          speakerId: String(row.speaker_id || ''),
          status: String(row.status || 'active'),
        });
      }
      if (entry.events.size) {
        const tokenRows = this.db.prepare(
          'SELECT event_id, token FROM event_tokens WHERE conversation_key = ?'
        ).all(key);
        for (const row of tokenRows) {
          const eventId = String(row.event_id);
          if (!entry.events.has(eventId)) continue;
          const token = String(row.token);
          let set = entry.byToken.get(token);
          if (!set) {
            set = new Set();
            entry.byToken.set(token, set);
          }
          set.add(eventId);
        }
      }
    } catch {}
    return entry;
  }

  _indexAddEvent(key, eventId, info, tokens) {
    const entry = this.anchorByKey.get(key);
    if (!entry?.loaded) return;
    entry.events.set(eventId, { ...info, id: eventId, status: info.status || 'active' });
    for (const token of tokens) {
      let set = entry.byToken.get(token);
      if (!set) {
        set = new Set();
        entry.byToken.set(token, set);
      }
      set.add(eventId);
    }
  }

  _indexUpdateEvent(key, eventId, { gist, lastAt, newTokens }) {
    const entry = this.anchorByKey.get(key);
    if (!entry?.loaded) return;
    const info = entry.events.get(eventId);
    if (info) {
      if (gist !== undefined) info.gist = gist;
      if (lastAt !== undefined) info.lastAt = lastAt;
    }
    if (Array.isArray(newTokens)) {
      for (const token of newTokens) {
        let set = entry.byToken.get(token);
        if (!set) {
          set = new Set();
          entry.byToken.set(token, set);
        }
        set.add(eventId);
      }
    }
  }

  _indexSetStatus(key, eventId, status) {
    const entry = this.anchorByKey.get(key);
    if (!entry?.loaded) return;
    const info = entry.events.get(eventId);
    if (info) info.status = status;
  }

  _initSchema() {
    this.db.exec(SCHEMA_SQL);
    // M2-R4: mentions gained event_id in its primary key for split quoted parts.
    this._migrateMentionSchema();
    ensureProfileSchema(this.db); // [M5]
    ensureSelfSchema(this.db); // [M5]
    ensureCapacitySchema(this.db, { historyFile: this.options.historyFile, timeZone: this.options.timeZone }); // M4b
    const insertMeta = this.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)');
    insertMeta.run('schema_version', String(SCHEMA_VERSION));
    // M3-R2: add open_candidate to old stores, backfill it, and make the whole
    // upgrade resumable if the process stops midway.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const eventColumns = this.db.prepare('PRAGMA table_info(events)').all().map((row) => String(row.name));
      if (!eventColumns.includes('open_candidate')) {
        // M3-R2: migrate stores created before open-item candidate marking
        this.db.exec('ALTER TABLE events ADD COLUMN open_candidate INTEGER NOT NULL DEFAULT 0');
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_events_open_candidate ON events(conversation_key, open_candidate, last_at)'); // M3-R2
      const candidateVersion = this.db.prepare("SELECT value FROM meta WHERE key = 'open_candidate_version'").get();
      if (String(candidateVersion?.value ?? '') !== '2') {
        const updateCandidate = this.db.prepare('UPDATE events SET open_candidate = ? WHERE id = ?');
        const existing = this.db.prepare('SELECT id, gist, speaker, status FROM events').all();
        for (const row of existing) {
          const active = String(row.status || 'active') === 'active';
          const speaker = String(row.speaker || 'unknown');
          const candidate = active && speaker !== 'self' && speaker !== 'unknown' && couldBeOpenItem(row.gist) ? 1 : 0;
          updateCandidate.run(candidate, String(row.id));
        }
        this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('open_candidate_version', '2');
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    insertMeta.run('raw_offset', '0');
    insertMeta.run('head_len', '0');
    insertMeta.run('head_hash', sha1(Buffer.alloc(0)));
    insertMeta.run('event_count', '0');
    insertMeta.run('malformed', '0');
    insertMeta.run('built', '0');
    insertMeta.run('last_at', '0');
    insertMeta.run('open_rev', '0');
    if (this.options.ownerQQ) insertMeta.run('owner_key', `private:${this.options.ownerQQ}`);
  }

  _migrateMentionSchema() {
    let cols = [];
    try { cols = this.db.prepare('PRAGMA table_info(mentions)').all(); } catch { return; }
    const pk = cols.filter((c) => Number(c.pk) > 0).map((c) => String(c.name));
    let hasBackup = false;
    try {
      hasBackup = Boolean(this.db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'mentions_old_r3'").get());
    } catch {}
    let needsRebuild = cols.length > 0 && !pk.includes('event_id');
    if (!needsRebuild && !hasBackup) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (hasBackup && needsRebuild) {
        // A previous interrupted upgrade left both an old primary table and a
        // backup. Keep the backup as the source and replace the old table.
        this.db.exec('DROP TABLE mentions');
        needsRebuild = false;
      }
      if (needsRebuild) {
        this.db.exec('DROP INDEX IF EXISTS idx_mentions_event');
        this.db.exec('DROP INDEX IF EXISTS idx_mentions_message');
        this.db.exec('ALTER TABLE mentions RENAME TO mentions_old_r3');
        hasBackup = true;
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS mentions (
          event_id TEXT NOT NULL,
          conversation_key TEXT NOT NULL,
          message_id TEXT NOT NULL,
          at INTEGER NOT NULL,
          speaker TEXT NOT NULL,
          local_date TEXT NOT NULL,
          speaker_id TEXT NOT NULL DEFAULT '',
          origin TEXT NOT NULL DEFAULT 'message',
          PRIMARY KEY(conversation_key, message_id, event_id)
        );
      `);
      if (hasBackup) {
        this.db.exec(`
          INSERT OR IGNORE INTO mentions(event_id, conversation_key, message_id, at, speaker, local_date, speaker_id, origin)
            SELECT event_id, conversation_key, message_id, at, speaker, local_date, speaker_id, origin FROM mentions_old_r3;
          DROP TABLE mentions_old_r3;
        `);
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_mentions_event ON mentions(event_id)');
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_mentions_message ON mentions(conversation_key, message_id)');
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  _prepare() {
    this.st = {
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)'),
      bumpOpenRev: this.db.prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'open_rev'"), // M3-R2
      clearOpenCandidate: this.db.prepare('UPDATE events SET open_candidate = 0 WHERE id = ? AND open_candidate != 0'), // M3-R2
      insertEvent: this.db.prepare(
        `INSERT INTO events(id, conversation_key, first_at, last_at, gist, kind, status, speaker, speaker_id, pinned, replaced_by, summary_message_id, origin, open_candidate)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, 0, NULL, ?, ?, ?)`
      ),
      updateEventTime: this.db.prepare(
        'UPDATE events SET first_at = ?, last_at = ?, gist = ?, open_candidate = ?, summary_message_id = ?, origin = ?, reminder_only = 0 WHERE id = ?'
      ),
      insertMention: this.db.prepare(
        'INSERT OR IGNORE INTO mentions(event_id, conversation_key, message_id, at, speaker, local_date, speaker_id, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ),
      insertEventToken: this.db.prepare('INSERT OR IGNORE INTO event_tokens(conversation_key, token, event_id) VALUES (?, ?, ?)'),
      getEvent: this.db.prepare('SELECT * FROM events WHERE id = ?'),
      findMention: this.db.prepare('SELECT event_id FROM mentions WHERE conversation_key = ? AND message_id = ? ORDER BY rowid ASC LIMIT 1'),
      findRecentSpeakerEvents: this.db.prepare(
        `SELECT id, gist, last_at, speaker_id, status FROM events
         WHERE conversation_key = ? AND speaker = ? AND status = 'active' AND last_at < ? AND last_at >= ?
         ORDER BY last_at DESC LIMIT 800`
      ),
      insertMark: this.db.prepare(
        `INSERT OR IGNORE INTO marks(kind, conversation_key, message_id, at, source, event_id, replaced_by, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      updatePinned: this.db.prepare('UPDATE events SET pinned = 1 WHERE id = ?'),
      updateStatus: this.db.prepare('UPDATE events SET status = ? WHERE id = ?'),
      updateCorrected: this.db.prepare("UPDATE events SET status = 'corrected', replaced_by = ? WHERE id = ?"),
      countTokenDf: this.db.prepare('SELECT COUNT(*) AS c FROM event_tokens WHERE token = ?'),
      getMarksForMessage: this.db.prepare(
        'SELECT kind, event_id, replaced_by FROM marks WHERE conversation_key = ? AND message_id = ? ORDER BY at ASC, kind ASC'
      ),
    };
  }

  _loadState() {
    this.eventCount = Number(this._getMeta('event_count')) || 0;
    if (!this.eventCount) {
      try {
        const any = this.db.prepare('SELECT 1 AS x FROM events LIMIT 1').get();
        if (any) this.eventCount = Number(this.db.prepare('SELECT COUNT(*) AS c FROM events').get()?.c) || 0;
      } catch {}
    }
    this.lastAt = Number(this._getMeta('last_at')) || 0;
    if (!this.lastAt) {
      try {
        this.lastAt = Number(this.db.prepare('SELECT MAX(last_at) AS m FROM events').get()?.m) || 0;
      } catch {
        this.lastAt = 0;
      }
    }
    this.ownerKey = String(this.options.ownerQQ ? `private:${this.options.ownerQQ}` : (this._getMeta('owner_key') || ''));
    if (!this.ownerKey) {
      try {
        const row = this.db.prepare("SELECT conversation_key FROM mentions WHERE speaker = 'owner' AND conversation_key LIKE 'private:%' ORDER BY at ASC LIMIT 1").get();
        if (row?.conversation_key) this.ownerKey = String(row.conversation_key);
      } catch {}
    }
  }

  _getMeta(key) {
    try {
      return this.st?.getMeta?.get(String(key))?.value ?? null;
    } catch {
      return null;
    }
  }

  _setMeta(key, value) {
    this.st.setMeta.run(String(key), String(value));
  }

  _ensureOpen() {
    if (this._closed) throw new Error('memory store closed');
  }

  _persistDirty() {
    if (this.eventCountDirty) {
      this._setMeta('event_count', String(this.eventCount));
      this.eventCountDirty = false;
    }
    if (this.lastAtDirty) {
      this._setMeta('last_at', String(this.lastAt || 0));
      this.lastAtDirty = false;
    }
    if (this._capIndexDelta) {
      const delta = this._capIndexDelta;
      this._capIndexDelta = 0;
      addCapacityIndexBytes(this.db, delta); // M4b: one index update per transaction
    }
    if (this._capRecallableDelta) {
      const delta = this._capRecallableDelta;
      this._capRecallableDelta = 0;
      addCapacityBytes(this.db, 'recallable', delta); // M4b: one recallable update per transaction
    }
  }

  flush() {
    if (this._closed) return;
    if (this.txOpen && this.explicitTx === 0) {
      this._persistDirty();
      this.db.exec('COMMIT');
      this.txOpen = false;
    }
  }

  _rollbackOpen() {
    if (this.txOpen) {
      try { this.db.exec('ROLLBACK'); } catch {}
      this.txOpen = false;
    }
    try {
      this.eventCount = Number(this._getMeta('event_count')) || 0;
    } catch {}
    this.eventCountDirty = false;
    this.lastAtDirty = false;
    this._capIndexDelta = 0; // M4b rolled back with the transaction
    this._capRecallableDelta = 0;
    this.recent.clear();
    this.dfCache = new Map();
  }

  _withTransaction(fn) {
    if (this.txOpen) throw new Error('nested transaction');
    this.explicitTx += 1;
    this.db.exec('BEGIN IMMEDIATE');
    this.txOpen = true;
    try {
      const result = fn();
      this._persistDirty();
      this.explicitTx -= 1;
      this.db.exec('COMMIT');
      this.txOpen = false;
      return result;
    } catch (error) {
      this.explicitTx = Math.max(0, this.explicitTx - 1);
      this._rollbackOpen();
      throw error;
    }
  }

  _insertEventTokens(key, eventId, tokens) {
    const list = Array.isArray(tokens) ? tokens : [...tokens];
    if (!list.length) return;
    const keyBytes = Buffer.byteLength(String(key), 'utf8');
    const eventBytes = Buffer.byteLength(String(eventId), 'utf8');
    for (const token of list) {
      const info = this.st.insertEventToken.run(key, token, eventId);
      if (Number(info?.changes) > 0) {
        this._capIndexDelta += keyBytes + eventBytes + Buffer.byteLength(String(token), 'utf8'); // M4b
      }
      this._noteTokenAdded(token);
    }
  }

  _recentFor(key, aroundAt) {
    let bucket = this.recent.get(key);
    if (bucket) return bucket;
    bucket = { events: new Map(), posting: new Map() };
    this.recent.set(key, bucket);
    const minAt = Number(aroundAt) - CLUSTER_WINDOW_MS;
    const maxAt = Number(aroundAt) + CLUSTER_WINDOW_MS;
    try {
      const rows = this.db.prepare(
        `SELECT id, speaker, speaker_id, last_at, status FROM events
         WHERE conversation_key = ? AND last_at >= ? AND last_at <= ? AND status = 'active'
         ORDER BY last_at DESC LIMIT 500`
      ).all(key, minAt, maxAt);
      const ids = rows.map((r) => String(r.id));
      const tokensById = new Map();
      for (let i = 0; i < ids.length; i += 300) {
        const chunk = ids.slice(i, i + 300);
        const ph = chunk.map(() => '?').join(', ');
        for (const row of this.db.prepare(`SELECT event_id, token FROM event_tokens WHERE event_id IN (${ph})`).all(...chunk)) {
          const id = String(row.event_id);
          if (!tokensById.has(id)) tokensById.set(id, []);
          tokensById.get(id).push(row.token);
        }
      }
      for (const row of rows) {
        const id = String(row.id);
        this._recentAdd(bucket, {
          id,
          speaker: String(row.speaker || 'unknown'),
          speakerId: String(row.speaker_id || ''),
          lastAt: Number(row.last_at) || 0,
          status: String(row.status || 'active'),
          tokens: new Set(tokensById.get(id) || []),
        });
      }
    } catch {}
    return bucket;
  }

  _recentAdd(bucket, entry) {
    const old = bucket.events.get(entry.id);
    if (old) {
      for (const token of old.tokens) {
        const set = bucket.posting.get(token);
        if (set) {
          set.delete(entry.id);
          if (!set.size) bucket.posting.delete(token);
        }
      }
    }
    bucket.events.set(entry.id, entry);
    for (const token of entry.tokens) {
      if (!bucket.posting.has(token)) bucket.posting.set(token, new Set());
      bucket.posting.get(token).add(entry.id);
    }
  }

  _recentRemove(bucket, id) {
    const old = bucket.events.get(id);
    if (!old) return;
    for (const token of old.tokens) {
      const set = bucket.posting.get(token);
      if (set) {
        set.delete(id);
        if (!set.size) bucket.posting.delete(token);
      }
    }
    bucket.events.delete(id);
  }

  _pruneRecent(bucket, nowAt) {
    if (bucket.events.size <= 500) return;
    const cutoff = Number(nowAt) - CLUSTER_WINDOW_MS;
    for (const [id, ev] of bucket.events) {
      if (ev.lastAt < cutoff) this._recentRemove(bucket, id);
    }
  }

  _findClusterEvent(key, speaker, speakerId, at, tokens, excludeIds = null) {
    const bucket = this._recentFor(key, at);
    this._pruneRecent(bucket, at);
    const candidates = new Set();
    for (const token of tokens) {
      const set = bucket.posting.get(token);
      if (set) for (const id of set) candidates.add(id);
    }
    let best = null;
    for (const id of candidates) {
      if (excludeIds?.has(id)) continue;
      const ev = bucket.events.get(id);
      if (!ev || ev.status !== 'active' || ev.speaker !== speaker) continue;
      if (speakerId && ev.speakerId && speakerId !== ev.speakerId) continue;
      const gap = Math.abs(at - ev.lastAt);
      if (gap > CLUSTER_WINDOW_MS) continue;
      const oldTokens = ev.tokens;
      let shared = 0;
      for (const token of tokens) if (oldTokens.has(token)) shared += 1;
      const minSize = Math.min(tokens.size, oldTokens.size);
      const maxSize = Math.max(tokens.size, oldTokens.size);
      if (minSize < 2 || shared < 2) continue;
      const minShared = Math.min(4, Math.max(2, Math.ceil(minSize * 0.75)));
      if (shared < minShared) continue;
      if (shared / minSize < 0.75) continue;
      if (shared / maxSize < 0.45) continue;
      if (!best || ev.lastAt > best.ev.lastAt) best = { bucket, ev };
    }
    return best;
  }

  _tokenDf(token) {
    if (this.dfCache.has(token)) return this.dfCache.get(token);
    let count = 0;
    try {
      count = Number(this.st.countTokenDf.get(token)?.c) || 0;
    } catch {
      count = 0;
    }
    this.dfCache.set(token, count);
    return count;
  }

  _noteTokenAdded(token) {
    if (this.dfCache.has(token)) this.dfCache.set(token, this.dfCache.get(token) + 1);
  }

  dfOf(token) {
    return this._tokenDf(String(token));
  }

  _bumpOpenRev() {
    try { this.st.bumpOpenRev.run(); } catch {}
  }

  _clearOpenCandidate(eventId) {
    let changed = 0;
    try { changed = Number(this.st.clearOpenCandidate.run(String(eventId))?.changes) || 0; } catch {}
    if (changed) this._bumpOpenRev();
    return changed;
  }

  _addMark({ kind, conversationKey, messageId, at, source, eventId = null, replacedBy = null, note = null }) {
    const info = this.st.insertMark.run(
      String(kind),
      String(conversationKey),
      String(messageId),
      Number.isFinite(Number(at)) ? Number(at) : 0,
      String(source || 'api'),
      eventId == null ? null : String(eventId),
      replacedBy == null ? null : String(replacedBy),
      note == null ? null : String(note),
    );
    const inserted = Number(info.changes) || 0;
    // M3-R2: marks can hide or silence open items
    if (inserted && ['forget', 'disputed', 'corrected', 'asked'].includes(String(kind))) this._bumpOpenRev();
    return inserted;
  }

  _applyMarksForMessage(key, messageId, eventId) {
    let marks = [];
    try {
      marks = this.st.getMarksForMessage.all(key, messageId);
    } catch {
      return;
    }
    let hideStatus = '';
    let pinned = false;
    let correctedBy = null;
    for (const mark of marks) {
      if (mark.kind === 'remember') pinned = true;
      else if (mark.kind === 'forget') hideStatus = 'forgotten';
      else if (mark.kind === 'disputed') hideStatus = hideStatus || 'disputed';
      else if (mark.kind === 'corrected') {
        hideStatus = hideStatus || 'corrected';
        if (mark.replaced_by) correctedBy = String(mark.replaced_by);
      }
    }
    if (pinned) this.st.updatePinned.run(eventId);
    if (hideStatus) {
      if (hideStatus === 'corrected' && correctedBy) setEventStatusWithCapacity(this.db, eventId, 'corrected', { replacedBy: correctedBy });
      else setEventStatusWithCapacity(this.db, eventId, hideStatus);
      if (hideStatus === 'forgotten' || hideStatus === 'disputed') this._clearOpenCandidate(eventId); // M3-R2: forgotten/disputed events are no longer candidates
      this._indexSetStatus(key, eventId, hideStatus);
      for (const bucket of this.recent.values()) this._recentRemove(bucket, eventId);
    }
  }

  _findCorrectionTargets(message, tokens) {
    if (!message || message.correctionDisabled) return [];
    const key = message.key;
    const speaker = message.speaker;
    if (!speaker || speaker === 'unknown') return [];
    const newText = String(message.text ?? message.searchText ?? '').trim();
    if (!newText || lookLikeForgetCommand(newText)) return [];
    const cues = findChangeCueCandidates(newText);
    if (!cues.length) return [];
    const minAt = message.at - CORRECTION_WINDOW_MS;
    const speakerId = String(message.speakerId || '');
    const rareLimit = Math.max(8, Math.ceil(Math.max(1, Number(this.eventCount) || 1) * 0.002));
    const dfOf = (token) => this._tokenDf(token);
    const candidates = new Map();
    const addCandidate = (id, gist, lastAt, candSpeakerId = '') => {
      if (!id) return;
      if (candidates.has(id)) return;
      if (!(lastAt < message.at && lastAt >= minAt)) return;
      if (speakerId && candSpeakerId && speakerId !== candSpeakerId) return;
      candidates.set(String(id), { id: String(id), gist: String(gist ?? ''), lastAt, speakerId: String(candSpeakerId || '') });
    };

    // Explicit-subject relation: only old events that share one of the new
    // sentence's rare substantive subject tokens can be replaced.
    const newSubjects = [...subjectTokens(newText, {})];
    const rareSubjects = [];
    const unindexedSubjects = [];
    const effectiveDfCache = new Map();
    const likeEscape = (value) => String(value).replace(/[\\%_]/g, '\\$&');
    const unindexedLocalDf = (token) => {
      try {
        const row = this.db.prepare(
          `SELECT COUNT(*) AS c FROM (
             SELECT 1 FROM events
              WHERE conversation_key = ? AND status = 'active' AND gist LIKE ? ESCAPE '\\'
              LIMIT ?
           )`
        ).get(key, `%${likeEscape(token)}%`, rareLimit + 1);
        return Number(row?.c) || 0;
      } catch {
        return rareLimit + 1;
      }
    };
    const effectiveDf = (token) => {
      if (effectiveDfCache.has(token)) return effectiveDfCache.get(token);
      const indexed = dfOf(token);
      let df = indexed;
      if (df <= 0) df = unindexedLocalDf(token);
      effectiveDfCache.set(token, df);
      return df;
    };
    for (const token of newSubjects) {
      const indexedDf = dfOf(token);
      if (indexedDf > 0) {
        if (indexedDf <= rareLimit) rareSubjects.push({ token, df: indexedDf });
        effectiveDfCache.set(token, indexedDf);
      } else {
        const localDf = effectiveDf(token);
        if (localDf > 0 && localDf <= rareLimit) unindexedSubjects.push(token);
      }
    }
    rareSubjects.sort((a, b) => (a.df - b.df) || (a.token < b.token ? -1 : a.token > b.token ? 1 : 0));
    const probeTokens = rareSubjects.slice(0, 8).map((x) => x.token);
    if (probeTokens.length) {
      try {
        const ph = probeTokens.map(() => '?').join(', ');
        const rows = this.db.prepare(
          `SELECT e.id, e.gist, e.last_at, e.speaker_id
             FROM event_tokens et
             CROSS JOIN events e ON e.id = et.event_id AND e.conversation_key = et.conversation_key
            WHERE et.conversation_key = ? AND et.token IN (${ph})
              AND e.conversation_key = ? AND e.speaker = ? AND e.status = 'active'
              AND e.last_at < ? AND e.last_at >= ?
            GROUP BY e.id
            ORDER BY e.last_at DESC, e.id ASC
            LIMIT 200`
        ).all(key, ...probeTokens, key, speaker, message.at, minAt);
        for (const row of rows) addCandidate(row.id, row.gist, Number(row.last_at) || 0, row.speaker_id);
      } catch {}
    }
    if (unindexedSubjects.length) {
      try {
        const rows = this.db.prepare(
          `SELECT id, gist, last_at, speaker_id
             FROM events
            WHERE conversation_key = ? AND speaker = ? AND status = 'active'
              AND last_at < ? AND last_at >= ?
            ORDER BY last_at DESC, id DESC
            LIMIT 300`
        ).all(key, speaker, message.at, minAt);
        for (const row of rows) {
          const gist = String(row.gist ?? '');
          if (!unindexedSubjects.some((token) => gist.includes(token))) continue;
          addCandidate(row.id, gist, Number(row.last_at) || 0, row.speaker_id);
        }
      } catch {}
    }

    // Elliptical follow-ups: only the sender's immediately preceding one or two
    // messages within ten minutes are relevant, and only when some cue clause
    // has no subject before it.
    let maybeEllipsis = newSubjects.length === 0;
    if (!maybeEllipsis) {
      for (const cue of cues) {
        const starts = [clauseStartAt(newText, cue.index), sentenceStartAt(newText, cue.index)];
        for (const start of starts) {
          const before = newText.slice(start, cue.index);
          if (!subjectTokens(before, {}).size) { maybeEllipsis = true; break; }
        }
        if (maybeEllipsis) break;
      }
    }
    const recentIndex = new Map();
    if (maybeEllipsis) {
      try {
        const recentMinAt = message.at - (10 * 60 * 1000);
        const rows = this.db.prepare(
          `SELECT id, gist, last_at, speaker_id
             FROM events
            WHERE conversation_key = ? AND speaker = ? AND status = 'active'
              AND last_at < ? AND last_at >= ?
            ORDER BY last_at DESC, id DESC
            LIMIT 4`
        ).all(key, speaker, message.at, recentMinAt);
        rows.forEach((row, idx) => {
          const id = String(row.id);
          recentIndex.set(id, idx);
          addCandidate(id, row.gist, Number(row.last_at) || 0, row.speaker_id);
        });
      } catch {}
    }

    if (!candidates.size) return [];
    const matched = [];
    const newDate = localDateString(message.at, this.options.timeZone);
    for (const candidate of candidates.values()) {
      const gap = message.at - candidate.lastAt;
      const sameDay = localDateString(candidate.lastAt, this.options.timeZone) === newDate;
      const pos = recentIndex.get(candidate.id);
      const consecutive = pos === 0 || pos === 1;
      const immediate = consecutive && gap <= 10 * 60 * 1000;
      let strength = 0;
      try {
        strength = correctionStrength(candidate.gist, newText, gap, {
          sameDay,
          immediate,
          dfOf: effectiveDf,
          rareLimit,
        });
      } catch {
        strength = 0;
      }
      if (strength > 0) matched.push({ candidate, strength });
    }
    if (!matched.length) return [];
    matched.sort((a, b) => (b.strength - a.strength)
      || (b.candidate.lastAt - a.candidate.lastAt)
      || (a.candidate.id < b.candidate.id ? -1 : a.candidate.id > b.candidate.id ? 1 : 0));
    return [matched[0].candidate.id];
  }

  // Append normalized records without touching the imported JSONL sync cursor.
  appendTurn(records) {
    this._withTransaction(() => {
      beginProfileBatch(this.db);
      let ok = false;
      try {
        for (const record of records) {
          const msg = normalizeHistoryRecord(record, this.options);
          if (!msg) continue;
          const result = this._ingestNormalized(msg);
          if (result?.status !== 'duplicate') addCapacityRawBytes(this.db, Buffer.byteLength(msg.rawText ?? msg.text));
        }
        flushProfileBatch(this.db);
        this._setMeta('built','1');
        ok = true;
      } finally { endProfileBatch(this.db, ok); }
    });
    this.flush();
  }

  _ingestNormalized(message, stats = null) {
    if (!message) return { status: 'skipped' };
    const existing = this.st.findMention.get(message.key, message.id);
    if (existing) {
      if (stats) stats.skipped += 1;
      return { status: 'duplicate' };
    }
    const key = message.key;
    const at = message.at;
    this._indexM5Message(message); // [M5] incremental profile/self tables
    const parts = [{
      primary: true,
      text: message.text,
      searchText: message.searchText,
      speaker: message.speaker,
      speakerId: String(message.speakerId || ''),
      origin: message.origin,
      quotedPart: message.quoted,
    }];
    if (message.quotedPart && String(message.quotedPart.text ?? '').trim()) {
      parts.push({
        primary: false,
        text: message.quotedPart.text,
        searchText: message.quotedPart.searchText || message.quotedPart.text,
        speaker: message.quotedPart.speaker || 'unknown',
        speakerId: String(message.quotedPart.speakerId || ''),
        origin: message.quotedPart.origin || 'relay',
        quotedPart: null,
      });
    }
    let primaryEventId = '';
    let primaryAction = 'new';
    for (const part of parts) {
      const text = part.text;
      const speaker = part.speaker;
      const speakerId = part.speakerId;
      const origin = part.origin;
      const tokens = meaningfulTokens(part.searchText);
      for (const token of tokens) this._tokenDf(token);
      let changeTargets = [];
      if (part.primary) changeTargets = this._findCorrectionTargets(message, tokens);
      const exclude = changeTargets.length ? new Set(changeTargets) : null;
      const cluster = part.primary && !changeTargets.length
        ? this._findClusterEvent(key, speaker, speakerId, at, tokens, exclude)
        : null;

      let eventId;
      let eventAction = 'new';
      if (cluster) {
        const ev = cluster.ev;
        eventId = ev.id;
        eventAction = 'merged';
        const existingRow = this.st.getEvent.get(eventId);
        const oldCandidate = existingRow?.open_candidate ? 1 : 0;
        const firstAt = Math.min(Number(existingRow?.first_at) || at, at);
        const lastAt = Math.max(ev.lastAt, at);
        let gist = existingRow?.gist ?? text;
        let summaryMessageId = existingRow?.summary_message_id ?? null;
        let evOrigin = existingRow?.origin ?? origin;
        if (at >= ev.lastAt) {
          gist = text;
          summaryMessageId = message.id;
          evOrigin = origin;
        }
        const newTokens = [];
        for (const token of tokens) {
          if (ev.tokens.has(token)) continue;
          ev.tokens.add(token);
          newTokens.push(token);
        }
        this._insertEventTokens(key, eventId, newTokens);
        for (const token of newTokens) {
          if (!cluster.bucket.posting.has(token)) cluster.bucket.posting.set(token, new Set());
          cluster.bucket.posting.get(token).add(eventId);
        }
        ev.lastAt = lastAt;
        const newCandidate = speaker !== 'self' && speaker !== 'unknown' && couldBeOpenItem(gist) ? 1 : 0;
        const oldGist = String(existingRow?.gist ?? gist);
        const oldBytes = eventContribution({ gist: oldGist, status: existingRow?.status ?? 'active', reminder_only: existingRow?.reminder_only ?? 0 });
        const newBytes = eventContribution({ gist, status: existingRow?.status ?? 'active', reminder_only: 0 });
        this._capRecallableDelta += newBytes - oldBytes; // M4b
        this.st.updateEventTime.run(firstAt, lastAt, gist, newCandidate, summaryMessageId, evOrigin, eventId); // M3-R2: keep candidate flag with gist
        if (oldCandidate || newCandidate) this._bumpOpenRev(); // M3-R2
        this.st.insertMention.run(eventId, key, message.id, at, speaker, message.localDate, speakerId, origin);
        this._indexUpdateEvent(key, eventId, { gist, lastAt, newTokens });
        stats && (stats.merged += 1);
      } else {
        const idSeed = part.primary ? `${key}\u0000${message.id}` : `${key}\u0000${message.id}\u0000quoted`;
        eventId = `evt_${sha1(idSeed).slice(0, 28)}`;
        const existingEvent = this.st.getEvent.get(eventId);
        if (existingEvent) {
          this.st.insertMention.run(eventId, key, message.id, at, speaker, message.localDate, speakerId, origin);
          if (part.primary) {
            primaryEventId = eventId;
            primaryAction = 'duplicate';
          }
          stats && (stats.skipped += 1);
          continue;
        }
        const eventKind = speaker === 'self' ? 'self' : 'event';
        const openCandidate = speaker !== 'self' && speaker !== 'unknown' && couldBeOpenItem(text) ? 1 : 0;
        this.st.insertEvent.run(eventId, key, at, at, text, eventKind, speaker, speakerId, message.id, origin, openCandidate); // M3-R2: mark open-item candidates
        this._capRecallableDelta += Buffer.byteLength(String(text), 'utf8'); // M4b: new active event
        if (openCandidate) this._bumpOpenRev();
        const bucket = this._recentFor(key, at);
        this._recentAdd(bucket, {
          id: eventId,
          speaker,
          speakerId,
          lastAt: at,
          status: 'active',
          tokens: new Set(tokens),
        });
        this._insertEventTokens(key, eventId, [...tokens]);
        this.st.insertMention.run(eventId, key, message.id, at, speaker, message.localDate, speakerId, origin);
        this._indexAddEvent(key, eventId, {
          gist: text,
          lastAt: at,
          speaker,
          speakerId,
          status: 'active',
        }, tokens);
        this.eventCount += 1;
        this.eventCountDirty = true;
        stats && (stats.inserted += 1);
      }

      if (part.primary && speaker === 'owner' && !message.quoted && REMEMBER_CHAT_RE.test(text)) {
        const inserted = this._addMark({
          kind: 'remember',
          conversationKey: key,
          messageId: message.id,
          at,
          source: 'chat-owner',
          eventId,
        });
        if (inserted) this.st.updatePinned.run(eventId);
      }

      this._applyMarksForMessage(key, message.id, eventId);

      if (part.primary) {
        primaryEventId = eventId;
        primaryAction = eventAction;
        if (changeTargets.length) {
          for (const oldId of changeTargets) {
            if (oldId === eventId) continue;
            const old = this.st.getEvent.get(oldId);
            if (!old || old.status !== 'active') continue;
            let oldMessageId = old.summary_message_id ? String(old.summary_message_id) : '';
            if (!oldMessageId) {
              try {
                const row = this.db.prepare(
                  'SELECT message_id FROM mentions WHERE event_id = ? AND conversation_key = ? ORDER BY at DESC LIMIT 1'
                ).get(oldId, key);
                if (row?.message_id) oldMessageId = String(row.message_id);
              } catch {}
            }
            if (!oldMessageId) continue;
            this._addMark({
              kind: 'corrected',
              conversationKey: key,
              messageId: oldMessageId,
              at,
              source: 'inferred-change',
              eventId: oldId,
              replacedBy: eventId,
            });
            setEventStatusWithCapacity(this.db, oldId, 'corrected', { replacedBy: eventId });
            this._indexSetStatus(key, oldId, 'corrected');
            const bucket = this._recentFor(key, at);
            this._recentRemove(bucket, oldId);
          }
        }
      }
    }

    if (message.speaker === 'owner' && key.startsWith('private:') && !this.ownerKey) {
      this.ownerKey = key;
      this._setMeta('owner_key', key);
    }
    if (at > this.lastAt) {
      this.lastAt = at;
      this.lastAtDirty = true;
    }
    return { status: primaryAction, eventId: primaryEventId, messageId: message.id };
  }

  /** Migrated memories (old cards, summaries, links) cannot be rebuilt from the history file alone. */
  _isCuratedLibrary() {
    for (const table of ['legacy', 'source_links']) {
      try { if (this.db.prepare(`SELECT 1 AS x FROM ${table} LIMIT 1`).get()) return true; } catch {}
    }
    return false;
  }

  _resetDerived() {
    this.db.exec('DELETE FROM event_tokens');
    this.db.exec('DELETE FROM mentions');
    this.db.exec('DELETE FROM events');
    this.db.exec('DELETE FROM token_df');
    this._capIndexDelta = 0;
    this._capRecallableDelta = 0;
    resetProfileTables(this.db); // [M5]
    resetSelfTables(this.db); // [M5]
    resetCapacityTotalsForReset(this.db); // M4b: all derived layers cleared
    this._setMeta('m5_built', '0'); // [M5]
    this.m5Revision = (this.m5Revision || 0) + 1; // [M5]
    this._setMeta('event_count', '0');
    this._setMeta('raw_offset', '0');
    this._setMeta('head_len', '0');
    this._setMeta('head_hash', sha1(Buffer.alloc(0)));
    resetCapacityRaw(this.db); // M4b
    this._setMeta('malformed', '0');
    this._setMeta('built', '0');
    this._setMeta('last_at', '0');
    this._bumpOpenRev(); // M3-R2: derived events cleared
    this.eventCount = 0;
    this.lastAt = 0;
    this.recent.clear();
    this.dfCache = new Map();
    this.anchorByKey = new Map();
    this.eventCountDirty = false;
    this.lastAtDirty = false;
  }

  _readHead(target, size) {
    const len = Math.min(HEAD_BYTES, Math.max(0, Number(size) || 0));
    if (!len) return { len: 0, hash: sha1(Buffer.alloc(0)) };
    const buf = Buffer.allocUnsafe(len);
    let got = 0;
    const fd = fs.openSync(target, 'r');
    try {
      while (got < len) {
        const n = fs.readSync(fd, buf, got, len - got, got);
        if (n <= 0) break;
        got += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    return { len: got, hash: sha1(buf.subarray(0, got)) };
  }

  sync(args = {}) {
    this._ensureOpen();
    // M4: remember the separate sealed list existence/count in this DB.
    try { syncSealedMetaForDb(this.db, { ...this.options, dbPath: this.dbPath }); } catch {}
    const nowMs = Number.isFinite(Number(args.now)) ? Number(args.now) : Date.now();
    const hasBudget = Number.isFinite(Number(args.maxMs)) && Number(args.maxMs) >= 0;
    const budgetMs = hasBudget ? Number(args.maxMs) : 0;
    const reserveMs = hasBudget ? Math.min(25, budgetMs * 0.2) : 0;
    const deadline = hasBudget ? Date.now() + Math.max(0, budgetMs - reserveMs) : Infinity;
    const target = String(this.options.historyFile || args.historyFile || '');
    const started = Date.now();
    const stats = {
      processed: 0,
      inserted: 0,
      merged: 0,
      skipped: 0,
      malformed: 0,
      offset: Number(this._getMeta('raw_offset')) || 0,
      size: 0,
      elapsedMs: 0,
    };
    if (!target) {
      stats.missing = true;
      stats.elapsedMs = Date.now() - started;
      return stats;
    }
    if (!fs.existsSync(target)) {
      stats.missing = true;
      stats.elapsedMs = Date.now() - started;
      return stats;
    }
    let size = fs.statSync(target).size;
    stats.size = size;
    let offset = Number(this._getMeta('raw_offset')) || 0;
    let reset = false;
    if (offset > size) reset = true;
    else {
      const oldHeadLen = Number(this._getMeta('head_len')) || 0;
      const oldHeadHash = String(this._getMeta('head_hash') || '');
      if (oldHeadLen > 0 && size >= oldHeadLen) {
        const head = this._readHead(target, oldHeadLen);
        if (head.len < oldHeadLen || head.hash !== oldHeadHash) reset = true;
      }
    }
    if (reset && (hasBudget || this._isCuratedLibrary())) {
      // The history file was shortened or replaced (for example a restored backup).
      // Never wipe a built library from a chat turn, and never wipe one that carries
      // migrated memories: keep it as is until someone runs an explicit rebuild.
      stats.needsRebuild = true;
      stats.offset = offset;
      stats.elapsedMs = Date.now() - started;
      return stats;
    }
    if (reset) {
      this._withTransaction(() => this._resetDerived());
      offset = 0;
    }
    stats.offset = offset;
    const m5FromStart = offset === 0; // [M5] fresh/reset sync builds profile/self from message zero
    if (offset >= size) {
      if (this._getMeta('built') !== '1' && fs.existsSync(target)) {
        this._withTransaction(() => this._setMeta('built', '1'));
      }
      if (m5FromStart) { // [M5]
        this._setMeta('m5_built', '1');
      }
      stats.elapsedMs = Date.now() - started;
      return stats;
    }
    const head = this._readHead(target, Math.min(HEAD_BYTES, Math.max(size, offset)));
    const fd = fs.openSync(target, 'r');
    let filePos = offset;
    let pending = Buffer.alloc(0);
    let pendingStart = offset;
    let malformedTotal = Number(this._getMeta('malformed')) || 0;
    let stopped = false;
    const BATCH = hasBudget ? 128 : 4096;
    try {
      while (filePos < size && !stopped) {
        if (Date.now() > deadline) {
          stopped = true;
          break;
        }
        const want = Math.min(RAW_CHUNK_BYTES, size - filePos);
        const buf = Buffer.allocUnsafe(want);
        let got = 0;
        while (got < want) {
          const n = fs.readSync(fd, buf, got, want - got, filePos + got);
          if (n <= 0) break;
          got += n;
        }
        if (got <= 0) break;
        const combined = pending.length ? Buffer.concat([pending, buf.subarray(0, got)]) : buf.subarray(0, got);
        const baseAbs = pendingStart;
        filePos += got;
        const lines = [];
        let lineStart = 0;
        for (let i = 0; i < combined.length; i += 1) {
          if (combined[i] === 0x0a) {
            lines.push({ bytes: combined.subarray(lineStart, i), end: baseAbs + i + 1 });
            lineStart = i + 1;
          }
        }
        pending = Buffer.from(combined.subarray(lineStart));
        pendingStart = baseAbs + lineStart;
        for (let i = 0; i < lines.length && !stopped; i += BATCH) {
          if (Date.now() > deadline) {
            stopped = true;
            break;
          }
          const slice = lines.slice(i, i + BATCH);
          const prepared = [];
          let batchMalformed = 0;
          for (const entry of slice) {
            const line = entry.bytes.toString('utf8').trim();
            if (!line) {
              prepared.push({ empty: true, end: entry.end });
              continue;
            }
            let parsed;
            try {
              parsed = JSON.parse(line);
            } catch {
              batchMalformed += 1;
              prepared.push({ malformed: true, end: entry.end });
              continue;
            }
            const normalized = normalizeHistoryRecord(parsed, {
              ownerQQ: this.options.ownerQQ,
              timeZone: this.options.timeZone,
            });
            if (!normalized) {
              batchMalformed += 1;
              prepared.push({ malformed: true, end: entry.end });
              continue;
            }
            prepared.push({ normalized, end: entry.end });
          }
          const batchEnd = prepared.length ? prepared[prepared.length - 1].end : stats.offset;
          this._withTransaction(() => {
            beginProfileBatch(this.db);
            let batchOk = false;
            let batchRawBytes = 0; // M4b: incremental raw bytes
            try {
              for (const item of prepared) {
                if (!item.normalized) continue;
                stats.processed += 1;
                batchRawBytes += Buffer.byteLength(String(item.normalized.rawText ?? item.normalized.text ?? ''), 'utf8');
                this._ingestNormalized(item.normalized, stats);
              }
              if (batchRawBytes) addCapacityRawBytes(this.db, batchRawBytes);
              flushProfileBatch(this.db);
              batchOk = true;
              malformedTotal += batchMalformed;
              stats.malformed += batchMalformed;
              this._setMeta('raw_offset', String(batchEnd));
              this._setMeta('malformed', String(malformedTotal));
              this._setMeta('head_len', String(head.len));
              this._setMeta('head_hash', head.hash);
            } finally {
              endProfileBatch(this.db, batchOk);
            }
          });
          stats.offset = batchEnd;
        }
        if (stopped) break;
        try {
          const st2 = fs.statSync(target);
          if (st2.size > size) size = st2.size;
        } catch {
          break;
        }
      }
      if (!stopped && pending.length > 0 && filePos >= size) {
        const tail = pending.toString('utf8').trim();
        if (tail) {
          try {
            const parsed = JSON.parse(tail);
            const normalized = normalizeHistoryRecord(parsed, {
              ownerQQ: this.options.ownerQQ,
              timeZone: this.options.timeZone,
            });
            if (normalized) {
              this._withTransaction(() => {
                beginProfileBatch(this.db);
                let batchOk = false;
                try {
                  stats.processed += 1;
                  addCapacityRawBytes(this.db, Buffer.byteLength(String(normalized.rawText ?? normalized.text ?? ''), 'utf8')); // M4b
                  this._ingestNormalized(normalized, stats);
                  flushProfileBatch(this.db);
                  batchOk = true;
                  this._setMeta('raw_offset', String(size));
                  this._setMeta('head_len', String(head.len));
                  this._setMeta('head_hash', head.hash);
                } finally {
                  endProfileBatch(this.db, batchOk);
                }
              });
              stats.offset = size;
            }
          } catch {}
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    stats.size = size;
    stats.offset = Number(this._getMeta('raw_offset')) || stats.offset || offset;
    if (!stopped && stats.offset >= size) {
      if (this._getMeta('built') !== '1') {
        this._withTransaction(() => this._setMeta('built', '1'));
      }
      if (m5FromStart) { // [M5]
        this._setMeta('m5_built', '1');
      }
    }
    stats.elapsedMs = Date.now() - started;
    return stats;
  }

  _indexM5Message(message) { // [M5]
    if (!message || !message.m5) return;
    indexProfileMessage(this.db, message, { timeZone: this.options.timeZone });
    indexSelfMessage(this.db, message, { timeZone: this.options.timeZone });
    this.m5Revision = (this.m5Revision || 0) + 1;
  }

  rebuildM5(args = {}) { // [M5] full build for upgraded databases (nightly)
    this._ensureOpen();
    const target = String(this.options.historyFile || args.historyFile || args.history || '');
    const started = Date.now();
    const result = { ok: true, built: true, processed: 0, missing: false, elapsedMs: 0 };
    this._withTransaction(() => {
      resetProfileTables(this.db);
      resetSelfTables(this.db);
      this._setMeta('m5_built', '0');
      this.m5Revision = (this.m5Revision || 0) + 1;
    });
    if (!target || !fs.existsSync(target)) {
      result.missing = true;
      result.elapsedMs = Date.now() - started;
      return result;
    }
    let text = '';
    try {
      text = fs.readFileSync(target, 'utf8');
    } catch {
      result.missing = true;
      result.elapsedMs = Date.now() - started;
      return result;
    }
    const seen = new Set();
    let batch = [];
    const flush = () => {
      if (!batch.length) return;
      const current = batch;
      batch = [];
      this._withTransaction(() => {
        beginProfileBatch(this.db);
        let batchOk = false;
        try {
          for (const normalized of current) {
            result.processed += 1;
            this._indexM5Message(normalized);
          }
          flushProfileBatch(this.db);
          batchOk = true;
        } finally {
          endProfileBatch(this.db, batchOk);
        }
      });
    };
    let lineStart = 0;
    while (lineStart <= text.length) {
      let lineEnd = text.indexOf('\n', lineStart);
      const last = lineEnd < 0;
      if (last) lineEnd = text.length;
      const line = text.slice(lineStart, lineEnd).trim();
      lineStart = lineEnd + 1;
      if (!last && lineStart > text.length) break;
      if (line) {
        let parsed = null;
        try { parsed = JSON.parse(line); } catch {}
        if (parsed) {
          const normalized = normalizeHistoryRecord(parsed, {
            ownerQQ: this.options.ownerQQ,
            timeZone: this.options.timeZone,
          });
          if (normalized) {
            const composite = `${normalized.key}\u0000${normalized.id}`;
            if (!seen.has(composite)) {
              seen.add(composite);
              batch.push(normalized);
              if (batch.length >= 4096) flush();
            }
          }
        }
      }
      if (last) break;
    }
    flush();
    this._withTransaction(() => this._setMeta('m5_built', '1'));
    this.m5Revision = (this.m5Revision || 0) + 1;
    result.elapsedMs = Date.now() - started;
    return result;
  }

  ensureM5(args = {}) { // [M5] nightly builds once; chat path never calls this
    this._ensureOpen();
    if (this._getMeta('m5_built') === '1') return { ok: true, built: false, skipped: true };
    return this.rebuildM5(args);
  }

  rebuild(args = {}) {
    this._ensureOpen();
    const nowMs = Number.isFinite(Number(args.now)) ? Number(args.now) : Date.now();
    this._withTransaction(() => this._resetDerived());
    const result = this.sync({ now: nowMs });
    if (this._getMeta('built') !== '1') {
      this._withTransaction(() => this._setMeta('built', '1'));
    }
    return { ...result, rebuilt: true };
  }

  mark(args = {}) {
    this._ensureOpen();
    const kind = String(args.kind ?? '').trim();
    const conversationKey = normalizeKey(args.conversationKey ?? args.key ?? args.conversation_key);
    const messageId = String(args.messageId ?? args.message_id ?? '').trim();
    if (!conversationKey || !messageId) return { ok: false, error: 'invalid-args' };
    // M3: allow the open-item asked mark (persisted across rebuild).
    if (!['remember', 'forget', 'disputed', 'corrected', 'asked'].includes(kind)) return { ok: false, error: 'unknown-mark-kind' };
    let mention;
    let mentionEventIds = [];
    try {
      mention = this.st.findMention.get(conversationKey, messageId);
      mentionEventIds = this.db.prepare(
        'SELECT DISTINCT event_id FROM mentions WHERE conversation_key = ? AND message_id = ?'
      ).all(conversationKey, messageId).map((row) => String(row.event_id));
    } catch {
      mention = null;
      mentionEventIds = [];
    }
    if (!mention?.event_id) return { ok: false, error: 'not-found' };
    const eventId = String(mention.event_id);
    if (!mentionEventIds.includes(eventId)) mentionEventIds.unshift(eventId);
    const at = Number.isFinite(Number(args.at)) ? Number(args.at) : (this.lastAt || 0);
    const source = String(args.source || 'api');
    const replacedBy = args.replacedBy != null ? String(args.replacedBy) : null;
    const result = this._withTransaction(() => {
      const inserted = this._addMark({ kind, conversationKey, messageId, at, source, eventId, replacedBy, note: args.note ?? null });
      for (const targetId of mentionEventIds) {
        if (kind === 'remember') this.st.updatePinned.run(targetId);
        else if (kind === 'forget') {
          setEventStatusWithCapacity(this.db, targetId, 'forgotten');
          this._clearOpenCandidate(targetId);
          this._indexSetStatus(conversationKey, targetId, 'forgotten');
          for (const bucket of this.recent.values()) this._recentRemove(bucket, targetId);
        } else if (kind === 'disputed') {
          setEventStatusWithCapacity(this.db, targetId, 'disputed');
          this._clearOpenCandidate(targetId);
          this._indexSetStatus(conversationKey, targetId, 'disputed');
          for (const bucket of this.recent.values()) this._recentRemove(bucket, targetId);
        } else if (kind === 'corrected') {
          if (replacedBy) setEventStatusWithCapacity(this.db, targetId, 'corrected', { replacedBy });
          else setEventStatusWithCapacity(this.db, targetId, 'corrected');
          this._indexSetStatus(conversationKey, targetId, 'corrected');
          for (const bucket of this.recent.values()) this._recentRemove(bucket, targetId);
        }
      }
      return { ok: true, inserted, eventId };
    });
    this.m5Revision = (this.m5Revision || 0) + 1; // [M5]
    return result;
  }

  addLegacy(item = {}) {
    this._ensureOpen();
    const text = cleanText(item.text ?? item.content ?? '');
    if (!text) return { ok: false, error: 'empty-text' };
    const conversationKey = normalizeKey(item.conversationKey ?? item.key ?? item.conversation_key);
    const origin = String(item.origin ?? item.source ?? '来源不明');
    const label = String(item.label ?? '');
    const source = String(item.source ?? '');
    const atNum = Number(item.at ?? item.time ?? item.ts);
    const at = Number.isFinite(atNum) ? atNum : null;
    const id = String(item.id ?? `legacy_${sha1(`${conversationKey}\u0000${text}`).slice(0, 24)}`);
    this._withTransaction(() => {
      this.db.prepare(
        `INSERT INTO legacy(id, conversation_key, text, at, origin, label, source)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           conversation_key = excluded.conversation_key,
           text = excluded.text,
           at = excluded.at,
           origin = excluded.origin,
           label = excluded.label,
           source = excluded.source`
      ).run(id, conversationKey, text, at, origin, label, source);
    });
    return { ok: true, id };
  }

  stats() {
    try {
      return {
        events: Number(this.db.prepare('SELECT COUNT(*) AS c FROM events').get()?.c) || 0,
        mentions: Number(this.db.prepare('SELECT COUNT(*) AS c FROM mentions').get()?.c) || 0,
        marks: Number(this.db.prepare('SELECT COUNT(*) AS c FROM marks').get()?.c) || 0,
        legacy: Number(this.db.prepare('SELECT COUNT(*) AS c FROM legacy').get()?.c) || 0,
        tokens: Number(this.db.prepare('SELECT COUNT(*) AS c FROM event_tokens').get()?.c) || 0,
        rawOffset: Number(this._getMeta('raw_offset')) || 0,
        eventCount: this.eventCount,
      };
    } catch {
      return { events: 0, mentions: 0, marks: 0, legacy: 0, tokens: 0, rawOffset: 0, eventCount: 0 };
    }
  }

  close() {
    if (this._closed) return;
    try { this.flush(); } catch {}
    this._closed = true;
    try { this.db.close(); } catch {}
  }
}

export function createMemoryStore(options = {}) {
  return new MemoryStore(options);
}

function parseCliArgs(argv) {
  const out = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--db' || arg === '-d') out.dbPath = argv[++i];
    else if (arg === '--history' || arg === '-h') out.historyFile = argv[++i];
    else if (arg === '--now') out.now = Number(argv[++i]);
    else if (arg === '--owner-qq') out.ownerQQ = argv[++i];
    else if (arg === '--time-zone') out.timeZone = argv[++i];
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--forget' || arg === '--remember') {
      const kind = arg === '--forget' ? 'forget' : 'remember';
      const value = argv[++i];
      if (value && value.includes(':')) {
        const idx = value.lastIndexOf(':');
        out.mark = { kind, conversationKey: value.slice(0, idx), messageId: value.slice(idx + 1) };
      } else {
        out.mark = { kind, conversationKey: argv[++i], messageId: value };
      }
    } else if (arg === '--lock' || arg === '--lock-path') {
      i += 1;
    } else if (!arg.startsWith('-')) {
      if (!out.dbPath) out.dbPath = arg;
      else if (!out.historyFile) out.historyFile = arg;
    }
  }
  return out;
}

export { SCHEMA_VERSION };
export const __test = {
  TIME_EXPR_RE,
  RELATIVE_TIME_VALUE,
  findChangeCueCandidates,
  classifyCorrection,
  correctionStrength,
  meaningfulContentTokens,
  beforeExtraContentToken,
  sharedSubstantiveToken,
  isOnlyPronounOrFunction,
  hasParticipantConflict,
  aspectCompatible,
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.dbPath) {
    console.error('Usage: node src/memory/store.mjs --db <memory.sqlite> --history <message-history.jsonl>');
    process.exit(2);
  }
  const store = createMemoryStore({
    dbPath: args.dbPath,
    historyFile: args.historyFile,
    ownerQQ: args.ownerQQ,
    timeZone: args.timeZone,
  });
  try {
    let result;
    if (args.historyFile && !store.stats().mentions) store.sync({ now: Number.isFinite(args.now) ? args.now : Date.now() });
    if (args.mark) {
      result = store.mark({
        kind: args.mark.kind,
        conversationKey: args.mark.conversationKey,
        messageId: args.mark.messageId,
        at: Number.isFinite(args.now) ? args.now : undefined,
        source: 'cli',
      });
    } else {
      result = store.sync({ now: Number.isFinite(args.now) ? args.now : Date.now() });
    }
    console.log(JSON.stringify({ dbPath: args.dbPath, ...result, stats: store.stats() }));
  } catch (error) {
    console.error(`memory-store error ${error?.name || 'Error'}${error?.code ? `/${error.code}` : ''}`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

export default createMemoryStore;
