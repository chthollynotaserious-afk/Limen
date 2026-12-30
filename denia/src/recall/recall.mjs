// Memory v2 retrieval: rare-token relevance, strict conversation scope.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFade, FADE_STATES, FADE_DEFAULT_ENABLED, isProtectedEvent } from './fade.mjs'; // M4/M4-R2
import { createSealed, createHiddenChecker, eventHasOtherDayMention, isCommonSharedToken } from './sealed.mjs'; // M4
import { createOpenItems } from './open-items.mjs'; // M3: open-items merge
import { createProfile, filterRelevantM5, isPersonal, isOwnerMessageId } from './profile.mjs'; // [M5] owner profile integration
import { createSelf } from './self.mjs'; // [M5] self experiences integration
import { isNearlySameSentence } from './correction-rules.mjs';

const OPEN_ITEMS_BY_STORE = new WeakMap(); // M3
function openItemsForRecall(store, args = {}) {
  if (!store?.db) return null;
  let instance = OPEN_ITEMS_BY_STORE.get(store);
  if (!instance) {
    instance = createOpenItems({
      store,
      timeZone: args.timeZone || store.options?.timeZone || 'Europe/London',
      log: args.log,
    });
    OPEN_ITEMS_BY_STORE.set(store, instance);
  }
  return instance;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HAN_RUN = /\p{Script=Han}+/gu;
const ASCII_WORD = /[a-z0-9_]{2,}/g;

const STOP_WORDS = new Set([
  '我们', '你们', '他们', '她们', '咱们', '自己', '大家', '别人', '这个', '那个', '这些', '那些',
  '这里', '那里', '这样', '那样', '什么', '怎么', '怎样', '为什么', '哪个', '哪里', '哪些',
  '是不是', '有没有', '能不能', '会不会', '可以', '还是', '就是', '但是', '可是', '不过',
  '因为', '所以', '然后', '如果', '虽然', '而且', '或者', '已经', '现在', '目前', '今天', '昨天',
  '明天', '前天', '后天', '刚才', '刚刚', '最近', '以前', '以后', '之前', '之后', '时候', '当时',
  '有点', '一点', '一下', '一起', '一个', '一些', '一直', '一样', '一般', '比较', '非常', '特别',
  '觉得', '知道', '记得', '记住', '忘掉', '忘记', '说过', '说的', '来着', '那个', '这件', '那件',
  '事情', '东西', '地方', '情况', '状态', '问题', '时间', '意思', '感觉', '告诉', '好像', '可能',
  '应该', '怎么样', '怎么办', '怎么回事', '细节', '什么情况', '还有', '没有', '帮我',
  '帮忙', '这些', '那些', '这么', '那么', '多么', '真的', '其实', '算是', '几个', '多少',
  '有没有', '还记得', '想起来', '听起', '起来', '出来', '回来', '过来', '上去', '下去', '进去',
  '朋友', '主人', '大家', '自己', '别人', '最近', '这两天', '那阵子', '前不久', '不久前', '前几天',
  '大概', '左右', '差不多', '比如说', '对了', '嗯嗯', '好的', '好吧', '行吧', '可以',
  '谢谢', '不客气', '没事', '没关系', '对不起', '抱歉', '请问', '麻烦', '辛苦', '加油', '拜拜',
  '再见', '回见', '早安', '早上好', '午安', '下午好', '晚上好', '晚安', '你好', '您好', '哈喽',
  '在吗', '在不在', '在么', '在嘛', '在干嘛', '干嘛呢', '干啥呢', '睡了吗', '睡了没', '吃了吗',
  '吃了没', '起了吗', '醒了吗', '哈哈', '嘿嘿', '嘻嘻', '呵呵', '哈哈哈', 'emmm', 'emm', 'lol',
  'okk', 'okay', 'www', 'qwq', 'qaq', 'ovo', 'uwu', '233', '666', 'hhh', 'hhhh',
  '今晚', '明晚', '昨晚', '早上', '上午', '中午', '下午', '晚上', '白天',
  '主要', '重要', '特别', '一般', '正常', '顺利', '结果', '最后', '最终', '后来', '然后', '接着',
  '开始', '结束', '完成', '弄完', '办完', '搞定', '差不多', '应该', '必须', '肯定', '一定',
  '可能', '也许', '大概', '似乎', '好像', '感觉', '认为', '以为', '希望', '想要', '打算', '准备',
  '需要', '用不着', '不用', '不能', '不要', '不会', '不是', '就是', '而是', '还有', '以及', '或者',
  '比如', '例如', '关于', '对于', '按照', '根据', '通过', '为了', '由于', '因此', '不过', '虽然',
  '即使', '只要', '只有', '除了', '而且', '并且', '同时', '另外', '一边', '一直', '一起', '一样',
  '一点', '一些', '一次', '一下', '一个', '两个', '几个', '每个', '所有', '很多', '好多', '不少',
  '真的', '确实', '实在', '挺', '很', '太', '更', '最', '还', '也', '都', '就', '才', '又', '再',
  '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '啦', '嘛', '么', '呗', '喽', '哈', '嘿', '嘻',
  '的', '了', '和', '跟', '给', '把', '被', '在', '是', '有', '我', '你', '他', '她', '它',
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'are', 'was', 'were', 'have', 'has', 'not',
  '聊聊', '聊吧', '随便', '便聊', '点累', '有点累', '累了', '歇会', '歇一', '好吃', '吃什', '什么',
  '干嘛', '嘛呢', '不错', '还好', '挺好', '舒服', '天气', '心情', '上班', '下班', '周末',
  '放假', '休息', '吃饭', '睡觉', '起床', '回家', '出门', '散步', '看剧', '电影', '游戏', '手机',
  '电脑', '视频', '音乐', '唱歌', '运动', '早上', '中午', '晚上', '上午', '下午', '今晚', '明晚',
  '哈哈', '嘿嘿', '嘻嘻', '呵呵', '好的', '好吧', '行吧', '可以', '谢谢', '没事', '请问', '加油',
  '更正', '纠正', '改口', '改主意', '说错', '记错', '搞错', '说岔', '记岔', '重新', '重新定',
  '重新安排', '新说法', '新的说法', '最新说法', '说法', '最新', '新安排', '新的安排', '安排',
  '最终版本', '版本', '定稿', '拍板', '准信', '最后定', '后来定',
  '现在定', '确定', '确定下来', '定了', '定成', '定为', '敲定', '调整', '改了', '改成',
  '改到', '改为', '换成', '换到', '换为', '变更为', '调整为', '选了', '选的是', '选择', '决定',
  '决定改', '决定换', '讨论', '想了想', '按这个', '就这么', '更合适', '合适',
  '最后是', '后来是', '现在是', '结果是', '结果就是', '新决定', '新方案', '确认', '确认一下',
  '你说', '说个', '个准', '就按', '按这', '来吧', '新的', '定下', '下了', '再定', '一段', '一整',
]);

const LOCAL_FORMATTERS = new Map();
function formatterFor(tz) {
  const zone = String(tz || 'Europe/London');
  let f = LOCAL_FORMATTERS.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    LOCAL_FORMATTERS.set(zone, f);
  }
  return f;
}
const LOCAL_DAY_CACHE = new Map();
export function localDateString(ms, tz = 'Europe/London') {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  const hour = Math.floor(n / 3600000);
  const cacheKey = `${tz}|${hour}`;
  if (LOCAL_DAY_CACHE.has(cacheKey)) return LOCAL_DAY_CACHE.get(cacheKey);
  let out = '';
  try {
    const parts = formatterFor(tz).formatToParts(new Date(n));
    const map = {};
    for (const p of parts) if (p.type !== 'literal') map[p.type] = p.value;
    out = `${map.year}-${map.month}-${map.day}`;
  } catch {
    out = new Date(n).toISOString().slice(0, 10);
  }
  if (LOCAL_DAY_CACHE.size > 50000) LOCAL_DAY_CACHE.clear();
  LOCAL_DAY_CACHE.set(cacheKey, out);
  return out;
}

const FUNC_CHARS = new Set('的了和跟给把被在是有我你他她它这那个吗呢吧啊呀哦嗯啦嘛么就还也都才又再很太更最不会能可让对从到为以于与及或但而且虽因所如若则其此该每各某种件事样怎什哪谁几多少好来去上下里外前后时候现已曾正将请别勿着过'.split(''));

export function tokenizeText(text) {
  const s = String(text ?? '').toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(ASCII_WORD)) out.add(m[0]);
  for (const m of s.matchAll(HAN_RUN)) {
    const run = m[0];
    if (run.length === 1) {
      out.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
    }
  }
  return out;
}

export function meaningfulTokens(text) {
  const all = tokenizeText(text);
  const out = new Set();
  for (const token of all) {
    if (STOP_WORDS.has(token)) continue;
    if (/^[的了呢吗吧啊呀哦嗯啦]+$/.test(token)) continue;
    if (token.length === 2 && /\p{Script=Han}/u.test(token) && FUNC_CHARS.has(token[0]) && FUNC_CHARS.has(token[1])) continue;
    out.add(token);
  }
  return out;
}

export function splitDetails(text, max = 2) {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  const pieces = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if ('。！？!?；;\n'.includes(ch)) {
      const piece = raw.slice(start, i + 1).trim();
      if (piece) pieces.push(piece);
      start = i + 1;
      if (pieces.length >= max) break;
    }
  }
  if (pieces.length < max && start < raw.length) {
    const tail = raw.slice(start).trim();
    if (tail) pieces.push(tail);
  }
  return pieces.length ? pieces.slice(0, max) : [raw];
}

function splitGistDetails(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { gist: '', details: [] };
  const pieces = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if ('。！？!?；;\n'.includes(ch)) {
      const piece = raw.slice(start, i + 1).trim();
      if (piece) pieces.push(piece);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) pieces.push(tail);
  if (!pieces.length) return { gist: raw, details: [] };
  return { gist: pieces[0], details: pieces.slice(1) };
}

function safeJsonMeta(db, key) {
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(String(key));
    return row ? row.value : null;
  } catch {
    return null;
  }
}

function eventCount(db) {
  const fromMeta = Number(safeJsonMeta(db, 'event_count'));
  if (Number.isFinite(fromMeta) && fromMeta > 0) return fromMeta;
  try {
    return Number(db.prepare('SELECT COUNT(*) AS c FROM events').get()?.c) || 0;
  } catch {
    return 0;
  }
}

function tokenDf(db, token) {
  try {
    return Number(db.prepare('SELECT COUNT(*) AS c FROM event_tokens WHERE token = ?').get(token)?.c) || 0;
  } catch {
    return 0;
  }
}

function collectVisible(visible) {
  const ids = new Set();
  const contents = new Set();
  const list = Array.isArray(visible) ? visible : (visible && Array.isArray(visible.items) ? visible.items : []);
  for (const item of list) {
    if (item == null) continue;
    if (typeof item === 'string') {
      const s = item.trim();
      if (s) ids.add(s);
      continue;
    }
    if (typeof item !== 'object') continue;
    for (const field of ['id', 'messageId', 'message_id']) {
      if (item[field] != null && String(item[field]).trim()) ids.add(String(item[field]).trim());
    }
    if (Array.isArray(item.sourceIds)) {
      for (const id of item.sourceIds) if (id != null && String(id).trim()) ids.add(String(id).trim());
    }
    const text = String(item.text ?? item.gist ?? item.plain ?? '').trim();
    if (text) {
      const t = Number(item.time ?? item.ts ?? item.at ?? 0);
      contents.add(t ? `${t}|${text}` : `|${text}`);
    }
  }
  return { ids, contents };
}

function isVisibleEvent(event, mentions, visible) {
  if (!visible || (!visible.ids.size && !visible.contents.size)) return false;
  for (const m of mentions) {
    if (visible.ids.has(String(m.message_id))) return true;
  }
  for (const m of mentions) {
    if (visible.ids.has(String(m.event_id))) return true;
  }
  const summary = String(event.gist ?? event.summary ?? '').trim();
  if (!summary) return false;
  if (visible.contents.has(`|${summary}`)) return true;
  for (const m of mentions) {
    const at = Number(m.at) || 0;
    if (visible.contents.has(`${at}|${summary}`)) return true;
  }
  return false;
}

const FALLBACK_VALUE_RE = /(?:[0-9零一二两三四五六七八九十百千万几半]+\s*(?:点(?:半|钟)?|月份?|[号日]|年|周|天|小时|分钟|秒钟?|个|次|块|元|岁|层|楼|斤|公斤|公里|人|只|本|台|张|瓶|包|件|杯|碗|盒|支|把|位|份|盆|箱|袋|罐|桶|壶|盘|碟|束|朵|棵|双|套|批|堆|串|颗|粒|片|根|条)|(?:周|星期)[一二三四五六日天]|今天|明天|昨天|前天|后天|今晚|明晚|昨晚|今早|明早|今年|去年|明年|上个月|下个月|这个月|上周|下周|这周|本周|月底|月初|上午|下午|中午|早上|晚上|凌晨|傍晚|周末)/g;

function stripFallbackValues(text) {
  return String(text ?? '').replace(FALLBACK_VALUE_RE, ' ');
}

function oldExclusiveFallbackTokens(queryText, oldGist, newGist, dfOf, rareLimit) {
  // Questions explicitly asking for the latest/final version want the
  // replacement, not a superseded old wording.
  if (/(?:最后|最终|后来|最新).{0,14}(?:定|选|安排|结果|说法|版本|怎么|什么)/.test(String(queryText ?? ''))) return [];
  const qTokens = meaningfulTokens(queryText);
  if (!qTokens.size) return [];
  const oldTokens = meaningfulTokens(stripFallbackValues(oldGist));
  const newTokens = meaningfulTokens(stripFallbackValues(newGist));
  const out = [];
  for (const token of qTokens) {
    if (!oldTokens.has(token) || newTokens.has(token)) continue;
    const df = Number(dfOf(token)) || 0;
    if (df <= 0 || df > rareLimit) continue;
    out.push(token);
  }
  return out;
}

// ── R5 topic-followups ──────────────────────────────────────────────────────
// A recalled old wording may be followed by a later explicit change/decision
// on the same matter. The change-cue vocabulary mirrors store.mjs (with a few
// ordinary daily additions) and forget commands are never updates.
const UPDATE_FORGET_RE = /(?:忘掉|忘了吧|忘了那|别记(?!岔|错|混)|不要记|不用记|别再提|不用提|删掉|删了|删除|翻篇)/;
const UPDATE_CHANGE_RE = /(?:改(?:到|成|为|在|去|来|放在|放到|一下|了|过|口|主意|期|约|正|错|掉|换|用|做|叫|借|交|送|给|还|发|寄|带|拿|放|收|留|当|作|吃|喝|看|听|学|练|穿|戴|买|卖|选|约|定|排|挪|搬)|更正|纠正|修改|更改|调整|调换|更换|替换|换成|换到|换为|换在|换个|换作|换用|换掉|换了|换过|换去|挪到|挪在|挪成|挪去|搬到|搬去|移到|移去|调到|调成|调去|推迟|延期|延后|顺延|往后推|推到|延到|提前(?![0-9零一二两三四五六七八九十半几]+\s*(?:天|日|周|星期|小时|分钟|个月|年)(?:再|去|来|到|做|办|确认|准备|买|订|通知)?)|提至|取消|作罢|不要了|不用了|不去了|不来了|不买了|不吃了|不做了|不办了|不参加了|不弄了|不看了|不选了|不去(?:了|啦)|不(?:去|来|买|吃|做|办|用|要|参加|弄|看|选|玩|上课|上班|出门|开始|继续|打算|准备|再|想)[^，。！？；,.;!?]{0,8}了|现在是|现在改|现在定|现在确定|现在按|如今是|目前是|其实是|其实(?:停|放|在|改|换|去|来|买|吃|做|要|不|没|已经|让|叫|选)|实际上|事实上|记错了|说错了|搞错了|弄错了|记混了|说岔了|口误|说反了|写错了|重新定|重新安排|重新约|重定|重约|重新(?:选|订|买|安排)|新安排|新的安排|新说法|新的说法|最?新(?:说法|安排|版本|决定)|更正一下|最后定|最终定|定下来|定成|定为|拍板|定稿|确定下来|现在确定了|还是选|还是按|还是用|还是吃|还是去|还是买|还是定|说到底还是|就按|按这个|就这么|别记岔|这回听我的|这次听我的|听我的|先按|选的是|后来(?:定|改|换|决定|是)|最终(?:是|版本|定|改|换|选|拍板)|最后(?:是|定|改|选|还是)|结果是|结果就是|(?:还是|发现|想了想|觉得)[^。！？；]{0,12}更合适|按[^。！？；]{1,40}?(?:办|来)|拿[^，。！？；,.;!?]{1,12}吧|敲定|说定|落定|定下|定在|就定|定了|决定了|决定(?:在|到|去|用|按|选|吃|买|换|改|把)|最终决定|最后决定|变成|变为|挪进|搬进|移进|改放|挪放|搬放|移放)/;
const UPDATE_NOT_IS_RE = /(?<!是)不是[^。！？；\n]{1,24}?(?:而是|(?<![还于但可])是)|并非[^。！？；\n]{1,24}?(?:而是|(?<![还于但可])是)/;
// Later progress/result states on the same subject count as an update even
// without explicit correction wording (e.g. a broken part was replaced/fixed).
const UPDATE_PROGRESS_RE = /(?:配到|配好|配完|修好|修完|修上|买好|买到|找到|找回|装好|装上|换好|换新|弄好|做好|做完|办好|办完|搞定|解决|治好|补好|补上|补齐|粘好|粘上|洗好|洗完|洗干净|晒好|晒干|收好|放好|收到|拿到|取到|领到|寄到|送到|到货|到账|恢复|好转|痊愈|康复|缓解|回来了|通过|成功|结束|完成|校正好|校正完|调整好|调好|拧紧|拧好|浇好|浇透|擦好|擦干净|清理好|收拾好|整理好|煮好|炒好|炖好|烘好|晾干|烘干|接上|接通|通好|改好|重做|重配|重买|重装|病好|退烧|消肿|结痂|长好|愈合|变好)/;

const TOPIC_TIME_RE = /(?:大概|大约|约|差不多|将近|快)?\s*(?:[0-9零一二两三四五六七八九十百千万几半]+)\s*(?:个)?\s*(?:多|来)?\s*(?:季度|星期|礼拜|周|个月|月|年|天|日|号|小时|分钟|秒钟?|点(?:半|钟)?)(?:前|以前|之后|以后|左右|多|来)?|(?:上|下|这|那|本|前|后|去|明|今|昨|一)(?:个)?(?:周|月|年|天|日|晚|早)|(?:周|星期)[一二三四五六日天]|上午|下午|中午|早上|晚上|凌晨|傍晚|白天|夜里|半夜|周末|月底|月初|平时|刚才|刚刚|最近|之前|以前|以后|后来|最后|原本|原来|本来|当时|现在|目前|其实|早先|那阵子|前阵子|这阵子|这会儿|那会儿|这次|上次|下回|这回|一开始|最终|说到底|前几天|前不久|不久前|这两天|这几天|那阵|一阵子?|多久|大概|大约|左右|差不多|一阵/g;
const TOPIC_TIME_TOKEN_RE = /^(?:今天|明天|昨天|前天|后天|今晚|明晚|昨晚|今早|明早|今年|去年|明年|这|那|上|下|本|前|后|去|明|今|昨|一)[个]?(?:周|月|年|天|日|晚|早)$|^(?:周|星期)[一二三四五六日天]$|^(?:上午|下午|中午|早上|晚上|凌晨|傍晚|白天|夜里|半夜|周末|月底|月初|平时|刚才|刚刚|最近|之前|以前|以后|后来|最后|原本|原来|本来|当时|现在|目前|其实|早先|前阵|阵子|这会儿|那会儿|这次|上次|下回|这回|开始|最终|到底|大概|大约|左右|差不多|一阵|多久|几天|多天|多年|小时|分钟|点钟?|点半|礼拜|一整天)$/;
const TOPIC_NUMBER_UNIT_RE = /^[0-9零一二两三四五六七八九十百千万几半]+(?:点|号|日|月|年|周|天|小时|分钟|秒|个|次|块|元|岁|层|楼|斤|公斤|公里|人|只|本|台|张|瓶|包|件|杯|碗|盒|支|把|位|份|盆|箱|袋|罐|桶|壶|盘|碟|束|朵|棵|双|套|批|堆|串|颗|粒|片|根|条|页|章|节)$/;
const TOPIC_GENERIC_TOKENS = new Set([
  '放在', '放到', '搬到', '搬去', '收在', '搁在', '改到', '改成', '改为', '改在', '换成', '换到',
  '换为', '挪到', '调到', '推到', '移到', '打算', '准备', '计划', '决定', '确定', '最后', '最终',
  '后来', '现在', '目前', '其实', '应该', '可能', '觉得', '知道', '记得', '告诉', '说过', '提过',
  '说起', '起来', '想起', '想起来', '听说', '听到', '看到', '忙活', '当时', '那会儿', '这会儿',
  '印象', '细节', '具体', '清楚', '样子', '一起', '完成', '做过', '有点', '安排', '说法', '版本',
  '新的', '旧事', '事情', '东西', '地方', '时候', '地点', '位置', '状态', '情况', '意思', '问题',
  '结果', '内容', '主题', '话题', '更新', '修改', '调整', '换掉', '取消', '推迟', '延期', '提前',
  '定了', '定在', '约在', '约好', '说好', '商量', '讨论', '反复', '合适', '更合适', '这样', '那样',
  '这么', '那么', '那个', '这个', '这些', '那些', '一下', '一个', '一些', '一点', '一直', '一样',
  '一般', '比较', '非常', '特别', '确实', '实在', '还有', '以及', '或者', '但是', '可是', '不过',
  '因为', '所以', '然后', '如果', '虽然', '而且', '已经', '可以', '必须', '肯定', '需要', '不用',
  '不要', '不能', '不会', '还是', '就是', '而是', '不是', '实际上', '事实上', '如今', '原本',
  '原来', '本来', '刚才', '刚刚', '最近', '平时', '早先', '那阵子', '前阵子', '这次', '上次', '下回',
  '这回', '一开始', '说到底', '反正', '重新', '拍板', '定稿', '定下来', '定成', '定为', '敲定',
  '说定', '落定', '更正', '纠正', '更改', '调换', '更换', '替换', '作罢', '算账', '过来', '回来',
  '出来', '起来', '下来', '上去', '下去', '进去', '出去', '开始', '结束', '结束', '办完', '弄完',
]);

function hasUpdateCue(text) {
  const s = String(text ?? '');
  if (!s.trim()) return false;
  if (UPDATE_FORGET_RE.test(s)) return false;
  if (UPDATE_CHANGE_RE.test(s) || UPDATE_NOT_IS_RE.test(s)) return true;
  if (UPDATE_PROGRESS_RE.test(s)) return true;
  if (/(?:想了想|反复想|考虑过|考虑了一下|比较过|比较了一下|权衡)/.test(s) && /还是/.test(s)) return true;
  if (/(?:最后|最终|讨论完|商量完|比较完|讨论后|商量后)/.test(s) && /选(?:了|的是)/.test(s)) return true;
  return false;
}

function topicTokensOf(text) {
  const stripped = String(text ?? '').replace(TOPIC_TIME_RE, ' ');
  const out = new Set();
  for (const token of meaningfulTokens(stripped)) {
    if (String(token).length < 2) continue;
    if (/^[0-9]+$/.test(token)) continue;
    if (TOPIC_GENERIC_TOKENS.has(token)) continue;
    if (TOPIC_TIME_TOKEN_RE.test(token)) continue;
    if (TOPIC_NUMBER_UNIT_RE.test(token)) continue;
    if (/^[的了呢吗吧啊呀哦嗯啦嘛么]+$/.test(token)) continue;
    out.add(token);
  }
  return out;
}

// Same-topic facts should be presented newest first when both are returned.
function sameRecallTopic(a, b) {
  const ta = meaningfulTokens(`${a?.gist ?? ''} ${(a?.details ?? []).join(' ')}`);
  const tb = meaningfulTokens(`${b?.gist ?? ''} ${(b?.details ?? []).join(' ')}`);
  if (!ta.size || !tb.size) return false;
  let shared = 0;
  for (const token of ta) if (tb.has(token)) shared += 1;
  const minSize = Math.min(ta.size, tb.size);
  if (shared >= 3 && shared / minSize >= 0.5) return true;
  return shared >= 2 && minSize <= 3 && shared / minSize >= 0.67;
}

function orderSameTopicNewestFirst(items) {
  if (!Array.isArray(items) || items.length < 2) return items;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < items.length && !changed; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        if ((Number(items[j]?.at) || 0) <= (Number(items[i]?.at) || 0)) continue;
        if (!sameRecallTopic(items[i], items[j])) continue;
        const [newer] = items.splice(j, 1);
        items.splice(i, 0, newer);
        changed = true;
        break;
      }
    }
  }
  return items;
}

const RELEVANCE_EXTRA_GENERIC = new Set([
  '一句', '两句', '几句', '一番', '很久', '好久', '多久', '半天', '一阵', '会儿', '那会', '这会',
  '件事', '件事儿', '那事', '这事', '那些事', '这些事', '小事', '大事', '旧事', '往事', '回事', '事儿', '旧闻',
  '什么', '怎样', '怎么', '为何', '还记',
  '问过', '还问', '提起', '谈到', '说过', '聊过', '问问', '说说', '讲讲', '聊聊', '记得吗',
  '知道吗', '记不记得', '忘了没', '还记得', '想不起来', '想得起来', '有没有', '是不是', '能不能',
  '可不可以', '对不对', '好不好', '可以吗', '行不行', '问问看', '说说看', '讲讲看', '看看',
]);
// Everyday words that appear all over daily chat. Sharing one of these alone
// is not a reason to bring up an old story unless the current line is asking
// about something from before.
const EVERYDAY_WORDS = new Set(`
老板 同事 同学 朋友 家人 邻居 店员 阿姨 叔叔 师傅 司机 老师 医生 护士 学生 员工 客人 顾客 孩子 妈妈 爸爸
哥哥 姐姐 弟弟 妹妹 爷爷 奶奶 老公 老婆 对象 手机 电脑 电视 冰箱 空调 桌子 椅子 沙发 衣服 裤子 裙子 鞋子
袜子 帽子 眼镜 书包 钱包 钥匙 耳机 充电器 充电线 水杯 杯子 碗 盘子 筷子 勺子 锅 米饭 面条 面包 早饭 午饭
晚饭 水果 苹果 香蕉 牛奶 咖啡 茶水 零食 快递 包裹 文件 本子 照片 镜子 雨伞 灯泡 风扇 电池 遥控器 相机
公司 学校 医院 超市 商场 食堂 图书馆 公园 车站 小区 楼下 楼上 家里 房间 客厅 卧室 厨房 卫生间 阳台
门口 路口 街角 路边 店里 天气 下雨 下雪 晴天 阴天 温度 周末 假期 节日 生日 早上 中午 下午 晚上 夜里
今天 明天 昨天 现在 刚才 最近 平时 地铁 公交 出租车 火车 飞机 上班 下班 加班 上课 下课 吃饭 睡觉 起床 休息 散步 运动 跑步 逛街
聊天 说话 工作 学习 开会 打车 坐车 开车 排队 迟到 请假 出差 旅游 搬家 打扫 收拾 整理 洗衣 做饭 点外卖
看剧 电影 游戏 音乐 拍照 东西 事情 时候 地方 大家 问题 情况 意思 感觉 告诉 知道 记得
手机壳 手机屏幕 充电宝 插座 开关 遥控 电梯 楼梯 楼道 走廊 地板 窗帘 被子 枕头 毛巾 牙刷 牙膏 洗发水
外套 大衣 毛衣 衬衫 短裤 牛仔裤 连衣裙 运动鞋 拖鞋 手套 围巾 口罩 手表 戒指 项链 化妆品 口红 香水
包子 馒头 饺子 面条 米粉 稀饭 豆浆 油条 火锅 烧烤 奶茶 饮料 矿泉水 啤酒 白酒 鸡蛋 青菜 白菜 土豆
番茄 西红柿 黄瓜 辣椒 萝卜 蘑菇 豆腐 猪肉 牛肉 羊肉 鸡肉 海鲜 虾 鱼 苹果 橙子 葡萄 西瓜 草莓 桃子
香蕉 梨 橘子 柠檬 芒果 核桃 花生 瓜子 糖果 蛋糕 饼干 巧克力 雪糕 冰淇淋 蜂蜜 酱油 醋 盐 糖 食用油
猫 狗 宠物 花草 绿植 花瓶 垃圾桶 拖把 扫把 抹布 衣架 衣柜 抽屉 书柜 书架 鞋柜 床单 被套 地毯
早市 夜市 路口 街口 胡同 巷子 小区 单元 门卫 保安 物业 快递柜 门禁 摄像头 电梯口 地下室 车库 停车位
上班 下班 加班 值班 开会 出差 请假 迟到 早退 面试 入职 离职 跳槽 加薪 发工资 交房租 还房贷 交电费
做饭 洗碗 洗衣服 晒衣服 收衣服 拖地 扫地 擦桌子 倒垃圾 买菜 逛街 网购 下单 退货 换货 取快递 寄快递
排队 等车 坐车 开车 骑车 走路 跑步 散步 爬山 游泳 打球 健身 唱歌 跳舞 看电影 看电视 玩手机 刷视频 听歌
聊天 视频通话 打电话 发消息 回消息 睡觉 午睡 起床 熬夜 做梦 洗澡 刷牙 洗脸 化妆 理发 剪头发
晒太阳 吹风 淋雨
节气 春节 中秋 端午 国庆 元旦 圣诞 新年 假期 周末 工作日 周一 周二 周三 周四 周五 周六 周日
上午 下午 傍晚 半夜 凌晨 清晨 白天 黑夜 昨天 前天 明天 后天 大后天 上周 下周 上个月 下个月 今年 去年
`.trim().split(/\s+/).filter(Boolean));

function isEverydaySharedToken(token) {
  const t = String(token ?? '');
  if (!t) return true;
  if (EVERYDAY_WORDS.has(t)) return true;
  if (isCommonSharedToken(t)) return true;
  if (RELEVANCE_EXTRA_GENERIC.has(t)) return true;
  if (TOPIC_GENERIC_TOKENS.has(t)) return true;
  if (TOPIC_TIME_TOKEN_RE.test(t)) return true;
  if (TOPIC_NUMBER_UNIT_RE.test(t)) return true;
  if (STOP_WORDS.has(t)) return true;
  return false;
}

function asksAboutPast(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  const compact = s.replace(/[\s，。！？,.!?~～]/g, '');
  if (compact.length <= 3) return true;
  if (/\s/.test(s) && !/[，。！？,.!?；;]/.test(s)) {
    const parts = s.split(/\s+/).filter(Boolean);
    if (parts.length >= 2 && parts.every((part) => part.length <= 6)) return true;
  }
  if (/[?？]/.test(s)) return true;
  if (/(?:吗|呢|嘛|么|没|没有|不)\s*[。！!]?$/.test(s)) return true;
  if (/(?:谁|哪|哪里|哪儿|哪个|哪些|什么|啥|怎么|怎样|为什么|为何|什么时候|多少|几点|几个|几天|多久|是不是|有没有|能不能|会不会|要不要|对不对|好不好|可不可以|还记得|记得吗|记不记得|忘了没|忘没忘|说过|提过|问过|聊过|以前|之前|上次|上回|那次|那天|当时|后来|原来|曾经|说过什么|说过啥)/.test(s)) return true;
  return false;
}
function isRelevanceToken(token) {
  const t = String(token ?? '');
  if (!t) return false;
  if (RELEVANCE_EXTRA_GENERIC.has(t)) return false;
  if (isCommonSharedToken(t)) return false;
  if (TOPIC_GENERIC_TOKENS.has(t)) return false;
  if (TOPIC_TIME_TOKEN_RE.test(t)) return false;
  if (TOPIC_NUMBER_UNIT_RE.test(t)) return false;
  return true;
}

function rowEvent(row) {
  const event = {
    id: row.id,
    conversation_key: row.conversation_key,
    first_at: Number(row.first_at),
    last_at: Number(row.last_at),
    gist: row.gist ?? row.summary,
    summary: row.gist ?? row.summary,
    kind: row.kind,
    status: row.status,
    speaker: row.speaker,
    speaker_id: row.speaker_id ? String(row.speaker_id) : '',
    pinned: Number(row.pinned) || 0,
    replaced_by: row.replaced_by ? String(row.replaced_by) : '',
    origin: row.origin || 'message',
  };
  // M4-R2: keep optional expiry fields when a newer schema provides them so
  // shouldFade can share isProtectedEvent's "never forget" check.
  for (const field of ['expires_at', 'expiresAt', 'expireAt', 'expires', 'due_at', 'dueAt', 'until', 'unexpired', 'tags']) {
    if (row[field] !== undefined && row[field] !== null) event[field] = row[field];
  }
  return event;
}

function getEvent(db, id) {
  try {
    const row = db.prepare('SELECT * FROM events WHERE id = ?').get(String(id));
    return row ? rowEvent(row) : null;
  } catch {
    return null;
  }
}

function getMentions(db, eventId) {
  try {
    return db.prepare(
      'SELECT message_id, conversation_key, at, speaker, local_date FROM mentions WHERE event_id = ? ORDER BY at ASC, message_id ASC'
    ).all(String(eventId));
  } catch {
    return [];
  }
}

function distinctDayCount(mentions) {
  const days = new Set();
  for (const m of mentions) if (m.local_date) days.add(String(m.local_date));
  return days.size || 1;
}

const RETELL_CACHE = new WeakMap();
function cachedEventHasOtherDayMention(store, event, mentions) {
  const db = store?.db;
  if (!db) return false;
  const version = `${Number(store.eventCount) || 0}:${Number(store.lastAt) || 0}`;
  let entry = RETELL_CACHE.get(db);
  if (!entry || entry.version !== version) {
    entry = { version, map: new Map() };
    RETELL_CACHE.set(db, entry);
  }
  const id = String(event?.id ?? '');
  if (!id) return eventHasOtherDayMention(db, event, event.conversation_key, mentions);
  if (entry.map.has(id)) return entry.map.get(id);
  const result = eventHasOtherDayMention(db, event, event.conversation_key, mentions);
  entry.map.set(id, result);
  return result;
}

function shouldFade(event, mentions, now, pinned, store = null) {
  if (pinned) return false;
  // M4-R2: use the same never-forget judgment as sealed eligibility.
  if (isProtectedEvent(event, { mentions, store, now })) return false;
  const age = Number(now) - Number(event.last_at);
  if (!Number.isFinite(age)) return false;
  const isGroup = String(event.conversation_key).startsWith('group:');
  const threshold = isGroup ? 180 * DAY_MS : 365 * DAY_MS;
  if (age <= threshold) return false;
  if (distinctDayCount(mentions) >= 2) return false;
  // M4 merge: a re-telling on another day keeps the old event recallable too
  // (the same protection that blocks sealing in nightly sweep).
  if (cachedEventHasOtherDayMention(store, event, mentions)) return false;
  return true;
}

function scoreCandidate(event, tokenSet, qEntries, rareLimit, cfg) {
  let shared = 0;
  let sharedWeight = 0;
  let rareShared = 0;
  for (const entry of qEntries) {
    if (!tokenSet.has(entry.token)) continue;
    shared += 1;
    sharedWeight += entry.idf;
    const isRare = entry.rare !== undefined ? entry.rare : entry.df <= rareLimit;
    if (isRare) rareShared += 1;
  }
  if (shared === 0 || rareShared < cfg.minRareShared) {
    if (!(cfg.minTotalShared && shared >= cfg.minTotalShared)) return null;
  }
  const coverage = sharedWeight / Math.max(1e-9, cfg.totalIdf);
  if (coverage < cfg.minCoverage) return null;
  const base = coverage * sharedWeight * (1 + 0.08 * Math.min(rareShared, 6));
  const ageDays = Math.max(0, (Number(cfg.now) - Number(event.last_at)) / DAY_MS);
  const recency = 1 / (1 + ageDays / 240);
  let score = base * (1 + cfg.recencyWeight * recency);
  if (event.pinned) score *= 1.35;
  return { score, coverage, shared, rareShared };
}

function searchLegacy(store, { key, text, now, ownerKey = '', hidden = null }) {
  const k = String(key || '');
  if (!k.startsWith('private:')) return [];
  const explicit = ownerKey ? String(ownerKey) : '';
  const ownerPrivate = explicit
    || store?.ownerKey
    || (store?.options?.ownerQQ ? `private:${String(store.options.ownerQQ)}` : '');
  if (!ownerPrivate || k !== ownerPrivate) return [];
  let rows = [];
  try {
    rows = store.db.prepare("SELECT * FROM legacy WHERE conversation_key = ? ORDER BY COALESCE(at, 0) DESC, COALESCE(id, '') ASC").all(k);
  } catch {
    return [];
  }
  if (!rows.length) return [];
  const qTokens = meaningfulTokens(text);
  if (!qTokens.size) return [];
  const qTopicTokens = [...qTokens].filter(isRelevanceToken);
  if (!qTopicTokens.length) return [];
  const out = [];
  for (const row of rows) {
    const legacyText = String(row.text ?? '');
    if (typeof hidden === 'function' && (
      hidden({ key: k, at: Number(row.at) || NaN, text: legacyText, messageId: String(row.id ?? '') })
      || hidden({ key: k, text: legacyText })
    )) continue;
    const tokens = meaningfulTokens(legacyText);
    let shared = 0;
    let sharedTopic = 0;
    for (const t of qTokens) if (tokens.has(t)) shared += 1;
    for (const t of qTopicTokens) if (tokens.has(t)) sharedTopic += 1;
    const direct = String(text ?? '').trim().length >= 2 && legacyText.includes(String(text ?? '').trim());
    if (!direct && (shared < 2 || sharedTopic < 1)) continue;
    const origin = String(row.origin || row.label || '来源不明') || '来源不明';
    const date = localDateString(Number(row.at) || Number(now), store?.options?.timeZone || 'Europe/London');
    out.push({
      kind: 'knowledge',
      gist: legacyText,
      details: splitGistDetails(legacyText).details,
      at: Number(row.at) || 0,
      speaker: 'unknown',
      sourceIds: [String(row.id ?? row.label ?? legacyText)],
      origin,
    });
  }
  return out;
}

function speakerLabel(speaker) {
  return { owner: '主人', self: 'Denia', other: '对方', unknown: '不确定' }[String(speaker || 'unknown')] || '不确定';
}

function enforceBudget(items, maxChars, timeZone = 'Europe/London') {
  if (maxChars === undefined || maxChars === null || !Number.isFinite(Number(maxChars))) return items;
  const limit = Math.max(0, Math.floor(Number(maxChars)));
  const out = [];
  let used = 0;
  for (const item of items) {
    const gist = String(item.gist ?? '');
    const details = Array.isArray(item.details) ? item.details.map((d) => String(d ?? '')) : [];
    const date = localDateString(Number(item.at), timeZone);
    const who = speakerLabel(item.speaker);
    const baseCost = date.length + who.length;
    const bodyLen = gist.length + details.reduce((sum, d) => sum + d.length, 0);
    const cost = baseCost + bodyLen;
    const remaining = limit - used;
    if (out.length > 0 && cost > remaining) break;
    if (cost <= remaining) {
      out.push(item);
      used += cost;
      if (used >= limit) break;
      continue;
    }
    if (out.length === 0) {
      const available = remaining - baseCost;
      if (available <= 0) break;
      let budget = available;
      let nextGist = gist;
      const nextDetails = [];
      if (nextGist.length > budget) {
        nextGist = nextGist.slice(0, budget);
        budget = 0;
      } else {
        budget -= nextGist.length;
        for (const d of details) {
          if (budget <= 0) break;
          if (d.length <= budget) {
            nextDetails.push(d);
            budget -= d.length;
          } else {
            nextDetails.push(d.slice(0, budget));
            budget = 0;
          }
        }
      }
      if (nextGist || nextDetails.length) {
        out.push({ ...item, gist: nextGist, details: nextDetails });
      }
    }
    break;
  }
  return out;
}

function _probeFallbackDb(args) {
  if (args?.db && typeof args.db.prepare === 'function') {
    return { db: args.db, options: args.options || {} };
  }
  const file = args?.dbPath || args?.path || '';
  if (!file || !fs.existsSync(file)) return null;
  try {
    const db = new DatabaseSync(path.resolve(String(file)), { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000');
    return { db, options: { dbPath: file, ...(args || {}) }, _temp: db };
  } catch {
    return null;
  }
}

function createM4Context(store, args = {}) {
  const opts = args && typeof args === 'object' ? args : {};
  const sealedDisabled = opts.sealedEnabled === false || opts.enableSealed === false || opts.sealed === false ||
    opts.sealed?.enabled === false || opts.memoryV2?.sealed === false || opts.memoryV2?.sealed?.enabled === false;
  const forgetDisabled = opts.forgetEnabled === false || opts.enableForget === false || opts.forget === false ||
    opts.forget?.enabled === false || opts.memoryV2?.forget === false || opts.memoryV2?.forget?.enabled === false;
  const fadeEnabled = opts.fade === true || opts.enableFade === true || opts.fade?.enabled === true ||
    opts.memoryV2?.fade === true || opts.memoryV2?.fade?.enabled === true ||
    (opts.memoryV2?.fade === undefined && FADE_DEFAULT_ENABLED === true);
  const sealedConfig = { enabled: !sealedDisabled };
  const forgetConfig = { enabled: !forgetDisabled };
  const baseOpts = {
    stateDir: opts.stateDir,
    sealedFile: opts.sealedFile || opts.sealed?.file || opts.sealed?.sealedFile,
    dbPath: store?.dbPath || opts.dbPath,
    historyFile: store?.options?.historyFile || opts.historyFile,
    ownerQQ: opts.ownerQQ || store?.options?.ownerQQ,
    timeZone: opts.timeZone || store?.options?.timeZone,
    log: opts.log,
    store,
    memoryV2: opts.memoryV2,
    sealed: sealedConfig,
    forget: forgetConfig,
  };
  const sealed = typeof opts.sealed?.isHidden === 'function'
    ? opts.sealed
    : (typeof opts.sealedInstance?.isHidden === 'function'
      ? opts.sealedInstance
      : (typeof opts.__sharedSealed?.isHidden === 'function'
        ? opts.__sharedSealed
        : createSealed(baseOpts)));
  const checker = typeof opts.__sharedHiddenChecker === 'function'
    ? opts.__sharedHiddenChecker
    : createHiddenChecker(baseOpts);
  const fade = typeof opts.fade?.stateOf === 'function'
    ? opts.fade
    : (typeof opts.fadeInstance?.stateOf === 'function'
      ? opts.fadeInstance
      : createFade({ ...baseOpts, store }));
  const hasCustomSealed = typeof opts.sealed?.isHidden === 'function' || typeof opts.sealedInstance?.isHidden === 'function';
  const status = hasCustomSealed && typeof sealed.status === 'function' ? sealed.status() : { unreadable: false };
  const checkerUnreadable = typeof checker.unreadable === 'function' && checker.unreadable();
  return {
    sealed,
    fade,
    checker,
    sealedEnabled: !sealedDisabled,
    forgetEnabled: !forgetDisabled,
    fadeEnabled,
    memoryV2: baseOpts.memoryV2,
    unreadable: Boolean(status?.unreadable || checkerUnreadable),
  };
}

export function recallWithStore(store, args = {}, { forSearch = false, deferBudget = false } = {}) {
  if (!args?.__recallMode) {
    const baseArgs = { ...args, __recallMode: 'base' };
    const base = recallWithStore(store, baseArgs, { forSearch, deferBudget });
    const hasBaseEvent = (base?.items || []).some((it) => it.kind !== 'impression' && it.origin !== 'open-items');
    if (hasBaseEvent) return base;
    const single = recallWithStore(store, { ...args, __recallMode: 'single' }, { forSearch, deferBudget });
    const hasSingleEvent = (single?.items || []).some((it) => it.kind !== 'impression' && it.origin !== 'open-items');
    if (hasSingleEvent || !(base?.items || []).length) return single;
    return base;
  }
  const singlePass = args.__recallMode === 'single';
  const { key, text, now, maxChars, visible } = args;
  const queryText = String(text ?? '').trim();
  if (!key || queryText.length < 2) return { items: [] };
  const db = store.db;
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const keyString = String(key);
  const timeZone = store?.options?.timeZone || 'Europe/London';
  // M4: sealed list first (fail closed when unreadable), then fade, then old v2 events.
  const m4 = createM4Context(store, args);
  if (m4.unreadable && (m4.sealedEnabled || m4.forgetEnabled)) return { items: [] };
  const m4Hidden = (record) => m4.checker(record);
  const m4TextHidden = (record) => {
    if (m4Hidden(record)) return true;
    const text = String(record?.text ?? record?.gist ?? '');
    if (!text || typeof m4.checker.isTextHidden !== 'function') return false;
    const key = record?.key ?? record?.conversationKey ?? record?.conversation_key ?? '';
    const atRaw = Number(record?.at);
    const at = Number.isFinite(atRaw) ? atRaw : NaN;
    return m4.checker.isTextHidden(text, key, at);
  };
  const ownerPrivateKey = String(store?.ownerKey || (store?.options?.ownerQQ ? `private:${String(store.options.ownerQQ)}` : '')).trim(); // [M5]
  const openRecallRaw = []; // M3: fetch open items for plan/recent-major queries only
  try {
    const openItems = openItemsForRecall(store, { timeZone, log: args.log });
    if (openItems && typeof openItems.forRecall === 'function') {
      openRecallRaw.push(...(openItems.forRecall({ key: keyString, text: queryText, now: nowMs }) || []));
    }
  } catch {}
  // Personal owner information (health, medication, family changes, income,
  // residence/building address...) is only shown in the owner's private chat.
  const openRecall = openRecallRaw.filter((item) => {
    if (keyString === ownerPrivateKey) return true;
    if (String(item?.speaker || '') !== 'owner') return true;
    return !isPersonal(String(item?.gist ?? ''));
  });
  // M3: open items always lead; M4: impressions come last (after ordinary old
  // facts and M5 profile/self additions, which appendM5Items inserts later).
  const finalize = (items) => {
    let out = [...(openRecall.length ? openRecall : []), ...(Array.isArray(items) ? items.slice() : [])];
    if (m4.sealedEnabled && typeof m4.sealed.impressions === 'function') {
      try {
        const imps = m4.sealed.impressions({ key: keyString, now: nowMs, query: queryText, limit: 1 }) || [];
        if (imps.length) {
          const imp = imps[0];
          const impGist = String(imp.gist ?? '');
          if (!(keyString !== ownerPrivateKey && String(imp.speaker || '') === 'owner' && isPersonal(impGist))) {
            out.push({
              kind: 'impression',
              gist: impGist,
              details: [],
              at: Number(imp.at) || 0,
              speaker: imp.speaker || 'unknown',
              sourceIds: [],
              origin: 'sealed',
            });
          }
        }
      } catch {}
    }
    return { items: deferBudget ? out : enforceBudget(out, maxChars, timeZone) };
  };
  const m4ListActive = m4.checker.hasEntries();
  const finish = finalize;
  const cfg = {
    minRareShared: singlePass ? 1 : 2,
    minTotalShared: 0,
    minCoverage: forSearch ? 0.12 : 0.16,
    recencyWeight: forSearch ? 0.10 : 0.14,
    now: nowMs,
  };
  const N = eventCount(db);
  if (N <= 0) {
    const items = forSearch ? searchLegacy(store, { key: keyString, text: queryText, now: nowMs, ownerKey: args.ownerKey || '', hidden: m4TextHidden }) : [];
    return finalize(items);
  }
  const rareLimit = Math.max(8, Math.ceil(N * 0.002));
  const qTokens = meaningfulTokens(queryText);
  if (!qTokens.size) return finalize([]);
  // Rarity is measured inside this conversation for the single-word pass: a
  // word appearing in only a few of her recorded events is specific enough to
  // trigger recall on its own; everyday words repeated across many events stay
  // below that bar. The base pass keeps the original two-rare-word behavior.
  const localDfMap = new Map();
  if (singlePass) {
    let convTotal = 0;
    try {
      convTotal = Number(db.prepare('SELECT COUNT(*) AS c FROM events WHERE conversation_key = ?').get(keyString)?.c) || 0;
    } catch {
      convTotal = 0;
    }
    const convRareLimit = Math.min(8, Math.max(2, Math.ceil(Math.max(1, convTotal) * 0.01)));
    const convRareShare = Math.max(2, Math.floor(Math.max(1, convTotal) * 0.1));
    const localTokenList = [...qTokens];
    for (let i = 0; i < localTokenList.length; i += 120) {
      const chunk = localTokenList.slice(i, i + 120);
      const ph = chunk.map(() => '?').join(', ');
      try {
        const rows = db.prepare(
          `SELECT token, COUNT(*) AS c FROM event_tokens
            WHERE conversation_key = ? AND token IN (${ph}) GROUP BY token`
        ).all(keyString, ...chunk);
        for (const row of rows) localDfMap.set(String(row.token), Number(row.c) || 0);
      } catch {}
    }
    cfg.__convRareLimit = convRareLimit;
    cfg.__convRareShare = convRareShare;
  }
  const qEntries = [];
  let totalIdf = 0;
  for (const token of qTokens) {
    const df = typeof store.dfOf === 'function' ? Number(store.dfOf(token)) || 0 : tokenDf(db, token);
    if (df <= 0) continue;
    const idf = Math.log((N + 1) / (df + 1)) + 1;
    const localDf = Number(localDfMap.get(token)) || 0;
    const baselineRare = df <= rareLimit;
    const localRare = singlePass && localDf > 0
      && localDf <= cfg.__convRareLimit && localDf <= cfg.__convRareShare && isRelevanceToken(token);
    const rare = baselineRare || localRare;
    qEntries.push({ token, df, localDf, rare, idf });
    totalIdf += idf;
  }
  cfg.totalIdf = totalIdf;
  if (!singlePass && m4ListActive && qEntries.length >= 6) {
    // M4: a query with plenty of known context may be missing one rare word
    // (typo/synonym); allow a wider match once the sealed list is in use.
    cfg.minRareShared = 1;
    cfg.minTotalShared = 4;
  }
  if (singlePass) {
    const knownQueryTokens = new Set(qEntries.map((entry) => entry.token));
    let unknownTopicCount = 0;
    for (const token of qTokens) {
      if (!knownQueryTokens.has(token) && isRelevanceToken(token)) unknownTopicCount += 1;
    }
    if (unknownTopicCount > 2) cfg.minRareShared = 2;
  }
  // A vague question full of conversational filler must not pull in unrelated
  // old facts through generic words. Require at least one substantive topic
  // token shared with the query; no topic token means no old-fact result.
  const topicQueryTokens = new Set();
  for (const entry of qEntries) {
    if (isRelevanceToken(entry.token)) topicQueryTokens.add(entry.token);
  }
  if (!topicQueryTokens.size) {
    const items = forSearch ? searchLegacy(store, { key: keyString, text: queryText, now: nowMs, ownerKey: args.ownerKey || '', hidden: m4TextHidden }) : [];
    return finalize(items || []);
  }
  if (!qEntries.length) {
    const items = forSearch ? searchLegacy(store, { key: keyString, text: queryText, now: nowMs, ownerKey: args.ownerKey || '', hidden: m4TextHidden }) : [];
    return finalize(items || []);
  }
  const rareEntries = qEntries.filter((e) => e.rare).sort((a, b) => (a.df - b.df) || (a.localDf - b.localDf));
  if (rareEntries.length < cfg.minRareShared) {
    const items = forSearch ? searchLegacy(store, { key: keyString, text: queryText, now: nowMs, ownerKey: args.ownerKey || '', hidden: m4TextHidden }) : [];
    return finalize(items || []);
  }
  const rareTokens = rareEntries.slice(0, 200).map((e) => e.token);
  const placeholders = rareTokens.map(() => '?').join(', ');
  let candidateIds = [];
  try {
    const rows = db.prepare(
      `SELECT et.event_id AS event_id, COUNT(*) AS shared
         FROM event_tokens et
         JOIN events e ON e.id = et.event_id
        WHERE et.conversation_key = ? AND et.token IN (${placeholders})
          AND e.status IN ('active', 'corrected')
        GROUP BY et.event_id
       HAVING shared >= ?
        LIMIT 4000`
    ).all(keyString, ...rareTokens, cfg.minRareShared);
    candidateIds = rows.map((r) => String(r.event_id));
  } catch {
    return finalize([]);
  }
  if (!candidateIds.length) {
    const items = forSearch ? searchLegacy(store, { key: keyString, text: queryText, now: nowMs, ownerKey: args.ownerKey || '', hidden: m4TextHidden }) : [];
    return finalize(items || []);
  }
  const events = new Map();
  const tokensByEvent = new Map();
  for (let i = 0; i < candidateIds.length; i += 400) {
    const chunk = candidateIds.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(', ');
    try {
      for (const row of db.prepare(`SELECT * FROM events WHERE id IN (${ph})`).all(...chunk)) {
        events.set(String(row.id), rowEvent(row));
      }
      for (const row of db.prepare(
        `SELECT event_id, token FROM event_tokens WHERE conversation_key = ? AND event_id IN (${ph})`
      ).all(keyString, ...chunk)) {
        const id = String(row.event_id);
        if (!tokensByEvent.has(id)) tokensByEvent.set(id, new Set());
        tokensByEvent.get(id).add(row.token);
      }
    } catch {}
  }

  const dfOfToken = (token) => (
    typeof store.dfOf === 'function' ? Number(store.dfOf(token)) || 0 : tokenDf(db, token)
  );
  const fallbackRareLimit = Math.max(6, Math.ceil(N * 0.001));
  const fallbackOld = new Map();
  const scored = new Map();
  for (const id of candidateIds) {
    const event = events.get(id);
    if (!event || event.conversation_key !== keyString) continue;
    if (event.status === 'forgotten' || event.status === 'disputed') continue;
    if (m4Hidden({ key: event.conversation_key, at: event.last_at, text: event.gist || event.summary || '' })) continue;
    const tokenSet = tokensByEvent.get(id) || new Set();
    let hasTopicToken = false;
    let sharedTopicCount = 0;
    let sharedTopicToken = '';
    for (const token of topicQueryTokens) {
      if (!tokenSet.has(token)) continue;
      hasTopicToken = true;
      sharedTopicCount += 1;
      sharedTopicToken = token;
      if (sharedTopicCount > 1) break;
    }
    if (!hasTopicToken) continue;
    // One everyday shared word is not enough to pull up an old story when the
    // current line is just talking about something else. Explicit questions
    // about the past still recall it.
    if (sharedTopicCount === 1 && isEverydaySharedToken(sharedTopicToken) && !asksAboutPast(queryText)
      && !isNearlySameSentence(queryText, String(event.gist ?? event.summary ?? ''))) continue;
    const rel = scoreCandidate(event, tokenSet, qEntries, rareLimit, cfg);
    if (!rel) continue;
    if (event.status === 'corrected' && Number(rel.rareShared) < 2) continue;
    let target = event;
    if (event.status === 'corrected') {
      if (!event.replaced_by) continue;
      const replacement = getEvent(db, event.replaced_by);
      if (!replacement || replacement.status !== 'active' || replacement.conversation_key !== keyString) continue;
      const oldOnly = oldExclusiveFallbackTokens(queryText, event.gist, replacement.gist, dfOfToken, fallbackRareLimit);
      if (oldOnly.length) {
        // A misjudged correction must not lose the old fact when the question
        // still asks about something only the old sentence had. Return both:
        // the replacement first and the old item marked superseded.
        if (!scored.has(replacement.id)) {
          scored.set(replacement.id, {
            event: replacement,
            rel: { ...rel, score: Math.max(rel.score, 1e-9) },
            forced: true,
          });
        }
        fallbackOld.set(event.id, { oldEvent: event, replacementId: replacement.id, oldRel: rel });
        continue;
      }
      target = replacement;
    }
    const old = scored.get(target.id);
    if (!old || rel.score > old.rel.score) {
      scored.set(target.id, { event: target, rel });
    }
  }

  const visibleInfo = collectVisible(visible);
  let ranked = [...scored.values()].sort((a, b) =>
    (b.rel.score - a.rel.score) || (b.event.last_at - a.event.last_at) || String(a.event.id).localeCompare(String(b.event.id))
  );
  // Drop results that are clearly weaker than the best match; better to return
  // fewer relevant facts than a tail of incidental token overlaps.
  if (ranked.length > 1) {
    const topScore = Number(ranked[0]?.rel?.score) || 0;
    if (topScore > 0) {
      const cutoff = topScore * 0.4;
      ranked = ranked.filter((entry, index) => index === 0 || entry.forced === true || (Number(entry.rel?.score) || 0) >= cutoff);
    }
  }
  const limit = forSearch ? 8 : 10;
  let markStmt = null;
  let mentionStmt = null;
  try {
    markStmt = db.prepare('SELECT kind FROM marks WHERE conversation_key = ? AND message_id = ?');
    mentionStmt = db.prepare(
      'SELECT message_id, conversation_key, at, speaker, local_date FROM mentions WHERE event_id = ? ORDER BY at ASC, message_id ASC'
    );
  } catch {}
  const makeItem = (event, { superseded = false } = {}) => {
    let mentions;
    try {
      mentions = mentionStmt ? mentionStmt.all(event.id) : getMentions(db, event.id);
    } catch {
      mentions = [];
    }
    if (!mentions.length) return null;
    const summary = String(event.gist ?? event.summary ?? '').trim();
    if (!summary) return null;
    // M4 merge: all returned events pass the authoritative sealed/forgotten
    // check here, including R4 superseded old items and R5 later updates.
    // isTextHidden also catches a later sentence that quotes a forgotten one
    // at a different timestamp.
    if (m4TextHidden({ key: event.conversation_key, at: event.last_at, text: summary })) return null;
    for (const m of mentions) {
      const mentionKey = m.conversation_key || event.conversation_key;
      if (m4Hidden({
        key: mentionKey,
        messageId: String(m.message_id ?? ''),
        at: Number(m.at) || 0,
        text: summary,
      })) return null;
    }
    let blocked = false;
    if (markStmt) {
      for (const m of mentions) {
        let markRows = [];
        try {
          markRows = markStmt.all(String(m.conversation_key || event.conversation_key), String(m.message_id));
        } catch {}
        if (markRows.some((x) => x.kind === 'forget' || x.kind === 'disputed')) {
          blocked = true;
          break;
        }
      }
    }
    if (blocked) return null;
    let fadeState = FADE_STATES.FULL;
    if (m4.fadeEnabled) {
      fadeState = m4.fade.stateOf(event, nowMs);
      if (fadeState !== FADE_STATES.FULL
        && cachedEventHasOtherDayMention(store, event, mentions)) {
        fadeState = FADE_STATES.FULL;
      }
      if (fadeState === FADE_STATES.NONE) return null;
    } else if (shouldFade(event, mentions, nowMs, event.pinned > 0, store)) return null;
    if (isVisibleEvent(event, mentions, visibleInfo)) return null;
    const sourceIds = Array.from(new Set(mentions.map((m) => String(m.message_id)).filter(Boolean)));
    if (!sourceIds.length) return null;
    const age = nowMs - event.last_at;
    const kind = event.speaker === 'self' ? 'self' : (age <= 3 * DAY_MS ? 'recent' : 'knowledge');
    // [M5/M4 privacy fix] Owner-authored personal information is hidden outside
    // the owner's private chat regardless of whether the sentence says 我/咱/自己.
    if (keyString !== ownerPrivateKey && isPersonal(summary)) {
      const ownerId = String(store?.options?.ownerQQ || (ownerPrivateKey.startsWith('private:') ? ownerPrivateKey.slice(8) : '') || '').trim();
      const speakerId = String(event.speaker_id || '').trim();
      let ownerAuthored = false;
      if (ownerId) {
        if (speakerId) ownerAuthored = speakerId === ownerId;
        else ownerAuthored = event.speaker === 'owner';
      } else {
        ownerAuthored = event.speaker === 'owner';
      }
      if (!ownerAuthored && event.speaker === 'owner' && (!ownerId || !speakerId || speakerId === ownerId)) {
        const sourceMsgIds = Array.from(new Set(mentions.map((m) => String(m.message_id || '')).filter(Boolean)));
        ownerAuthored = sourceMsgIds.some((sid) => isOwnerMessageId(db, keyString, sid));
      }
      if (ownerAuthored) return null;
    }
    const { gist, details } = splitGistDetails(summary);
    let at = Number(event.last_at) || Number(mentions[0].at) || 0;
    let outDetails = details;
    if (m4.fadeEnabled && fadeState === FADE_STATES.PARTIAL) {
      outDetails = [];
      if (at) {
        const d = new Date(at);
        if (Number.isFinite(d.getTime())) at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      }
    }
    const item = {
      kind,
      gist,
      details: outDetails,
      at,
      speaker: event.speaker,
      sourceIds,
      origin: event.origin || 'message',
    };
    if (superseded) item.superseded = true;
    return item;
  };
  const fallbackByReplacement = new Map();
  for (const fb of fallbackOld.values()) {
    if (!fallbackByReplacement.has(fb.replacementId)) fallbackByReplacement.set(fb.replacementId, []);
    fallbackByReplacement.get(fb.replacementId).push(fb);
  }
  const entries = [];
  const emittedIds = new Set();
  const emittedOld = new Set();
  for (const { event } of ranked) {
    if (entries.length >= limit) break;
    const item = makeItem(event);
    if (!item) continue;
    entries.push({ event, item, added: false });
    emittedIds.add(event.id);
    const extras = fallbackByReplacement.get(event.id);
    if (extras) {
      for (const fb of extras) {
        if (emittedOld.has(fb.oldEvent.id)) continue;
        const oldItem = makeItem(fb.oldEvent, { superseded: true });
        if (oldItem) {
          entries.push({ event: fb.oldEvent, item: oldItem, added: false });
          emittedOld.add(fb.oldEvent.id);
        }
      }
    }
  }
  for (const [replacementId, extras] of fallbackByReplacement) {
    if (emittedIds.has(replacementId)) continue;
    const replacement = getEvent(db, replacementId);
    if (!replacement) continue;
    const newItem = makeItem(replacement);
    const oldEntries = [];
    for (const fb of extras) {
      if (emittedOld.has(fb.oldEvent.id)) continue;
      const oldItem = makeItem(fb.oldEvent, { superseded: true });
      if (oldItem) {
        oldEntries.push({ event: fb.oldEvent, item: oldItem, added: false });
        emittedOld.add(fb.oldEvent.id);
      }
    }
    if (newItem || oldEntries.length) {
      entries.unshift(
        ...(newItem ? [{ event: replacement, item: newItem, added: false }] : []),
        ...oldEntries
      );
      emittedIds.add(replacementId);
    }
  }

  // R5: when an old statement is recalled, a later same-speaker statement in
  // the same conversation that shares a rare topic word and carries an
  // explicit change/decision wording is attached immediately before it.
  const baseEventEntries = entries.filter((entry) => entry.event && entry.item);
  if (baseEventEntries.length) {
    let convEventCount = 0;
    try {
      convEventCount = Number(db.prepare(
        'SELECT COUNT(*) AS c FROM events WHERE conversation_key = ?'
      ).get(keyString)?.c) || 0;
    } catch {
      convEventCount = 0;
    }
    const rareTopicLimit = Math.max(4, Math.ceil(convEventCount * 0.01));
    const tokenCountCache = new Map();
    const ensureTokenCounts = (tokens) => {
      const missing = [];
      for (const token of tokens) if (!tokenCountCache.has(token)) missing.push(token);
      for (let i = 0; i < missing.length; i += 120) {
        const chunk = missing.slice(i, i + 120);
        const ph = chunk.map(() => '?').join(', ');
        try {
          const rows = db.prepare(
            `SELECT token, COUNT(*) AS c FROM event_tokens
              WHERE conversation_key = ? AND token IN (${ph}) GROUP BY token`
          ).all(keyString, ...chunk);
          const seen = new Map();
          for (const row of rows) seen.set(String(row.token), Number(row.c) || 0);
          for (const token of chunk) tokenCountCache.set(token, seen.get(token) || 0);
        } catch {
          for (const token of chunk) if (!tokenCountCache.has(token)) tokenCountCache.set(token, 0);
        }
      }
    };
    const allRawTopics = new Set();
    for (const entry of baseEventEntries) {
      entry.topicTokens = topicTokensOf(entry.event.gist);
      for (const token of entry.topicTokens) allRawTopics.add(token);
    }
    ensureTokenCounts([...allRawTopics]);
    for (const entry of baseEventEntries) {
      const rare = new Set();
      for (const token of entry.topicTokens) {
        const count = tokenCountCache.get(token) || 0;
        if (count > 0 && count <= rareTopicLimit) rare.add(token);
      }
      entry.rareTopicTokens = rare;
    }
    const entryByEventId = new Map(entries.filter((entry) => entry.event).map((entry) => [entry.event.id, entry]));
    const addedByEventId = new Map();
    const supplementForEntry = new Map();
    for (const oldEntry of baseEventEntries) {
      const rare = [...(oldEntry.rareTopicTokens || [])];
      if (!rare.length) continue;
      const oldEvent = oldEntry.event;
      let rows = [];
      try {
        const ph = rare.slice(0, 120).map(() => '?').join(', ');
        rows = db.prepare(
          `SELECT e.* FROM event_tokens et
             CROSS JOIN events e ON e.id = et.event_id AND e.conversation_key = et.conversation_key
            WHERE et.conversation_key = ? AND et.token IN (${ph})
              AND e.speaker = ? AND COALESCE(e.speaker_id, '') = ?
              AND e.status = 'active' AND e.last_at > ? AND e.id != ?
            GROUP BY e.id
            ORDER BY e.last_at DESC, e.id ASC
            LIMIT 120`
        ).all(keyString, ...rare.slice(0, 120), String(oldEvent.speaker || ''), String(oldEvent.speaker_id || ''), Number(oldEvent.last_at) || 0, oldEvent.id);
      } catch {
        rows = [];
      }
      for (const row of rows) {
        const candidate = rowEvent(row);
        if (candidate.conversation_key !== keyString) continue;
        if (!hasUpdateCue(candidate.gist)) continue;
        const candidateTopics = topicTokensOf(candidate.gist);
        let shared = false;
        for (const token of rare) {
          if (candidateTopics.has(token)) {
            shared = true;
            break;
          }
        }
        if (!shared) continue;
        const existing = entryByEventId.get(candidate.id);
        if (existing) {
          supplementForEntry.set(oldEntry, candidate.id);
          break;
        }
        const item = makeItem(candidate);
        if (!item) break;
        const addedEntry = {
          event: candidate,
          item,
          added: true,
          topicTokens: candidateTopics,
          rareTopicTokens: new Set([...candidateTopics].filter((token) => rare.includes(token))),
        };
        addedByEventId.set(candidate.id, addedEntry);
        supplementForEntry.set(oldEntry, candidate.id);
        break;
      }
    }
    for (const [oldEntry, candidateId] of supplementForEntry) {
      if (entryByEventId.has(candidateId)) continue;
      const addedEntry = addedByEventId.get(candidateId);
      if (!addedEntry) continue;
      const oldIndex = entries.indexOf(oldEntry);
      if (oldIndex < 0) continue;
      entries.splice(oldIndex, 0, addedEntry);
      entryByEventId.set(candidateId, addedEntry);
    }
    // Rule 2: whenever two selected items are about the same topic, the newer
    // one must appear before the older one.
    const sharesTopic = (a, b) => {
      if (!a?.event || !b?.event) return false;
      if (a.event.id === b.event.id) return false;
      if (a.event.conversation_key !== b.event.conversation_key) return false;
      if (a.event.speaker !== b.event.speaker) return false;
      if (String(a.event.speaker_id || '') !== String(b.event.speaker_id || '')) return false;
      const aRare = a.rareTopicTokens || new Set();
      const bAll = b.topicTokens || new Set();
      for (const token of aRare) if (bAll.has(token)) return true;
      const bRare = b.rareTopicTokens || new Set();
      const aAll = a.topicTokens || new Set();
      for (const token of bRare) if (aAll.has(token)) return true;
      return false;
    };
    let moved = true;
    let guard = 0;
    const maxPasses = entries.length * entries.length + 4;
    while (moved && guard < maxPasses) {
      moved = false;
      guard += 1;
      for (let i = 0; i < entries.length && !moved; i += 1) {
        const older = entries[i];
        const olderAt = Number(older?.event?.last_at) || 0;
        for (let j = i + 1; j < entries.length; j += 1) {
          const newer = entries[j];
          const newerAt = Number(newer?.event?.last_at) || 0;
          if (newerAt <= olderAt) continue;
          if (!sharesTopic(newer, older)) continue;
          entries.splice(j, 1);
          entries.splice(i, 0, newer);
          moved = true;
          break;
        }
      }
    }
  }

  const legacy = forSearch
    ? searchLegacy(store, { key: keyString, text: queryText, now: nowMs, ownerKey: args.ownerKey || '', hidden: m4TextHidden })
    : [];
  const hasBudget = maxChars !== undefined && maxChars !== null && Number.isFinite(Number(maxChars));
  let activeEntries = entries.slice();
  const BUDGET_TAG = Symbol('recallBudgetTag');
  const orderedBaseEntries = entries.filter((entry) => !entry.added);
  const baseOnlyItems = [...orderedBaseEntries.map((entry) => entry.item), ...legacy];
  let finalItems;
  if (!hasBudget || !activeEntries.some((entry) => entry.added)) {
    finalItems = [...activeEntries.map((entry) => entry.item), ...legacy];
    if (hasBudget) finalItems = enforceBudget(finalItems, maxChars, timeZone);
  } else {
    let tagSeq = 0;
    for (const item of baseOnlyItems) item[BUDGET_TAG] = `b${tagSeq++}`;
    const baseKept = enforceBudget(baseOnlyItems, maxChars, timeZone);
    const baseKeptTags = new Set(baseKept.map((item) => item[BUDGET_TAG]).filter(Boolean));
    for (;;) {
      const combined = [...activeEntries.map((entry) => entry.item), ...legacy];
      finalItems = enforceBudget(combined, maxChars, timeZone);
      const keptTags = new Set(finalItems.map((item) => item[BUDGET_TAG]).filter(Boolean));
      let missingBase = false;
      for (const tag of baseKeptTags) {
        if (!keptTags.has(tag)) {
          missingBase = true;
          break;
        }
      }
      if (!missingBase) break;
      let dropIndex = -1;
      for (let i = activeEntries.length - 1; i >= 0; i -= 1) {
        if (activeEntries[i].added) {
          dropIndex = i;
          break;
        }
      }
      if (dropIndex < 0) break;
      activeEntries.splice(dropIndex, 1);
    }
    for (const item of [...baseOnlyItems, ...baseKept, ...finalItems, ...activeEntries.map((entry) => entry.item)]) {
      try { delete item[BUDGET_TAG]; } catch {}
    }
  }
  orderSameTopicNewestFirst(finalItems);
  return finalize(finalItems);
}

// A long-lived fact can gather dozens of details. Only the few that match the current
// line are useful; the rest would eat the whole budget and push real old events out.
const MAX_FACT_DETAILS = 2;
const EXTRAS_BUDGET_SHARE = 0.4;

function relevantDetails(details, queryText) {
  const list = (Array.isArray(details) ? details : []).map((d) => String(d ?? '')).filter((d) => d.trim());
  if (list.length <= MAX_FACT_DETAILS) return list;
  const wanted = new Set(meaningfulTokens(queryText));
  const ranked = list.map((text, index) => {
    let shared = 0;
    for (const token of meaningfulTokens(text)) if (wanted.has(token)) shared += 1;
    return { text, index, shared };
  });
  ranked.sort((a, b) => (b.shared - a.shared) || (b.index - a.index));
  return ranked.slice(0, MAX_FACT_DETAILS).sort((a, b) => a.index - b.index).map((x) => x.text);
}

/** Facts and experiences lead, but leave most of the budget to matching old events. */
function capExtras(items, maxChars, timeZone) {
  if (maxChars === undefined || maxChars === null || !Number.isFinite(Number(maxChars))) return items;
  const limit = Math.floor(Number(maxChars) * EXTRAS_BUDGET_SHARE);
  const out = [];
  let used = 0;
  for (const item of items) {
    const cost = localDateString(Number(item.at), timeZone).length + speakerLabel(item.speaker).length
      + String(item.gist ?? '').length + (item.details || []).reduce((sum, d) => sum + d.length, 0);
    if (out.length > 0 && used + cost > limit) continue;
    out.push(item);
    used += cost;
  }
  return out;
}
// [M5] Append owner profile facts and self experiences around the base recall result.
// Final order: open items, owner profile facts, self experiences, ordinary old items.
// The same sentence is only emitted once, and the combined result obeys maxChars.
function appendM5Items(result, store, args, opts, forSearch) {
  const initialBase = Array.isArray(result?.items) ? result.items : [];
  const queryText = String(args?.text ?? '').trim();
  const key = String(args?.key ?? '').trim();
  if (!queryText || !key) return result;
  const now = Number.isFinite(Number(args?.now)) ? Number(args.now) : Date.now();
  const timeZone = args?.timeZone || opts?.timeZone || store?.options?.timeZone || 'Europe/London';
  const options = {
    ...opts,
    ...args,
    store,
    ownerQQ: args?.ownerQQ ?? opts?.ownerQQ,
    timeZone,
    ownerKey: args?.ownerKey ?? opts?.ownerKey,
    historyFile: args?.historyFile ?? opts?.historyFile ?? store?.options?.historyFile ?? '',
  };
  const base = initialBase.slice();
  const profileExtras = [];
  const selfExtras = [];
  const personalSourceIds = new Set();
  try {
    const profile = createProfile(options);
    const facts = profile.facts({ key, now });
    if (Array.isArray(facts?.personalSourceIds)) {
      for (const id of facts.personalSourceIds) personalSourceIds.add(String(id));
    }
    for (const item of filterRelevantM5(facts, queryText, { store, kind: 'profile' })) {
      profileExtras.push({
        kind: 'knowledge',
        gist: String(item.gist ?? ''),
        details: relevantDetails(item.details, queryText),
        at: Number(item.at) || 0,
        speaker: 'owner',
        sourceIds: Array.isArray(item.sourceIds) ? item.sourceIds.map(String) : [],
        origin: 'profile',
        personal: item.personal === true,
      });
    }
  } catch {}
  const ownerKey = String(options.ownerKey || '').trim();
  if (personalSourceIds.size && key !== ownerKey) {
    for (let i = base.length - 1; i >= 0; i -= 1) {
      const ids = Array.isArray(base[i]?.sourceIds) ? base[i].sourceIds.map(String) : [];
      if (ids.some((id) => personalSourceIds.has(id))) base.splice(i, 1);
    }
  }
  try {
    const self = createSelf(options);
    const experiences = self.experiences({ key, now });
    for (const item of filterRelevantM5(experiences, queryText, { store, kind: 'self' })) {
      selfExtras.push({
        kind: 'self',
        gist: String(item.gist ?? ''),
        details: [],
        at: Number(item.at) || 0,
        speaker: 'self',
        sourceIds: Array.isArray(item.sourceIds) ? item.sourceIds.map(String) : [],
        origin: String(item.origin || 'message'),
        status: item.status,
      });
    }
  } catch {}
  const visibleIds = new Set();
  const visibleList = Array.isArray(args?.visible) ? args.visible : (args?.visible?.items || []);
  for (const entry of visibleList) {
    if (entry == null) continue;
    if (typeof entry === 'string') { const s = entry.trim(); if (s) visibleIds.add(s); continue; }
    if (typeof entry !== 'object') continue;
    for (const field of ['id', 'messageId', 'message_id']) {
      if (entry[field] != null && String(entry[field]).trim()) visibleIds.add(String(entry[field]).trim());
    }
    if (Array.isArray(entry.sourceIds)) {
      for (const id of entry.sourceIds) if (id != null && String(id).trim()) visibleIds.add(String(id).trim());
    }
  }
  const personalOwnerKey = String(
    options.ownerKey || (options.ownerQQ ? `private:${String(options.ownerQQ).trim()}` : '')
  ).trim();
  const keepExtras = (list) => {
    const out = [];
    for (const item of list) {
      if (!String(item.gist ?? '').trim()) continue;
      if (item.personal && key !== personalOwnerKey) continue;
      if (item.sourceIds.some((id) => visibleIds.has(id))) continue;
      out.push(item);
    }
    return out;
  };
  const openBase = [];
  const ordinaryBase = [];
  for (const item of base) {
    if (item?.origin === 'open-items') openBase.push(item);
    else ordinaryBase.push(item);
  }
  const extras = capExtras([...keepExtras(profileExtras), ...keepExtras(selfExtras)], ordinaryBase.length ? args?.maxChars : undefined, timeZone);
  const ordered = [...openBase, ...extras, ...ordinaryBase];
  const textKey = (item) => [
    String(item?.gist ?? ''),
    ...(Array.isArray(item?.details) ? item.details.map(String) : []),
  ].join('').replace(/[\s，。！？；：、,.!?;:\n\r]/g, '');
  const sameItem = (a, b) => {
    const ta = textKey(a);
    const tb = textKey(b);
    if (ta && tb && ta === tb) return true;
    const idsA = Array.isArray(a?.sourceIds) ? a.sourceIds.map(String).filter(Boolean) : [];
    const idsB = Array.isArray(b?.sourceIds) ? b.sourceIds.map(String).filter(Boolean) : [];
    if (idsA.length && idsB.length && idsA.some((id) => idsB.includes(id))) {
      if (!ta || !tb || ta.includes(tb) || tb.includes(ta)) return true;
    }
    return false;
  };
  const finalItems = [];
  for (const item of ordered) {
    if (!item) continue;
    const hasGist = String(item.gist ?? '').trim().length > 0;
    const hasDetails = Array.isArray(item.details) && item.details.length > 0;
    if (!hasGist && !hasDetails) continue;
    if (finalItems.some((existing) => sameItem(existing, item))) continue;
    finalItems.push(item);
  }
  if (finalItems.length === initialBase.length && finalItems.every((item, i) => item === initialBase[i])) {
    return { items: enforceBudget(finalItems, args?.maxChars, timeZone) };
  }
  return { items: enforceBudget(finalItems, args?.maxChars, timeZone) };
}

export function createRecall(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const boundStore = opts.store || null;
  const sharedByStore = new WeakMap();
  const resolve = (args) => {
    if (boundStore && boundStore.db) return { store: boundStore, temp: null };
    const probe = _probeFallbackDb({ ...opts, ...args });
    return probe ? { store: probe, temp: probe._temp || null } : { store: null, temp: null };
  };
  const sharedContextFor = (store, merged) => {
    const key = [
      merged.stateDir || '', merged.sealedFile || '', merged.historyFile || '', merged.ownerQQ || '',
      merged.timeZone || '', merged.sealed === false ? '0' : '1', merged.forget === false ? '0' : '1',
      merged.sealed?.enabled === false ? '0' : '1', merged.forget?.enabled === false ? '0' : '1',
    ].join('\u0000');
    const cached = sharedByStore.get(store);
    if (cached && cached.key === key) {
      try { cached.checker.refresh?.(); } catch {}
      return cached;
    }
    const base = {
      ...merged,
      store,
      dbPath: store.dbPath || merged.dbPath,
      historyFile: merged.historyFile || store.options?.historyFile,
      stateDir: merged.stateDir || store.options?.stateDir,
      ownerQQ: merged.ownerQQ ?? store.options?.ownerQQ,
      timeZone: merged.timeZone || store.options?.timeZone,
    };
    const checker = createHiddenChecker(base);
    const hasCustomSealed = typeof merged.sealed?.isHidden === 'function'
      || typeof merged.sealedInstance?.isHidden === 'function';
    const sealed = hasCustomSealed ? null : createSealed(base);
    const entry = { key, checker, sealed };
    sharedByStore.set(store, entry);
    return entry;
  };
  const run = (args, forSearch) => {
    const resolved = resolve(args);
    if (!resolved.store) return { items: [] };
    try {
      const candidateOwnerKey = args.ownerKey ?? opts.ownerKey;
      const ownerQQ = args.ownerQQ ?? opts.ownerQQ;
      const ownerKey = candidateOwnerKey != null && String(candidateOwnerKey).trim()
        ? String(candidateOwnerKey).trim()
        : (ownerQQ != null && String(ownerQQ).trim() ? `private:${String(ownerQQ).trim()}` : '');
      const merged = { ...opts, ...args, ownerKey };
      const shared = sharedContextFor(resolved.store, merged);
      merged.__sharedHiddenChecker = shared.checker;
      if (shared.sealed) merged.__sharedSealed = shared.sealed;
      const baseResult = recallWithStore(resolved.store, merged, { forSearch, deferBudget: true });
      // [M5] profile facts and self experiences are inserted before ordinary old facts
      return appendM5Items(baseResult, resolved.store, merged, opts, forSearch);
    } finally {
      if (resolved.temp) {
        try { resolved.temp.close(); } catch {}
      }
    }
  };
  return {
    recall(args = {}) { return run(args, false); },
    search(args = {}) { return run(args, true); },
  };
}

export function formatMemoryBlock(items, maxChars, timeZone = 'Europe/London') {
  const list = Array.isArray(items) ? items : [];
  const limit = Number.isFinite(Number(maxChars)) ? Math.max(0, Math.floor(Number(maxChars))) : 0;
  if (!list.length || limit <= 0) return '';
  const header = '【记得的事】\n';
  if (header.length > limit) return '';
  const lines = [];
  let used = header.length;
  for (const item of list) {
    const gist = String(item?.gist ?? '').trim();
    const details = Array.isArray(item?.details) ? item.details.map((d) => String(d ?? '').trim()).filter(Boolean) : [];
    if (!gist && !details.length) continue;
    const date = localDateString(Number(item?.at), timeZone);
    const who = speakerLabel(item?.speaker);
    const prefix = `- ${date ? `${date} ` : ''}${who}：`;
    const body = [gist, ...details].filter(Boolean).join('；');
    const full = `${prefix}${body}`;
    const remaining = limit - used;
    if (full.length + 1 <= remaining) {
      lines.push(full);
      used += full.length + 1;
      continue;
    }
    if (lines.length === 0 && remaining > prefix.length + 1) {
      const cut = Math.max(1, remaining - prefix.length - 1);
      lines.push(`${prefix}${body.slice(0, cut)}`);
      used += prefix.length + cut + 1;
    }
    break;
  }
  if (!lines.length) return '';
  let block = `${header}${lines.join('\n')}`;
  if (block.length + 1 <= limit) block += '\n';
  return block.length <= limit ? block : block.slice(0, limit);
}

export { isPersonal }; // [M5] shared personal-topic detector
export const __test = { STOP_WORDS, meaningfulTokens, enforceBudget, splitGistDetails, isEverydaySharedToken, asksAboutPast };

export default { createRecall, recallWithStore, formatMemoryBlock };
