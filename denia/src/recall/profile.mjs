// M5: owner profile facts and M5 shared text/history helpers.
// All output is derived from owner-authored original messages inside one
// conversation. Facts are indexed incrementally into SQLite tables by sync,
// and the chat path only reads those tables (never the full chat log).
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createHiddenChecker } from './sealed.mjs';
import { hasSharedSubject } from './correction-rules.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const RAW_CACHE = new WeakMap();
const FACTS_CACHE = new WeakMap();
const MARKS_CACHE = new WeakMap();
const DB_STMTS = new WeakMap();
const ACTIVE_FACT_CACHE = new WeakMap();
const REPEAT_CACHE = new WeakMap();
const PROFILE_BATCH = new WeakMap();

const TIME_RE = /(?:今天早上|今天上午|今天下午|今天晚上|明天早上|明天上午|明天下午|明天晚上|昨天早上|昨天上午|昨天下午|昨天晚上|前天|后天|今天|明天|昨天|今晚|明晚|昨晚|明早|今年|去年|明年|下个月|这个月|上个月|月底|月初|下周[一二三四五六日天]?|上周[一二三四五六日天]?|这周|本周|下周|周[一二三四五六日天]|星期[一二三四五六日天]|上午|下午|中午|早上|早晨|晚上|凌晨|傍晚|白天|夜里|夜间|半夜|深夜|清晨|周末|平时|刚才|刚刚|最近|之前|以后|现在|后来|最后|原本|原来|本来|三周前|两周前|一周前|几周前|三个月前|九十来天前|一个季度前|一个多月前|二十天前|前阵子|那阵子|早先|那会儿|前不久|不久前|前几天|这两天|[0-9零一二两三四五六七八九十]+\s*点(?:半|钟)?|[0-9零一二两三四五六七八九十]+\s*月\s*[0-9零一二两三四五六七八九十]+\s*[号日]|[0-9零一二两三四五六七八九十]+\s*[号日])/g;
const LOCATION_QUERY_RE = /(?:放在|放到|放进|收在|搁在|藏在|落在|忘在|留在|停在|约在|定在|地点在|安排在|位于|住在|在|去|到|从)[^\s，。！？；,.!?;:：]{1,12}/g;

const STOP_WORDS = new Set([
  '我们', '你们', '他们', '她们', '咱们', '自己', '大家', '别人', '这个', '那个', '这些', '那些',
  '这里', '那里', '这样', '那样', '什么', '怎么', '怎样', '为什么', '哪个', '哪里', '哪些',
  '是不是', '有没有', '能不能', '会不会', '可以', '还是', '就是', '但是', '可是', '不过',
  '因为', '所以', '然后', '如果', '虽然', '而且', '或者', '已经', '现在', '目前', '今天', '昨天',
  '明天', '前天', '后天', '刚才', '刚刚', '最近', '以前', '以后', '之前', '之后', '时候', '当时',
  '有点', '一点', '一下', '一起', '一个', '一些', '一直', '一样', '一般', '比较', '非常', '特别',
  '觉得', '知道', '记得', '记住', '忘掉', '忘记', '说过', '说的', '来着', '这件', '那件',
  '事情', '东西', '地方', '情况', '状态', '问题', '时间', '意思', '感觉', '告诉', '好像', '可能',
  '应该', '怎么样', '怎么办', '怎么回事', '细节', '还有', '没有', '帮我', '帮忙', '真的', '其实',
  '多少', '还记得', '想起来', '起来', '出来', '回来', '过来', '上去', '下去', '进去', '朋友', '主人',
  '这两天', '前不久', '不久前', '前几天', '大概', '左右', '差不多', '比如说', '对了', '嗯嗯', '好的',
  '好吧', '行吧', '谢谢', '不客气', '没事', '没关系', '对不起', '抱歉', '请问', '麻烦', '辛苦', '加油',
  '拜拜', '再见', '回见', '早安', '早上好', '午安', '下午好', '晚上好', '晚安', '你好', '您好', '哈喽',
  '在吗', '在不在', '哈哈', '嘿嘿', '嘻嘻', '呵呵', '主要', '重要', '正常', '顺利', '结果', '最后',
  '最终', '后来', '接着', '开始', '结束', '完成', '弄完', '办完', '搞定', '必须', '肯定', '一定',
  '也许', '似乎', '认为', '以为', '希望', '想要', '打算', '准备', '需要', '用不着', '不用', '不能',
  '不要', '不会', '不是', '而是', '以及', '比如', '例如', '关于', '对于', '按照', '根据', '通过',
  '为了', '由于', '因此', '只要', '只有', '除了', '并且', '同时', '另外', '一边', '一次', '两个',
  '几个', '每个', '所有', '很多', '好多', '不少', '确实', '实在', '确实', '吗', '呢', '吧', '啊',
  '呀', '哦', '嗯', '啦', '嘛', '么', '呗', '喽', '哈', '嘿', '嘻', '的', '了', '和', '跟', '给',
  '把', '被', '在', '是', '有', '我', '你', '他', '她', '它', 'the', 'and', 'for', 'that', 'this',
  'with', 'you', 'are', 'was', 'were', 'have', 'has', 'not', '聊聊', '聊吧', '随便', '不错', '还好',
  '挺好', '舒服', '天气', '心情', '上班', '下班', '周末', '放假', '休息', '吃饭', '睡觉', '起床',
  '回家', '出门', '散步', '看剧', '电影', '游戏', '手机', '电脑', '视频', '音乐', '唱歌', '运动',
  '更正', '纠正', '改口', '改主意', '说错', '记错', '搞错', '重新', '安排', '说法', '最新', '版本',
  '定稿', '拍板', '准信', '确定', '定了', '调整', '改了', '改成', '改到', '改为', '换成', '换到',
  '换为', '调整为', '选了', '选的是', '选择', '决定', '讨论', '想了想', '确认', '你说', '就按',
]);

const GENERIC_MATCH_TOKENS = new Set([
  '不吃', '不喝', '喜欢', '喜爱', '爱吃', '爱喝', '讨厌', '不爱', '不喜', '不能', '可以',
  '说过', '提过', '忘记', '忘了', '记住', '记得', '过敏', '身体', '东西', '事情', '时候',
  '阳台', '露台', '书房', '卧室', '厨房', '客厅', '玄关', '餐桌', '衣柜', '门口', '楼下', '超市',
  '公园', '公司', '学校', '医院', '银行', '车站', '放在', '忘在', '在阳', '阳台上',
]);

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

function sha1(value) {
  return crypto.createHash('sha1').update(value).digest('hex');
}

const DATE_FORMATTERS = new Map();
function localDateString(ms, timeZone = 'Europe/London') {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  const zone = String(timeZone || 'Europe/London');
  let fmt = DATE_FORMATTERS.get(zone);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    } catch {
      fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
    }
    DATE_FORMATTERS.set(zone, fmt);
  }
  try {
    const parts = fmt.formatToParts(new Date(n));
    const m = {};
    for (const p of parts) if (p.type !== 'literal') m[p.type] = p.value;
    return `${m.year}-${m.month}-${m.day}`;
  } catch {
    return new Date(n).toISOString().slice(0, 10);
  }
}

function splitQuoteBody(raw) {
  const text = String(raw ?? '');
  if (!text.includes('[引用')) return { valid: true, ownText: text.trim(), hasQuote: false };
  let out = '';
  let i = 0;
  let found = 0;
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
    if (close < 0) return { valid: false, ownText: '', hasQuote: true };
    const inner = text.slice(idx + 1, close);
    const rest = inner.slice('引用'.length);
    const match = /^\s*([^：:]*?)\s*[：:]([\s\S]*)$/.exec(rest);
    if (!match || !match[1].trim() || !match[2].trim()) return { valid: false, ownText: '', hasQuote: true };
    found += 1;
    i = close + 1;
  }
  if (out.includes('[引用')) return { valid: false, ownText: '', hasQuote: true };
  const ownText = out.replace(/\s+/g, ' ').trim();
  return { valid: true, ownText, hasQuote: found > 0 };
}

// Kept for compatibility with older helpers; the chat path no longer calls it.
function loadRawMap(store, historyFile, timeZone = 'Europe/London') {
  if (!store) return null;
  const file = String(historyFile || store?.options?.historyFile || '');
  if (!file) return null;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const sig = `${stat.size}:${stat.mtimeMs}`;
  const cached = RAW_CACHE.get(store);
  if (cached && cached.file === file && cached.sig === sig) return cached.map;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    const key = normalizeKey(rec.conversationKey ?? rec.key ?? rec.conversation_key);
    if (!key) continue;
    const at = parseTime(rec.ts ?? rec.time ?? rec.at ?? rec.timestamp);
    if (!Number.isFinite(at) || at <= 0) continue;
    const rawText = String(rec.text ?? rec.plain ?? rec.content ?? '').trim();
    if (!rawText) continue;
    let id = rec.messageId ?? rec.message_id ?? rec.id;
    id = id != null ? String(id).trim() : '';
    if (!id) id = `h_${sha1(`${key}\u0000${at}\u0000${rawText}`).slice(0, 24)}`;
    const composite = `${key}\u0000${id}`;
    if (map.has(composite)) continue;
    const parsed = splitQuoteBody(rawText);
    const isSelf = rec.isSelf === true || rec.direction === 'out';
    const isOwner = rec.isOwner === true ? true : (rec.isOwner === false ? false : null);
    const senderId = String(rec.senderId ?? rec.speakerId ?? rec.sender_id ?? '').trim();
    map.set(composite, {
      id,
      key,
      at,
      rawText,
      ownText: parsed.ownText,
      quoteValid: parsed.valid,
      hasQuote: parsed.hasQuote,
      isSelf,
      isOwner,
      senderId,
      localDate: localDateString(at, timeZone),
    });
  }
  RAW_CACHE.set(store, { file, sig, map });
  return map;
}

function getRawRecord(rawMap, key, id) {
  if (!rawMap) return null;
  return rawMap.get(`${key}\u0000${id}`) || null;
}

function dbSignature(store) {
  let meta = '';
  let marks = '';
  try {
    const rows = store.db.prepare("SELECT key, value FROM meta WHERE key IN ('event_count','last_at','raw_offset','m5_built') ORDER BY key").all();
    meta = rows.map((r) => `${r.key}=${r.value}`).join(',');
  } catch {}
  try {
    const row = store.db.prepare('SELECT COUNT(*) AS c, COALESCE(MAX(at), 0) AS m FROM marks').get();
    marks = `${row?.c ?? 0}:${row?.m ?? 0}`;
  } catch {}
  let history = '';
  try {
    const file = String(store?.options?.historyFile || '');
    if (file) {
      const st = fs.statSync(file);
      history = `${st.size}:${st.mtimeMs}`;
    }
  } catch {}
  return `${meta}|${marks}|${history}`;
}

function tokenizeRaw(text) {
  const s = String(text ?? '').toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9_]{2,}/g)) out.add(m[0]);
  for (const m of s.matchAll(/\p{Script=Han}+/gu)) {
    const run = m[0];
    if (run.length === 1) out.add(run);
    else {
      for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
    }
  }
  return out;
}

function meaningfulTokensM5(text) {
  const all = tokenizeRaw(text);
  const out = new Set();
  for (const token of all) {
    if (STOP_WORDS.has(token)) continue;
    if (/^[的了呢吗吧啊呀哦嗯啦]+$/.test(token)) continue;
    out.add(token);
  }
  return out;
}

function stripTimeText(text) {
  return String(text ?? '').replace(TIME_RE, ' ');
}

function stripLocationPhrases(text) {
  return String(text ?? '').replace(LOCATION_QUERY_RE, ' ');
}

function sanitizeMatchText(text) {
  return String(text ?? '')
    .replace(TIME_RE, ' ')
    .replace(/(?:是不是|有没有|能不能|会不会|要不要|对不对|好不好|可不可以|记不记得|还记得|知道不知道|那个|这个|这些|那些|这样|那样|什么|怎么|怎样|为什么|哪些|哪个|哪里|哪儿|多少|几个|来着|帮我|帮忙|请问|告诉我|回忆|确认|一下|一件事|那件事|这件事|事情|东西|情况|细节|到底|究竟|具体|之前|以前|以后|现在|刚才|刚刚|最近|当时|那会儿|时候|地方|我们|你们|他们|她们|咱们|自己|我|你|他|她|它|的|了|着|过|得|地|吗|呢|嘛|吧|啊|呀|哦|嗯|啦|么|和|跟|给|把|被|在|是|有|就|还|都|才|又|再|很|太|最|更)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitSentences(text) {
  const raw = String(text ?? '');
  const out = [];
  const re = /[^。！？!?；;\n]+[。！？!?；;]?/g;
  let m;
  while ((m = re.exec(raw))) {
    const s = m[0].trim();
    if (s) out.push(s);
  }
  return out;
}

function hasQuestionForm(s) {
  if (/[?？]/.test(s)) return true;
  if (/(?:考考你|考你|考考她|测试一下|测试题|出题|考试题|脑筋急转弯|猜猜|猜一猜|你猜|我考考|测测|你记得|还记得|我问你|试试你|请判断|选择题|填空题|判断题|对还是错)/.test(s)) return true;
  if (/(?:谁说我|谁告诉你|谁跟你说|谁讲|哪个说我|难道我|怎么可能|怎么会|哪有|哪里会|哪里能|我什么时候.{0,8}过|凭什么说|可不是|不是吗)/.test(s)) return true;
  if (/(?:对不对|是不是|有没有|能不能|会不会|要不要|好不好|可不可以|对不对|对吧|是吧|对吗)[。！!]?\s*$/.test(s)) return true;
  if (/(?:吗|呢|嘛)\s*[。！!]?$/.test(s)) return true;
  return false;
}

function isHypothetical(s) {
  return /(?:如果|要是|假如|假设|万一|倘若|若是|梦到|梦见|下辈子|穿越|想象一下|幻想|假装|就当|要是能|换作我|设身处地|如果说|要不是|假如说)/.test(s);
}

function isJokeOrSarcasm(s) {
  if (/(?:开玩笑|逗你玩|逗你的|骗你的|闹着玩|说着玩|随便说说|反话|反着说|才怪|才不是|并不是真的|不是真的|别当真|胡说|瞎说|乱说|笑死|笑出声|笑不活|笑喷|笑岔气|笑裂|笑疯|绷不住|狂笑|大笑|哈{2,}|嘿嘿|嘻嘻|呵呵|我笑了|可真是|可真够|还真是|好一个)/.test(s)) return true;
  if (/(?:可|真)?(?:是)?太(?:爱|喜欢|爱死|喜欢死)/.test(s)) return true;
  if (/(?:我|真是)(?:可)?(?:太)?(?:爱|喜欢)(?:死)?.{0,12}了/.test(s) && /(?:可真是|可太|真是|太.{0,2}了)/.test(s)) return true;
  return false;
}

function isOtherSubject(s) {
  if (/(?:替|代)[^，。！？]{0,8}(?:说|讲|告诉|记|问|转告)|帮(?!我)[^，。！？]{0,8}(?:说|讲|告诉|记|问|转告)/.test(s)) return true;
  if (/(?:听说|据说|据称|别人说|大家说|群里说|网上说|新闻说|朋友说|同事说|同学说|老板说|领导说|老师说|家人说|我妈说|我爸说|他说|她说|他们说|她们说)/.test(s)) return true;
  if (/我(?:的)?(?:朋友|同事|同学|老板|老师|领导|室友|邻居|闺蜜|兄弟|朋友|家人|家里人|妈|爸|妈妈|爸爸|哥哥|姐姐|弟弟|妹妹|孩子|老婆|老公|对象|男朋友|女朋友|男友|女友|儿子|女儿|爷爷|奶奶|外公|外婆)[^，。！？]{0,6}(?:说|讲|告诉|问|提到|觉得|认为|表示|让我|叫我|要我|嘱咐|提醒|交代)/.test(s)) return true;
  if (/我(?:的)?(?:朋友|同事|同学|老板|老师|领导|室友|邻居|闺蜜|兄弟|家人|家里人|妈|爸|妈妈|爸爸|哥哥|姐姐|弟弟|妹妹|孩子|老婆|老公|对象|男朋友|女朋友|男友|女友|儿子|女儿|爷爷|奶奶|外公|外婆)[^，。！？]{0,10}(?:搬家|搬到|搬去|搬来|搬走|住在|住到|换地方住)/.test(s)) return true;
  if (/我(?:的)?(?:朋友|同事|同学|老板|老师|领导|室友|邻居|闺蜜|哥们|战友|队友|同桌)[^，。！？]{0,6}(?:不|没|也|还|都|喜欢|爱|讨厌|吃|喝|住|在|叫|是|要|想|最|很|特别)/.test(s)) return true;
  if (/(?:^|[，,：:])(?:他|她|他们|她们|它|大家|别人)(?:也|还|都|不|没|很|最|特别|喜欢|爱|吃|喝|是|叫|住|在|有|说|告诉|觉得|认为)/.test(s)) return true;
  if (/(?:^|[，,：:])[\p{Script=Han}]{1,4}(?:说|讲|告诉|问|提到|觉得|认为|表示)\s*(?:[：:，,]|他|她|我|自己|$)/u.test(s)) return true;
  if (/(?:^|[，,])[^我]{0,10}(?:他|她)(?:就|也|还|都|不|没|喜欢|爱|吃|喝|住|叫|是)/.test(s)) return true;
  // A leading bare name such as 小周/老王 is another speaker. Sentences that
  // contain the owner's own 我/咱 are not rejected here (羊肉我不吃 is still
  // the owner), and a trailing body/condition fragment such as 腿有点酸 is not
  // a person subject.
  const bareLead = stripTimeText(s).trim();
  if (!/(?:我|咱)/.test(s)
    && /^(?:(?!我|咱|自己|本人)[\p{Script=Han}]){2,3}(?:也|还|都|当时|刚好|正好|已经|又|再)*(?:不|没|喜欢|爱|讨厌|怕|吃|喝|住|叫|是|在|有|要|想|最|很|特别|搬)/u.test(bareLead)
    && !/^(?:先说|先说好|跟你|提醒|别|不要|以后|周末|晚上|早上|平时|每天|每周|每个|每到|每早|每晚|工作日|节假日|周[一二三四五六日天]|[0-9零一二两三四五六七八九十]+\s*点)/.test(s.trim())) return true;
  if (/[“”「」『』]/.test(s)) return true;
  return false;
}

function skippableSentence(sentence) {
  const s = String(sentence ?? '').trim();
  if (!s) return true;
  if (hasQuestionForm(s)) return true;
  if (isHypothetical(s)) return true;
  if (isJokeOrSarcasm(s)) return true;
  if (isOtherSubject(s)) return true;
  return false;
}

function cleanObject(value) {
  return String(value ?? '')
    .replace(/\s+/g, '')
    .replace(/^[，。！？；：,.!?;:]+/, '')
    .replace(/(?:了|啦|呢|哦|吧|呀|啊|嘛|过|的|而已|什么的|之类的|这些|那些|一点|点儿)+$/g, '')
    .trim();
}

const PERSONAL_RE = new RegExp([
  // Body, injuries, illness, medication and health.
  '(?:半月板|十字韧带|韧带|跟腱|骨折|骨裂|扭伤|拉伤|旧伤|受伤|伤口|疤痕|手术|住院|出院|复查|复诊|体检|看病|就诊|挂号|开药|吃药|服药|用药|药物|处方|输液|打针|疫苗|过敏|发炎|炎症|胃病|胃炎|胃溃疡|鼻炎|咽炎|关节炎|颈椎病|腰椎间盘|椎间盘|高血压|低血压|高血糖|低血糖|糖尿病|心脏病|哮喘|贫血|偏头痛|头疼|头痛|牙疼|牙痛|胃疼|胃痛|肚疼|肚子疼|膝盖疼|腰疼|腰酸|背疼|肩膀疼|脚踝|手腕|发烧|低烧|感冒|咳嗽|失眠|焦虑症|抑郁症|近视|远视|散光|老花|色盲|色弱|左撇子|右撇子|左利手|右利手|过敏体质|疤痕体质|扁平足|怀孕|孕期|月经|例假|生理期|残疾|病史|血压|血糖|血脂|心率|心电图|B超|CT|核磁|疗程|康复|理疗|针灸|膏药|维生素|抗生素|止痛药|消炎药|降压药|降糖药|安眠药|身体不舒服|身子不舒服|病情|症状|医嘱|我(?:的)?(?:头发|皮肤|眼睛|眉毛|睫毛|牙齿|身高|体重|血型|视力|声音|身材|脸型))',
  // Residence, address and fixed/frequent places.
  '(?:住址|地址|门牌|小区|单元楼|楼栋|我家(?:住|在)|我(?:现在)?住(?:在|这儿|那)|住的(?:地方|小区)|老家|籍贯|户口所在地|常住|常去|经常去|固定去|每天(?:都)?去|每周(?:都)?去|每周[一二三四五六日天]都?去|我(?:的)?(?:公司|单位|学校|工作室|健身房|咖啡馆|咖啡店|常去的那家|固定去的|上班的地方|上学的地方)|上班的地方|上学的地方|我(?:在|于)[^，。！？]{1,12}(?:上班|工作|上学|读书|实习|开店|经营))',
  // Documents, accounts, phones and contact details.
  '(?:身份证|护照|驾驶证|驾照|社保卡|医保卡|社保号|户口本|学生证|工牌|证件号|银行卡|信用卡|储蓄卡|卡号|账号|帐号|账户|密码|验证码|手机号|手机号码|电话号码|联系电话|微信号|微信|QQ号|qq号|邮箱|电子邮件|支付宝|网银|学号|工号|会员卡|公交卡|一卡通|(?:\\+?86)?1[3-9]\\d{9}|[\\w.+-]+@[\\w-]+\\.[\\w.-]+)',
  // Family.
  '(?:我(?:的)?(?:爸爸|妈妈|爸|妈|父亲|母亲|父母|爸妈|老公|老婆|丈夫|妻子|对象|男朋友|女朋友|男友|女友|儿子|女儿|孩子|小孩|哥哥|姐姐|弟弟|妹妹|兄弟|姐妹|爷爷|奶奶|外公|外婆|姥姥|姥爷|舅舅|叔叔|阿姨|姑姑|姨妈|表哥|表姐|堂哥|堂姐|家人|家里人|亲戚|家属|岳父|岳母|公公|婆婆|前夫|前妻|继父|继母|养父|养母|哥|姐|弟|妹)|(?:我爸|我妈|父母|爸妈|家人|家里人|老婆|老公|孩子|女儿|儿子|姐姐|哥哥|弟弟|妹妹)(?:住|在|是|做|当|上|退休|生病|住院|身体|今年|岁|结婚|离婚|怀孕)|我(?:家|家里)(?:有|住|人|的|[一二三四五六七八九十0-9]+口人))',
  // Money and financial information.
  '(?:工资|薪水|月薪|年薪|收入|存款|积蓄|余额|贷款|房贷|车贷|网贷|信用卡账单|账单|花呗|借呗|理财|基金|股票|证券|投资|分红|奖金|年终奖|补贴|报销|税后|税前|五险一金|公积金|社保缴费|转账|付款|收款|还款|欠款|借钱|借了|花了.{0,6}(?:元|块|万|千|百|钱)|(?:赚|挣|赔|亏|省|存|花|付|交|借|欠|收到).{0,4}\\d+(?:\\.\\d+)?(?:元|块|万|千|百|w|k)?)',
  // Schedule and travel plans.
  '(?:行程|日程|出差|航班|车次|火车票|机票|登机牌|酒店|民宿|预订|改签|退票|出发|抵达|返程|接机|送机|预约|火车|高铁|(?<!电)动车|我.{0,12}(?:明天|后天|今晚|明晚|下周|下个月|月底|周末|周[一二三四五六日天]).{0,12}(?:去|到|回|飞|出发|出差|开会|上班|加班|面试|看病|医院|机场|车站|见|约|办事|旅游|旅行|搬家|参加|接人|送人)|(?:我|今天|明天|后天|下周|周末).{0,8}(?:要|得|准备|打算|计划).{0,6}(?:去|到|回|飞|出发|出差|开会|上班|加班|面试|看病|医院|机场|车站|见|约|办事)|我.{0,8}(?:医院|诊所|药店|体检|看病))',
].join('|'), 'i');

// Categories that are easy to state without a leading 我/咱/自己: taking
// medicine, family changes and a concrete residence/building address.
const MEDICATION_RE = new RegExp([
  '(?:吃|服|服用|用|用药|吃药|服药|吃点|吃完|吃过|停了|开了|配了|拿药|买药|开药|打针|输液|注射|吊水|雾化|贴膏药|抹药|滴眼药|喷药)[^，。！？；,.;!?]{0,12}(?:药|片|粒|胶囊|冲剂|颗粒|口服液|糖浆|针|剂|胰岛素|维生素|激素|抗生素|止痛|降压|降糖|安眠|处方)',
  '(?:药|片|粒|胶囊|冲剂|颗粒|口服液|糖浆|胰岛素|激素|抗生素|维生素|降压药|降糖药|安眠药|止痛药|消炎药|胃药|感冒药|退烧药|药量|剂量|疗程|处方)[^，。！？；,.;!?]{0,14}(?:吃|服|用|打|停|开|配|拿|买|抹|滴|喷|一日|每天|早晚|饭后|睡前|片|粒|次)',
  '(?:打|贴|输|抹|滴|喷|含|服)(?:了)?[^，。！？；,.;!?]{0,6}(?:针|胰岛素|疫苗|膏药|药片|胶囊|口服液|液)',
].join('|'), 'i');
const FAMILY_CHANGE_RE = /(?:爸|妈|爸爸|妈妈|父亲|母亲|父母|爸妈|老公|老婆|丈夫|妻子|对象|男朋友|女朋友|男友|女友|儿子|女儿|孩子|小孩|哥哥|姐姐|弟弟|妹妹|爷爷|奶奶|外公|外婆|姥姥|姥爷|舅舅|叔叔|阿姨|姑姑|姨妈|表哥|表姐|堂哥|堂姐|家人|家里人|亲戚|家属|另一半|伴侣)[^，。！？；,.;!?]{0,18}(?:离婚|再婚|复婚|改嫁|订婚|结婚|分居|分手|失恋|丧偶|去世|过世|病逝|病故|离世|走了|没了|不在了|住院|手术|生病|病了|确诊|怀孕|备孕|流产|生子|生了|添丁|二胎|领养|收养|断绝关系|离家出走|走失|失踪|失业|裁员|被裁|下岗|破产|欠债|欠.{0,4}(?:钱|债|贷)|坐牢|出狱|搬家|搬到|搬走|搬来|住|身体|工资|收入|退休)/;
// Mental/emotional health, its medication, counselling and sleep treatment.
// Owner statements are personal even when they omit 我/咱/自己.
const MENTAL_HEALTH_RE = /(?:抑郁(?:症|情绪|状态|发作|药)?|焦虑(?:症|情绪|发作|药)?|双相|躁郁|躁狂|精神分裂|强迫症|创伤后应激|应激障碍|惊恐发作|恐慌症|社交恐惧|社恐|进食障碍|厌食症|暴食症|失眠(?:症|药|治疗)?|睡眠障碍|入睡困难|早醒|睡不着|整夜没睡|睡眠门诊|心理(?:问题|疾病|障碍|咨询|治疗|医生|门诊|健康|压力|阴影|创伤|疏导|热线)|精神(?:科|病|疾病|障碍|类药物|科医生|科复查|科门诊)|情绪(?:低落|崩溃|失控|病|障碍|问题|稳定剂)|神经衰弱|植物神经紊乱|躯体化|自残|自伤|自杀|轻生|想不开|抗抑郁|抗焦虑|安眠药|助眠药|助眠|镇静剂|安定片|舍曲林|氟西汀|帕罗西汀|百忧解|佐匹克隆|思诺思|情绪稳定剂|心境稳定剂|心理医生|心理咨询师|心理科)/;
const SELF_CHANGE_RE = /(?:^|[，。；;])\s*(?:下个?月|年底|明年|最近|准备|打算|要|快|已经|刚)?(?:离婚|再婚|复婚|订婚|结婚|怀孕|流产|生二胎|生了|做手术|动手术)/;
const FAMILY_CHANGE_EVENT_RE = /(?:离婚|再婚|复婚|订婚|结婚|分居|分手|失恋|丧偶|去世|过世|病逝|病故|离世|怀孕|备孕|流产|堕胎|生子|添丁|二胎|三胎|领养|收养|断绝关系|离家出走|走失|失踪)/;
const FAMILY_EVENT_RE = /(?:家里|家中|老家|家人|家里人)[^，。！？；,.;!?]{0,10}(?:出事|变故|遭灾|失火|被盗|塌了|生病|住院|手术|去世|过世)/;
const SELF_MOVE_RE = /(?:^|[，。；;])\s*(?:我|咱|自己|本人|家里)[^，。；;]{0,6}(?:搬家|搬到|搬去|搬来|搬走|换地方住)|(?:^|[，。；;])\s*(?:下个?月|年底|明年|最近|准备|打算|要|快|已经|刚)?(?:搬家|搬新家|搬走|换地方住)(?:了|啦)?$/;
const BODY_SYMPTOM_RE = /(?:头疼|头痛|头晕|发烧|低烧|高烧|胃疼|胃痛|胃胀|腹痛|肚子疼|肚子不舒服|拉肚子|小腹疼|小腹痛|腰疼|腰酸|背疼|背痛|胸口疼|胸闷|心慌|嗓子疼|喉咙疼|牙疼|牙痛|膝盖疼|关节疼|腿疼|脚疼|手麻|抽筋|过敏|不耐受|失眠|咳嗽|感冒|流鼻涕|鼻塞|恶心|想吐|呕吐|乏力|没力气|身体不舒服|身子不舒服|不舒服|起疹|出疹|红疹|疹子|风团|荨麻疹|湿疹)/;
// Allergy, intolerance and reactions that follow eating/touching/using a
// specific trigger. The sentence often omits the word 过敏; it still counts
// as personal body information for the owner. Everyday exaggerations and
// other people's reactions are filtered out by nonPersonalContext below.
const ALLERGY_REACTION_RE = /(?:(?:一|每次|只要|只要一|但凡)?(?:吃|喝|碰|沾|闻|用|涂|抹|贴|戴|接触|尝|打|注射|输液|服|敷|含)(?:了|过|到|着)?[^，。！？；,.;!?]{0,12}(?:就|便|会|都会|总是|老是|一直|立刻|马上)[^，。！？；,.;!?]{0,8}(?:起疹|出疹|长疹|红疹|疹子|皮疹|风团|风疙瘩|荨麻疹|红肿|发红|发痒|痒|起包|红包|红点|疙瘩|水肿|肿胀|嘴唇肿|眼皮肿|脸肿|喉咙肿|嗓子肿|喉咙发紧|嗓子发紧|喉咙痒|嗓子痒|嘴唇麻|舌头发麻|喘不上气|喘不过气|呼吸困难|呼吸急促|胸闷|喘|拉肚子|腹泻|腹痛|腹胀|胀气|反酸|烧心|肚子疼|肚子痛|肚子不舒服|胃疼|胃痛|呕吐|上吐下泻|恶心|头晕|头疼|头痛|打喷嚏|流鼻涕|鼻塞|休克|发麻|刺痛|脱皮|蜕皮|起泡)|(?:吃|喝|碰|沾|闻|用|涂|抹|贴|戴|接触|尝|打|注射|输液|服|敷|含)(?:了|过|到|着)?[^，。！？；,.;!?]{0,14}(?:起疹|出疹|红疹|皮疹|疹子|风团|风疙瘩|荨麻疹|红肿|发红|起包|红包|红点|疙瘩|水肿|肿胀|嘴唇肿|眼皮肿|脸肿|喉咙肿|嗓子肿|喉咙发紧|嗓子发紧|喉咙痒|嗓子痒|嘴唇麻|舌头发麻|发痒|喘不上气|喘不过气|呼吸困难|休克)|(?:过敏|不耐受|乳糖不耐|麸质不耐|荨麻疹|起疹子|出疹子|红疹|皮疹|风团))/;
const RESIDENCE_UNIT_RE = /(?:住在?|家住|居住在|搬到|搬去|搬来|搬进|搬回|入住|定居)[^，。！？；,.;!?]{0,24}(?:[0-9零一二两三四五六七八九十]+(?:栋|幢|号楼|单元|层|室|户)|号院|小区|花园|家园|苑|公寓|新村|社区|街道|路|街|巷|弄堂|里弄|村|镇)/;
const BUILDING_ADDRESS_RE = /[0-9零一二两三四五六七八九十]+(?:栋(?!楼)|幢|号楼)(?:[0-9零一二两三四五六七八九十]*(?:单元|室|户|层))?(?:[0-9零一二两三四五六七八九十]+(?:室|户|层|号))?|[0-9零一二两三四五六七八九十]+单元[0-9零一二两三四五六七八九十]+(?:室|户|层|号)?|(?:小区|花园|家园|苑|公寓|新村|里|街|路|巷|村|镇)[^，。！？；,.;!?]{0,12}[0-9零一二两三四五六七八九十]+(?:栋|幢|号楼|单元)/;
const NEWS_CONTEXT_RE = /(?:新闻|报道|热搜|报告(?:里|中|说)?|文章(?:里|中|说)?|科普|研究(?:说|显示|发现)|调查(?:显示|发现)?|数据显示|统计显示|帖子|微博|短视频|网上说|网上有人|据说|听说|电视里|电视上|报纸上|公众号|视频里|电影里|电视剧里|剧情|剧里|剧中|戏里|动画里|动漫里|漫画里|综艺里|纪录片里|节目里|书里|小说里|段子里|故事里|文章里|消息说)/;
const GAME_CONTEXT_RE = /(?:游戏|副本|角色|玩家|队友|敌方|boss|血条|回血|装备|技能|刷怪|打怪|吃鸡|王者|原神|复活|升级)/i;
const THIRD_PARTY_SUBJECT_RE = /(?<![我咱])(?:球员|选手|队员|演员|明星|网红|博主|主播|路人|顾客|乘客|病人|患者|网友|球迷|观众|司机|售货员|服务员|工作人员)/;
const OTHER_SUBJECT_RE = /^(?:(?:今天|昨天|明天|刚才|刚刚|最近|那天|昨晚|早上|晚上|下午|上午|周末)[，,\s]*)?(?:他|她|他们|她们|别人|大家|有人|朋友|同事|同学|老板|领导|邻居|室友|网友|明星|对方|其他人|闺蜜|兄弟|哥们|队友|同桌|亲戚|家人)(?:们)?(?!的(?:家人|父母|孩子))/;
const OTHER_FRIEND_RE = /^我(?:的)?(?:朋友|同事|同学|老板|领导|邻居|室友|闺蜜|兄弟|哥们|队友|同桌|网友|粉丝)/;
const NAMED_OTHER_SUBJECT_RE = /^(?:(?:今天|昨天|明天|刚才|刚刚|最近|那天|昨晚|早上|晚上|下午|上午|周末)[，,\s]*)?(?:小|老|阿)[\p{Script=Han}](?:今天|明天|昨天|最近|上周|下周|下个月|早上|晚上|平时|也|还|都|已经|又|刚|要|准备|打算|去|在|住|搬|吃|喝|得|患|有|做|当|是|被|说|讲|问|家|的)/u;
const SELF_REAL_HEALTH_RE = /我(?:自己|真的|现实|今天|昨天|最近)?[^，。！？；,.;!?]{0,8}(?:生病|住院|手术|发烧|头疼|头痛|胃疼|胃痛|肚子疼|不舒服|受伤|复查|体检)/;
function nonPersonalContext(s) {
  // Exaggerated everyday reactions (辣得冒汗 / 笑到肚子疼) are not personal
  // body information even though they mention a bodily feeling.
  if (/(?:^|[，,。；;])\s*(?:笑|辣|馋|饿|撑|困|累|吓|气|急|冷|热|冻|酸|甜|苦|咸|香|臭|美|帅|萌)(?:得|到|死了?|坏了?)/.test(s)) return true;
  if (/(?:吃|喝)(?:太|得)?(?:多|撑|饱|急|快|辣|凉|冰|热|油|咸|甜)[^，。！？；,.;!?]{0,6}(?:肚子疼|肚子痛|胃疼|胃痛|头疼|头痛|拉肚子|恶心|想吐)/.test(s)) return true;
  if (NEWS_CONTEXT_RE.test(s)) {
    if (!/(?:^|[，。；,;])\s*(?:我|咱|自己|本人|我爸|我妈|父母|爸妈|老公|老婆|孩子|家人)(?!听说|看到|看新闻|刷到)[^，。；,;]{0,12}(?:生病|住院|手术|吃药|服药|发烧|头疼|疼|痛|怀孕|离婚|结婚|工资|收入|住|搬)/.test(s)) return true;
  }
  if (GAME_CONTEXT_RE.test(s) && !SELF_REAL_HEALTH_RE.test(s)) return true;
  if (THIRD_PARTY_SUBJECT_RE.test(s)) return true;
  if (OTHER_SUBJECT_RE.test(s)) return true;
  if (NAMED_OTHER_SUBJECT_RE.test(s)) return true;
  if (OTHER_FRIEND_RE.test(s) && !/(?:我(?:的)?(?:爸|妈|父|母|老公|老婆|丈夫|妻子|对象|孩子|儿子|女儿|哥哥|姐姐|弟弟|妹妹|爷爷|奶奶|外公|外婆|家|自己|本人))/.test(s)) return true;
  // Reactions attributed to another speaker/actor are not the owner's body
  // information even when they use the same food trigger wording.
  if (ALLERGY_REACTION_RE.test(s)
    && /(?:(?:^|[，,。；;：:])\s*(?:他|她|他们|她们|别人|大家|有人|对方|朋友|同事|同学|老板|领导|邻居|室友|闺蜜|兄弟|哥们|队友|同桌|网友|粉丝|顾客|乘客|路人|病人|患者|小[\p{Script=Han}]|老[\p{Script=Han}]|阿[\p{Script=Han}])|(?:听说|据说|别人说|有人说|网上说|群里说|新闻说)){1}/u.test(s)
    && !/(?:(?:^|[，,。；;：:])\s*(?:我|咱|自己|本人))(?!朋友|同事|同学|老板|领导|邻居|室友|闺蜜|兄弟|哥们|队友|同桌|网友|粉丝)/.test(s)) return true;
  return false;
}

export function isPersonal(text) {
  const s = String(text ?? '').replace(/\s+/g, '');
  if (!s.trim()) return false;
  if (nonPersonalContext(s)) return false;
  if (PERSONAL_RE.test(s)) return true;
  if (BODY_SYMPTOM_RE.test(s)) return true;
  if (ALLERGY_REACTION_RE.test(s)) return true;
  if (MEDICATION_RE.test(s)) return true;
  if (FAMILY_CHANGE_RE.test(s) || SELF_CHANGE_RE.test(s) || FAMILY_CHANGE_EVENT_RE.test(s) || FAMILY_EVENT_RE.test(s)) return true;
  if (MENTAL_HEALTH_RE.test(s)) return true;
  if (RESIDENCE_UNIT_RE.test(s) || BUILDING_ADDRESS_RE.test(s) || SELF_MOVE_RE.test(s)) return true;
  return false;
}

function detectPersonal(text) {
  return isPersonal(text);
}

function stripLeadingLead(sentence) {
  const raw = String(sentence ?? '').trim();
  if (!raw) return { view: '', offset: 0 };
  const re = /^(?:(?:我)?\s*(?:先|提前|事先|顺便|对了|那个|嗯|呃)?\s*(?:(?:跟|和|同)?你?(?:说|讲)(?:好|明|明白|清楚|一下|一声|个事)?|说明一下|说明白|讲明白|讲清楚|说明|声明|提醒你?一下|提醒你?|告诉你?|把话说在前(?:面|头)?|丑话说在前(?:面|头)?|说实话|讲真|认真地说|老实说|不瞒你说|先说一声|提前说一声|先说一句|说一句|跟你说个事|说个事)[，,：:\s]*)+/;
  const m = re.exec(raw);
  if (!m || !m[0]) return { view: raw, offset: 0 };
  let idx = m[0].length;
  while (idx < raw.length && /\s/.test(raw[idx])) idx += 1;
  return { view: raw.slice(idx), offset: idx };
}

function extractView(sentence) {
  return stripLeadingLead(sentence).view;
}

const FAMILY_WORDS = '(?:男朋友|女朋友|哥哥|姐姐|弟弟|妹妹|爷爷|奶奶|外公|外婆|姥姥|姥爷|舅舅|叔叔|阿姨|姑姑|姨妈|表哥|表姐|堂哥|堂姐|岳父|岳母|公公|婆婆|前夫|前妻|继父|继母|养父|养母|兄弟姐妹|爸爸妈妈|爸爸|妈妈|父亲|母亲|父母|爸妈|老公|老婆|丈夫|妻子|对象|男友|女友|儿子|女儿|孩子|小孩|兄弟|姐妹|家人|家里人|亲戚|家属|爸|妈|哥|姐|弟|妹)';

function parseBoundary(view) {
  const s = String(view ?? '').trim();
  if (!s) return null;
  const directive = /(?:不要|不许|不准|不能|不可以|禁止|勿|少在|少来|少打扰|少发|少找|少喊|少叫|不喜欢|不希望|不想|不愿意|(?<![特区分类级性识辨派告离])别(?![人样的处]))/;
  if (!directive.test(s)) return null;
  const context = /(?:的时候|时候|时(?:候)?|期间|以后|之前|以前|前|后|[0-9零一二两三四五六七八九十]+\s*点|分钟|小时|早上|上午|中午|下午|晚上|夜里|夜间|凌晨|半夜|深夜|清晨|白天|周末|工作日|节假日|周[一二三四五六日天]|上班|下班|吃饭|睡觉|开会|休息|忙|开车|学习|上课|工作|生病|难受|累|起床|洗澡|健身|运动|看书|打游戏|看电影|通勤|午休|出差)/;
  if (!context.test(s)) return null;
  const behavior = /(?:打|发|找|叫|喊|吵|打扰|联系|敲|催|问|说|提醒|来|去|出声|视频|语音|电话|消息|信息|发消息|打电话|视频通话|叫醒|喊|找|出现|烦|闹|说话|聊天|敲门|按门铃|催我|找我|吵醒|弄醒|拉|拽)/;
  const timingOrdered = /(?:在[^，。！？]{0,16}(?:的时候|时候|时|期间)|(?:的时候|时候|时|期间|以后|之前|以前|前|后)[^，。！？]{0,16}(?:别|不要|不许|不准|不能|不可以|禁止|勿|少)|(?:别|不要|不许|不准|不能|不可以|禁止|勿|少)[^，。！？]{0,18}(?:的时候|时候|时|期间|以后|之前|以前|前|后|[0-9零一二两三四五六七八九十]+\s*点|早上|上午|中午|下午|晚上|夜里|凌晨|半夜|周末|工作日|上班|下班|吃饭|睡觉|开会|休息|忙|开车|学习|上课|工作))/.test(s);
  if (!timingOrdered && !(directive.test(s) && context.test(s) && behavior.test(s))) return null;
  // Negative preferences like "我不吃早饭" are not timing boundaries.
  if (/(?:不吃|不喝|不喜欢吃|讨厌吃)/.test(s) && !(behavior.test(s) && directive.test(s))) return null;
  return {
    category: 'boundary',
    aspectKey: `boundary:${sha1(s.replace(/\s+/g, '').replace(/[，。！？；,.!?;：:]/g, '')).slice(0, 12)}`,
    value: s,
    sign: '',
    object: '',
    categoryLabel: 'boundary',
  };
}

function cleanAddressName(value) {
  return String(value ?? '')
    .replace(/\s+/g, '')
    .replace(/(?:就行了?|就好了?|就可以了?|就行|就好|可以了?|好了|吧|啊|呀|哦|啦|了|嘛|哈|就)+$/g, '')
    .replace(/[，。！？；,.!?;:：]+$/g, '')
    .trim();
}

function parseAddress(view) {
  const s = String(view ?? '').trim();
  if (!s) return null;
  const actionWord = /^(?:起床|吃饭|过去|过来|下来|上去|出去|进来|出来|一声|一下|干嘛|做什么|帮忙|别|不要|发消息|打电话|视频|过来|回家|上班|下班|开会|睡觉)/;
  // Naming preference / requirement.
  if (/(?:别|不要|不用|不必)(?:用|叫|称呼)(?:您|你|全名|大名|敬语|老师|老板|先生|女士)/.test(s)) {
    return { category: 'address', aspectKey: 'address:style', value: s, sign: '', object: 'style', categoryLabel: 'address' };
  }
  const re = /(?:以后|以后你|你以后|平时|直接|就|都)?(叫我|喊我|称呼我|管我叫)([^，。！？；,.!?;:\s]{1,12})/g;
  let best = '';
  let avoid = '';
  let m;
  while ((m = re.exec(s))) {
    const before = s.slice(Math.max(0, m.index - 2), m.index);
    const verbAt = m.index + m[0].indexOf(m[1]);
    const beforeVerb = s.slice(Math.max(0, verbAt - 3), verbAt);
    let name = cleanAddressName(m[2]);
    if (!name || actionWord.test(name)) continue;
    if (/(?:别|不要|不许|不准|别再|不)$/.test(before) || /(?:别|不要|不许|不准|别再|不)$/.test(beforeVerb)) {
      avoid = name;
      continue;
    }
    best = name;
  }
  if (best) {
    return { category: 'address', aspectKey: 'address:call', value: best, sign: 'pos', object: best, categoryLabel: 'address' };
  }
  if (avoid) {
    return { category: 'address', aspectKey: 'address:avoid', value: `别叫${avoid}`, sign: 'neg', object: avoid, categoryLabel: 'address' };
  }
  const nick = /我(?:的)?(?:朋友|同事|大家|家里人|身边人|同学)?(?:都|一般|平时|习惯)?(?:叫我|喊我)([^，。！？；,.!?;:\s]{1,12})/.exec(s);
  if (nick) {
    const name = cleanAddressName(nick[1]);
    if (name && !actionWord.test(name)) {
      return { category: 'address', aspectKey: 'address:nickname', value: name, sign: '', object: name, categoryLabel: 'address' };
    }
  }
  return null;
}

function parseFamily(view) {
  const s = String(view ?? '').trim();
  if (!s) return null;
  // Pets count as family situation as well.
  const pet = /我(?:家)?(?:养了|养着|养过|有)(?:一只|一个|一条|只|条|位)?([^，。！？]{0,6}?(?:猫|狗|宠物|兔子?|鸟|鱼|仓鼠))([^，。！？]{0,14})/.exec(s)
    || /我(?:家|的)?(?:猫|狗|宠物|兔子?|鸟|鱼|仓鼠)(?:叫|名叫|名字叫)([\p{Script=Han}A-Za-z0-9]{1,8})/u.exec(s);
  if (pet) {
    const full = pet[0] || s;
    const animalMatch = /(?:猫|狗|宠物|兔子?|鸟|鱼|仓鼠)/.exec(full);
    const animal = animalMatch ? animalMatch[0] : 'pet';
    const nameMatch = /(?:名字叫|名叫|叫)([\p{Script=Han}A-Za-z0-9]{1,8})/u.exec(s);
    const value = nameMatch ? nameMatch[1] : animal;
    return { category: 'family', aspectKey: `family:pet:${animal}`, value, sign: '', object: animal, categoryLabel: 'family' };
  }
  const relayAfter = /^(?:说|讲|告诉|问|觉得|认为|表示|让我|叫我|要我|嘱咐|提醒|交代)/;
  // Existence / possession: 我有个姐姐, 我家还有两个弟弟, 我没有孩子
  const familyRe = FAMILY_WORDS;
  let m = new RegExp(`(?:我|我家|我们家)(?:还|也)?(?:没有|有|养了|带着)([^，。！？]{0,6}?)(${familyRe})([^，。！？]{0,22})`).exec(s);
  if (!m) {
    m = new RegExp(`[，,]?(?:我|我家|我们家)(?:的)?(${familyRe})([^，。！？]{0,24})`).exec(s);
    if (m) {
      const relation = m[1];
      const rest = String(m[2] || '').trim();
      if (relayAfter.test(rest)) return null;
      let slot = 'exist';
      let value = rest || 'yes';
      if (/(?:是|当|做|从事)/.test(rest)) slot = 'job';
      else if (/(?:住在?|在|老家)/.test(rest) && /(?:住|在)/.test(rest)) slot = 'residence';
      else if (/(?:上|读|念)/.test(rest)) slot = 'school';
      else if (/(?:退休|上班|工作)/.test(rest)) slot = 'work';
      else if (/(?:\d+|[一二三四五六七八九十百]+)\s*岁|属/.test(rest)) slot = 'age';
      else if (/(?:身体|生病|住院|有病|不舒服|过敏|疼|痛)/.test(rest)) slot = 'health';
      else if (/(?:喜欢|爱|爱吃|爱喝|不吃|不喝|讨厌)/.test(rest)) slot = 'preference';
      const clean = String(value).replace(/^[，,。！？\s]+|[，,。！？\s]+$/g, '');
      return { category: 'family', aspectKey: `family:${relation}:${slot}`, value: clean || 'yes', sign: '', object: relation, categoryLabel: 'family' };
    }
  } else {
    const relation = m[2];
    const rest = String(m[3] || '').trim();
    if (relayAfter.test(rest)) return null;
    const hadNone = /没有/.test(m[0] || '') || /^(?:没有|没)/.test(rest);
    let slot = 'exist';
    let value = rest || 'yes';
    if (hadNone) value = 'none';
    else if (/(?:是|当|做|从事)/.test(rest)) slot = 'job';
    else if (/(?:住在?|在|老家)/.test(rest) && /(?:住|在)/.test(rest)) slot = 'residence';
    else if (/(?:上|读|念)/.test(rest)) slot = 'school';
    else if (/(?:退休|上班|工作)/.test(rest)) slot = 'work';
    else if (/(?:\d+|[一二三四五六七八九十百]+)\s*岁|属/.test(rest)) slot = 'age';
    else if (/(?:身体|生病|住院|有病|不舒服|过敏|疼|痛)/.test(rest)) slot = 'health';
    else if (/(?:喜欢|爱|爱吃|爱喝|不吃|不喝|讨厌)/.test(rest)) slot = 'preference';
    const clean = String(value).replace(/^[，,。！？\s]+|[，,。！？\s]+$/g, '');
    return { category: 'family', aspectKey: `family:${relation}:${slot}`, value: clean || 'yes', sign: '', object: relation, categoryLabel: 'family' };
  }
  // "我没有兄弟姐妹" / "我是独生子女"
  if (/(?:我|自己)?(?:没有|没)(?:兄弟姐妹|兄弟|姐妹|孩子|小孩)(?:了)?/.test(s) || /我(?:是)?独生(?:子女|女|子)/.test(s)) {
    return { category: 'family', aspectKey: 'family:exist', value: 'none', sign: 'neg', object: '', categoryLabel: 'family' };
  }
  const members = /(?:我家|我们家)(?:一共|总共)?(?:有)?([0-9一二三四五六七八九十]+)口人/.exec(s);
  if (members) {
    return { category: 'family', aspectKey: 'family:members', value: members[1], sign: '', object: 'members', categoryLabel: 'family' };
  }
  return null;
}

function parseBodyTrait(view) {
  const s = String(view ?? '').trim();
  if (!s) return null;
  if (/(?:左撇子|左利手|左利)/.test(s) && /(?:我|自己)/.test(s)) {
    return { category: 'body', aspectKey: 'body:hand', value: 'left', sign: '', object: 'hand', categoryLabel: 'body' };
  }
  if (/(?:右撇子|右利手|右利)/.test(s) && /(?:我|自己)/.test(s)) {
    return { category: 'body', aspectKey: 'body:hand', value: 'right', sign: '', object: 'hand', categoryLabel: 'body' };
  }
  if (/我(?:两只手|双手|左右手)(?:都)?(?:能|可以)?用/.test(s)) {
    return { category: 'body', aspectKey: 'body:hand', value: 'both', sign: '', object: 'hand', categoryLabel: 'body' };
  }
  let m = /我(?:的)?惯用手(?:是|为)?(左|右)/.exec(s)
    || /(?:我|自己)[^，。！？]{0,8}(?:用|使)(左|右)手/.exec(s)
    || /(?:我|自己)(?:习惯|惯用|一般|平时|总是|一直|通常|经常)?(?:用|使)(左|右)手/.exec(s)
    || /(?:我|自己)(?:写字|吃饭|拿筷子|拿剪刀|用剪刀|打球|画画)(?:都|平时|习惯|一般|总是|一直)?(?:用|使)?(左|右)手/.exec(s)
    || /(?:我|自己)(左|右)手(?:写字|吃饭|拿筷子|更灵活|力气大|有劲|好使|顺手)/.exec(s);
  if (m) {
    return { category: 'body', aspectKey: 'body:hand', value: m[1] === '左' ? 'left' : 'right', sign: '', object: 'hand', categoryLabel: 'body' };
  }
  m = /(?:我|自己)(左眼|右眼|双眼|两只眼睛|眼睛)?(?:有点|比较|一直|先天|天生)?(近视|远视|散光|老花|弱视)([0-9一二三四五六七八九十百]*度)?/.exec(s);
  if (m) {
    return { category: 'body', aspectKey: 'body:eyesight', value: `${m[1] || ''}${m[2]}${m[3] || ''}`, sign: '', object: 'eyesight', categoryLabel: 'body' };
  }
  m = /(?:我|自己)(?:是|天生|有点|属于|向来|一直|从来|本来)*[，,\s]*(色盲|色弱|过敏体质|疤痕体质|扁平足|低血糖|低血压|高血压|贫血|哮喘|晕车|晕船|怕冷|怕热|易过敏体质)/.exec(s);
  if (m) {
    return { category: 'body', aspectKey: `body:condition:${m[1]}`, value: m[1], sign: '', object: m[1], categoryLabel: 'body' };
  }
  m = /(?:我|自己)(头发|皮肤|眼睛|眉毛|睫毛|肤色|脸型|酒窝|声音|身材|牙齿)(?:有点|比较|很|挺|天生|自然|一直|是|有)?([^，。！？；,.!?;:]{1,12})/.exec(s);
  if (m) {
    const val = cleanObject(m[2]);
    if (val) return { category: 'body', aspectKey: `body:feature:${m[1]}`, value: val, sign: '', object: m[1], categoryLabel: 'body' };
  }
  return null;
}

function parseHealth(view) {
  const s = String(view ?? '').trim();
  if (!s) return null;
  let m = /我(?:现在|目前|最近|一直|从小|其实|好像)?对([^，。！？；,.!?;:：]{1,12})过敏/.exec(s);
  if (m) {
    const obj = cleanObject(m[1]);
    if (obj) return { aspectKey: `allergy:${obj}`, value: 'yes', sign: 'neg', object: obj, category: 'health' };
  }
  m = /我(?:最近|一直|现在|平时|今天|这两天)?([^，。！？；,.!?;:：]{1,14}(?:疼|痛|不舒服|发炎|难受|胀|酸|过敏|失眠|发烧|低烧|感冒|咳嗽|鼻塞|拉肚子|头晕|心慌|乏力|恶心|肿|痒))/.exec(s);
  if (m) {
    const cond = cleanObject(m[1]);
    if (cond) return { aspectKey: `health:${cond}`, value: cond, sign: '', object: cond, category: 'health' };
  }
  m = /我(?:有|得了|患了|查出|确诊)(?:点|个)?([^，。！？；,.!?;:：]{1,14}(?:病|炎|症|过敏|旧伤|伤|高血压|低血压|糖尿病|贫血|哮喘|鼻炎|胃炎|颈椎病|腰椎病|失眠|抑郁|焦虑))/.exec(s);
  if (m) {
    const cond = cleanObject(m[1]);
    if (cond) return { aspectKey: `health:${cond}`, value: cond, sign: '', object: cond, category: 'health' };
  }
  m = /我(?:受过|落下|有|留下)(?:的)?([^，。！？；,.!?;:：]{1,12}(?:旧伤|伤|病根|后遗症|疤))/.exec(s);
  if (m) {
    const cond = cleanObject(m[1]);
    if (cond) return { aspectKey: `health:${cond}`, value: cond, sign: '', object: cond, category: 'health' };
  }
  m = /我(?:在|最近在|每天|一直)?(?:吃|服用|用)([^，。！？；,.!?;:：]{1,14}(?:药|片|胶囊|冲剂|中药|西药|降压药|降糖药|维生素|抗生素|止痛药|消炎药))/.exec(s);
  if (m) {
    const drug = cleanObject(m[1]);
    if (drug) return { aspectKey: `health:med:${drug}`, value: drug, sign: '', object: drug, category: 'health' };
  }
  m = /我(?:的)?(?:半月板|膝盖|腰|颈椎|腰椎|胃|肝|肾|心脏|牙|眼睛|嗓子|鼻子|皮肤|头|肚子|腿|脚|手腕|脚踝|肩膀|背)(?:有|受过|落了|落下|伤到|摔到|扭到)?(?:旧伤|伤|毛病|问题|病|炎症)/.exec(s);
  if (m) {
    const val = cleanObject(m[0].replace(/^我(?:的)?/, ''));
    if (val) return { aspectKey: `health:${val}`, value: val, sign: '', object: val, category: 'health' };
  }
  return null;
}

function parseIdentity(view) {
  const s = String(view ?? '').trim();
  if (!s) return null;
  let m = /(?:^|[，,；;：:])\s*我(?:叫|名叫)(?!什么|啥|哪|什么名字)([\p{Script=Han}A-Za-z0-9]{1,16})/u.exec(s);
  if (m) {
    const value = cleanObject(m[1]);
    if (value) return { aspectKey: 'identity:name', value, sign: '', object: value, category: 'identity' };
  }
  m = /我(?:现在|已经)?(?:改名叫|改叫|改名(?:叫|为)?)([\p{Script=Han}A-Za-z0-9]{1,16})/u.exec(s);
  if (m) {
    const value = cleanObject(m[1]);
    if (value) return { aspectKey: 'identity:name', value, sign: '', object: value, category: 'identity' };
  }
  m = /我姓([\p{Script=Han}]{1,3})/u.exec(s);
  if (m) return { aspectKey: 'identity:name', value: m[1], sign: '', object: m[1], category: 'identity' };
  m = /我(?:今年|现在)?(\d{1,3}|[一二三四五六七八九十百]{1,4})岁/.exec(s);
  if (m) return { aspectKey: 'identity:age', value: m[1], sign: '', object: m[1], category: 'identity' };
  m = /我(?:的)?生日(?:是|在|：|:|为)?\s*([^，。！？；,.!?;:：]{1,20})/.exec(s);
  if (m) {
    const value = cleanObject(m[1]);
    if (value) return { aspectKey: 'body:birthday', value, sign: '', object: value, category: 'health' };
  }
  // Another person's move is not the owner's residence, even when it shares a sentence.
  const otherResidence = s.split(/[，,。！？；;]/).some((part) => {
    const c = String(part || '').trim();
    if (!c) return false;
    if (/^(?:我|咱|自己|本人)/.test(c)) {
      return /^我(?:的)?(?:朋友|同事|同学|老板|老师|领导|室友|邻居|闺蜜|兄弟|家人|家里人|妈|爸|妈妈|爸爸|哥哥|姐姐|弟弟|妹妹|孩子|老婆|老公|对象|男朋友|女朋友|男友|女友|儿子|女儿|爷爷|奶奶|外公|外婆)[^。！？]{0,10}(?:搬家|搬到|搬去|搬来|搬走|住在|住到)/.test(c);
    }
    if (/^(?:现在|目前|已经|后来|之后|如今|以后|平时|最近|今天|明天|昨天|早上|晚上|周末|先|然后|不过|但是|而且|所以|因为|结果|最后|还|也|又|就|才)/.test(c)) return false;
    return /^(?:(?!我|咱|自己|本人)[\p{Script=Han}]){1,4}(?:搬家|搬到|搬去|搬来|搬走|住在|住到)/u.test(c);
  });
  if (otherResidence) return null;
  const residenceBad = /^(?:那|这|哪)(?:边|里|儿|个地方)?$|^(?:别处|外地|远方|其他地方)$/;
  const explicitResidence = [
    /我(?:现在|目前|一直|已经)?(?:住在|住|家住|家在|老家在|来自)(?![哪何过得不没的着])([^，。！？；,.!?;:：]{1,24})/,
    /我(?:现在|目前|已经|后来|最近)?(?:搬到了|搬到|搬去|搬来|住到|定居在?)([^，。！？；,.!?;:：]{1,24})/,
    /(?:现在|目前|已经|后来|之后|如今|以后)(?:我)?(?:住在?|搬到|搬去|搬来|住到|定居在?)([^，。！？；,.!?;:：]{1,24})/,
  ];
  for (const re of explicitResidence) {
    const m = re.exec(s);
    if (!m) continue;
    const value = cleanObject(m[1]);
    if (!value) continue;
    if (residenceBad.test(value) || /^(?:哪|什么|哪儿|哪里)/.test(value)) {
      return { aspectKey: 'residence', value: '', vague: true, sign: '', object: '', category: 'residence' };
    }
    return { aspectKey: 'residence', value, sign: '', object: value, category: 'residence' };
  }
  // Vague residence changes: old residence must be withdrawn, no new value.
  if (/(?:我|自己)(?:已经|现在)?(?:搬走|搬家|搬出去|搬离|换地方住|换住|不住|不再住|不(?:再)?住|住的地方(?:换|变|改)|不在原来(?:的)?(?:地方|那里|这儿)?住)/.test(s)) {
    return { aspectKey: 'residence', value: '', vague: true, sign: '', object: '', category: 'residence' };
  }
  m = /我(?:的)?(手机号码|手机号|电话号码|电话|身份证号码|身份证号|身份证|护照号|护照|微信号|微信|QQ号|qq号|账号|帐号|银行卡号|银行卡|邮箱|住址|地址|门牌号)(?:是|为|：|:|叫|绑的是)?\s*([^\s，。！？；,.!?;:：]{1,30})/.exec(s);
  if (m) {
    const value = cleanObject(m[2]);
    if (value) return { aspectKey: `contact:${m[1]}`, value, sign: '', object: m[1], category: 'contact' };
  }
  m = /我(?:的)?(身高|体重|血型|近视度数)(?:是|有|为|：|:|大约|大概)?\s*([^\s，。！？；,.!?;:：]{1,16})/.exec(s);
  if (m) {
    const value = cleanObject(m[2]);
    if (value) return { aspectKey: `body:${m[1]}`, value, sign: '', object: m[1], category: 'health' };
  }
  m = /我(?:在)([^\s，。！？；,.!?;:：]{1,20})(?:工作|上班|上学|读书|就读|实习|任职)/.exec(s);
  if (m) {
    const value = cleanObject(m[1]);
    if (value) return { aspectKey: 'identity:place', value, sign: '', object: value, category: 'identity' };
  }
  return null;
}

const JOB_MARK_RE = /(?:师|员|工|生|手|家|长|经理|主管|老板|医生|大夫|护士|老师|教授|讲师|警察|军人|公务员|司机|厨师|律师|会计|审计|记者|编辑|作家|画家|摄影师|导演|演员|歌手|主播|骑手|快递|外卖|销售|客服|运营|设计|研发|开发|程序|码农|文员|助理|秘书|顾问|教练|翻译|导游|空乘|乘务|药师|技师|技工|农民|个体户|自由职业|创业者?|店主|掌柜|学生|研究生|博士|硕士|本科生|大学生|高中生|初中生|小学生|实习生|学徒|兼职|志愿者|电商|产品经理|项目经理|工程师|建筑师|设计师|咨询师|理财师|营养师|心理咨询师)/;

function parseOccupationActivity(view) {
  const s = String(view ?? '').trim();
  if (!s) return null;
  let m = /我(?:的)?(?:职业|工作|岗位|行业|工种)(?:是|为|做的是|干的是|：|:)?\s*([^，。！？；,.!?;:：]{1,18})/.exec(s);
  if (m) {
    const value = cleanObject(m[1]);
    if (value) return { category: 'identity', aspectKey: 'identity:job', value, sign: '', object: value, categoryLabel: 'identity' };
  }
  m = /我(?:现在|目前|最近|一直)?在([^，。！？；,.!?;:：]{1,14}?)(?:当|做|担任|干)([^，。！？；,.!?;:：]{1,16})/.exec(s);
  if (m) {
    const value = cleanObject(m[2]);
    if (value) return { category: 'identity', aspectKey: 'identity:job', value, sign: '', object: value, categoryLabel: 'identity' };
  }
  m = /我(?:现在|目前|是|做|干|当|从事)(?:一名|一个|个|位)?([^，。！？；,.!?;:：]{1,16})/.exec(s);
  if (m) {
    let candidate = String(m[1] || '').trim();
    let forceJob = false;
    if (/^(?:做|干)/.test(candidate) && (/(?:的|工作|行业|这一行|这行)$/.test(candidate) || /(?:设计|运营|电商|程序|开发|研发|销售|客服|教育|培训|翻译|摄影|剪辑|写作|绘画|餐饮|外卖|快递)/.test(candidate))) {
      candidate = candidate.replace(/^(?:做|干)/, '').replace(/(?:的|工作|行业|这一行|这行)$/, '');
      forceJob = true;
    }
    const clean = cleanObject(candidate);
    if (clean && /^[\p{Script=Han}A-Za-z0-9]{1,14}$/u.test(clean) && (forceJob || JOB_MARK_RE.test(clean))) {
      return { category: 'identity', aspectKey: 'identity:job', value: clean, sign: '', object: clean, categoryLabel: 'identity' };
    }
  }
  m = /我(?:最近|现在|目前|这段时间|这阵子|这几个月|正在|正|一直)?在(准备|准备考|学|学习|写|做|弄|练|备考|复习|赶|忙|搞|研究|开发|设计|装修|找|找房|筹备|参加|考|减肥|健身|练车|带娃|创业|带|负责|管|跑|送|接|开|经营|打理|照看|辅导|教|拍|剪|修|建|搭|加班|出差)([^，。！？；,.!?;:：]{0,20})/.exec(s);
  if (m) {
    const value = cleanObject(`${m[1]}${m[2] || ''}`);
    if (value) return { category: 'activity', aspectKey: 'activity:current', value, sign: '', object: value, categoryLabel: 'activity' };
  }
  m = /我(?:最近|现在|目前|这段时间|这阵子|这几个月|平时|工作上)?(?!已经|刚)(?:负责|带|管|跟进|推动|筹备|忙|搞|做|干|学|练|写|研究|开发|设计|处理)([^，。！？；,.!?;:：]{1,20})/.exec(s);
  if (m) {
    const value = cleanObject(m[1]);
    if (value && !/^(?:了|完|好|过|会|到|懂|错|饭|菜|梦|作业)/.test(value)) {
      return { category: 'activity', aspectKey: 'activity:current', value, sign: '', object: value, categoryLabel: 'activity' };
    }
  }
  m = /我(?:最近|现在|目前|这段时间|这阵子|正在|一直)?(?:忙着|忙|在忙)([^，。！？；,.!?;:：]{1,20})/.exec(s);
  if (m) {
    const value = cleanObject(m[1]);
    if (value) return { category: 'activity', aspectKey: 'activity:current', value, sign: '', object: value, categoryLabel: 'activity' };
  }
  return null;
}

function prefObject(value) {
  const obj = cleanObject(value);
  if (!obj) return '';
  if (/^(?:那个|这个|它|那样|那种|这口|那口|那样东西|这个事|那个事|这些东西|那些东西)$/.test(obj)) return '';
  return obj;
}

function parsePreference(view) {
  const s = String(view ?? '').trim();
  if (!s) return null;
  let m;
  // Allergy.
  m = /我(?:现在|目前|一直|好像)?对([^，。！？；,.!?;:：]{1,12})过敏/.exec(s);
  if (m) {
    const obj = cleanObject(m[1]);
    if (obj) return { aspectKey: `allergy:${obj}`, value: 'yes', sign: 'neg', object: obj, category: 'health' };
  }
  // Positive likes / dislikes.
  m = /我(?:现在|目前|其实|也|还|一直|平时|从小|本来|真的|最近|一般|通常|向来|从来|一向|后来|以前|小时候|总是|总|老|老是|经常|每天|每周)?(?:很|最|更|挺|特别|比较|有点|超级|非常|可|真|太|总|老)?(喜欢|喜爱|爱好|爱|讨厌|厌恶|嫌弃|害怕|怕|受不了|迷上)(?:吃|喝|看|听|玩|去|穿|用|读|做|养|闻|碰|打|画|弹)?(?:一点|点儿|点|些)?([^\s，。！？；,.!?;:：]{1,16})/.exec(s);
  if (m) {
    const verb = m[1] || '';
    const obj = prefObject(m[2]);
    if (obj) {
      const sign = /(?:讨厌|厌恶|嫌弃|害怕|怕|受不了)/.test(verb) ? 'neg' : 'pos';
      return { aspectKey: `pref:${obj}`, value: sign, sign, object: obj, category: 'preference' };
    }
  }
  // Direct negative verbs: 不吃 / 不喝 / 不能吃 / 从不碰 ...
  m = /我(?:现在|目前|本来|最近|平时|向来|从来|一向|后来|以后|已经|也|还)?(?:才|可|根本|一点也|一点也不)?(?:不太|不怎么|不太想|不想|不能|不可以|不敢|从不|从来不|从不怎么|不|没)(?:想|太)?(?:吃|喝|看|听|玩|去|穿|用|读|碰|沾|抽|买|养)(?:一点|点儿|点|些)?([^，。！？；,.!?;:：]{1,16})/.exec(s);
  if (m) {
    const obj = prefObject(m[1]);
    if (obj) return { aspectKey: `pref:${obj}`, value: 'neg', sign: 'neg', object: obj, category: 'preference' };
  }
  // Negative likes: 不喜欢吃 / 不爱喝 / 不太喜欢 ...
  m = /我(?:现在|目前|本来|最近|平时|后来|以前|已经|也|还)?(?:不|并不|不再|再也不|从不|不太|不怎么|没)(?:太|怎么|是)?(?:喜欢|喜爱|爱)(?:吃|喝|看|听|玩|穿|用|读)?(?:一点|点儿|点|些)?([^，。！？；,.!?;:：]{1,16})/.exec(s);
  if (m) {
    const obj = prefObject(m[1]);
    if (obj) return { aspectKey: `pref:${obj}`, value: 'neg', sign: 'neg', object: obj, category: 'preference' };
  }
  // Positive change / acceptance.
  m = /我(?:现在|已经|后来|以后|之后|开始|改|又|也|都)(?:也|都|已经|开始|能|可以|敢|愿意|慢慢)*(?:吃|喝|看|听|玩|去|穿|用|读|碰|沾|抽)(?:一点|点儿|点|些)?([^，。！？；,.!?;:：]{1,16})/.exec(s);
  if (m) {
    const obj = prefObject(m[1]);
    if (obj) return { aspectKey: `pref:${obj}`, value: 'pos', sign: 'pos', object: obj, category: 'preference' };
  }
  m = /我(?:现在|已经|后来|也|能|可以|开始)?(?:能|可以|开始)?接受(?:了)?(?:一点|点儿|点|些)?([^，。！？；,.!?;:：]{1,16})/.exec(s);
  if (m) {
    const obj = prefObject(m[1]);
    if (obj) return { aspectKey: `pref:${obj}`, value: 'pos', sign: 'pos', object: obj, category: 'preference' };
  }
  m = /我(?:现在|已经|后来)?(?:不|不再)(?:排斥|讨厌|反感|忌口)(?:了)?(?:一点|点儿|点|些)?([^，。！？；,.!?;:：]{1,16})/.exec(s);
  if (m) {
    const obj = prefObject(m[1]);
    if (obj) return { aspectKey: `pref:${obj}`, value: 'pos', sign: 'pos', object: obj, category: 'preference' };
  }
  // Temporal positive habits/consumption: 我现在吃香菜了 / 平时喝咖啡
  m = /我(?:现在|目前|已经|后来|以后|之后|开始|改|又|也|都|平时|偶尔|经常|常常|每天|每周|一般|通常|向来|一直|从小)(?:也|都|已经|开始|能|可以|敢|愿意|慢慢)*(?:吃|喝|看|听|玩|去|穿|用|读|碰|沾|抽)(?:一点|点儿|点|些)?([^\s，。！？；,.!?;:：]{1,16})/.exec(s);
  if (m) {
    const obj = prefObject(m[1]);
    if (obj) return { aspectKey: `pref:${obj}`, value: 'pos', sign: 'pos', object: obj, category: 'preference' };
  }
  // Object-first change: 香菜我现在能吃了 / 羊肉我现在吃了
  m = /([^，。！？；,.!?;:\s]{1,12})我(?:现在|已经|后来)?(?:能|可以|敢|开始)?(?:吃|喝|碰|接受)(?:一点|点儿|点|些)?(?:了)?/.exec(s);
  if (m) {
    const obj = prefObject(m[1]);
    if (obj) return { aspectKey: `pref:${obj}`, value: 'pos', sign: 'pos', object: obj, category: 'preference' };
  }
  // Object-first negative: 香菜我不吃了
  m = /([^，。！？；,.!?;:\s]{1,10})我(?:现在|目前|后来|已经)?(?:不|没|不爱|不喜欢|不再)(?:吃|喝|碰|沾)(?:了)?/.exec(s);
  if (m) {
    const obj = prefObject(m[1]);
    if (obj) return { aspectKey: `pref:${obj}`, value: 'neg', sign: 'neg', object: obj, category: 'preference' };
  }
  // Vague preference changes (no clear new value): remove old preference facts.
  if (/(?:那个|这个|它|那样|这口|那口|那样东西)[^，。！？；]{0,10}(?:现在|以后|后来|已经|不再|不|改|开始|能|可以)?[^，。！？；]{0,6}(?:吃|喝|尝|接受|碰|忌口)|(?:现在|以后|后来|已经|不再|不|改|开始|能|可以)[^，。！？；]{0,8}(?:吃|喝|尝|接受|碰)[^，。！？；]{0,6}(?:那个|这个|它|那样)|(?:口味|忌口)(?:变了|改了|换了|不一样)|我(?:现在|后来|已经)?(?:戒了|不忌口了|什么都吃了)/.test(s)) {
    return { aspectKey: '', value: '', vague: true, allAspectPrefix: 'pref:', sign: '', object: '', category: 'preference' };
  }
  return null;
}

function parseSentenceFact(sentence) {
  const raw = String(sentence ?? '').trim();
  if (!raw) return null;
  const view = extractView(raw);
  if (!view) return null;
  return parseBoundary(view)
    || parseAddress(view)
    || parseFamily(view)
    || parseBodyTrait(view)
    || parseHealth(view)
    || parseIdentity(view)
    || parseOccupationActivity(view)
    || parsePreference(view)
    || null;
}

function contentKeyOf(sentence) {
  const stripped = stripTimeText(sentence);
  const tokens = [...meaningfulTokensM5(stripped)].sort();
  if (tokens.length < 2) return '';
  return tokens.join('|');
}

// ---- M5 SQLite tables and incremental indexing -------------------------

const PROFILE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS profile_facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_key TEXT NOT NULL,
  fact_key TEXT NOT NULL,
  aspect_key TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  sign TEXT NOT NULL DEFAULT '',
  gist TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '[]',
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  personal INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL,
  from_at INTEGER NOT NULL,
  superseded_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_profile_facts_conv ON profile_facts(conversation_key, from_at, superseded_at);
CREATE INDEX IF NOT EXISTS idx_profile_facts_aspect ON profile_facts(conversation_key, aspect_key, superseded_at);
CREATE TABLE IF NOT EXISTS profile_repeat_groups (
  conversation_key TEXT NOT NULL,
  group_id TEXT NOT NULL,
  place TEXT NOT NULL DEFAULT '',
  action_cat TEXT NOT NULL DEFAULT '',
  object_chars TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY(conversation_key, group_id)
);
CREATE TABLE IF NOT EXISTS profile_repeat_obs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_key TEXT NOT NULL,
  group_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  local_date TEXT NOT NULL DEFAULT '',
  gist TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '[]',
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  personal INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_profile_repeat_obs_group ON profile_repeat_obs(conversation_key, group_id, at);
CREATE TABLE IF NOT EXISTS m5_owner_messages (
  conversation_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  local_date TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  PRIMARY KEY(conversation_key, message_id)
);
CREATE INDEX IF NOT EXISTS idx_m5_owner_messages_time ON m5_owner_messages(conversation_key, at);
`;

function tableExists(db, name) {
  try {
    const row = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(String(name));
    return Boolean(row);
  } catch {
    return false;
  }
}

export function ensureProfileSchema(db, { resetBuiltMeta = true } = {}) {
  if (!db || typeof db.exec !== 'function') return;
  const missing = !tableExists(db, 'profile_facts')
    || !tableExists(db, 'profile_repeat_groups')
    || !tableExists(db, 'profile_repeat_obs')
    || !tableExists(db, 'm5_owner_messages');
  if (missing && resetBuiltMeta) {
    // Mark the M5 build incomplete before any partially-created schema can be
    // observed, so an interruption halfway through upgrade is resumed later.
    try {
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('m5_built', '0')").run();
    } catch {}
  }
  db.exec(PROFILE_SCHEMA_SQL);
  // [M5] helps the existing key-index load use the conversation index instead of
  // scanning all active events when chat sync refreshes one conversation.
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_m5_events_conv_status ON events(conversation_key, status)'); } catch {}
  ACTIVE_FACT_CACHE.delete(db);
  REPEAT_CACHE.delete(db);
  try { stmtsFor(db); } catch {}
}

export function resetProfileTables(db) {
  if (!db || typeof db.exec !== 'function') return;
  try {
    db.exec('DELETE FROM profile_facts; DELETE FROM profile_repeat_groups; DELETE FROM profile_repeat_obs; DELETE FROM m5_owner_messages;');
  } catch {}
  DB_STMTS.delete(db);
  ACTIVE_FACT_CACHE.delete(db);
  REPEAT_CACHE.delete(db);
  PROFILE_BATCH.delete(db);
}

export function beginProfileBatch(db) {
  if (!db) return;
  if (!PROFILE_BATCH.has(db)) PROFILE_BATCH.set(db, { facts: new Map(), dirty: new Map() });
}

function factStateFromRow(row) {
  const sourceIds = parseJsonArray(row.source_ids_json);
  const details = parseJsonArray(row.details_json);
  return {
    id: Number(row.id),
    key: String(row.conversation_key ?? ''),
    aspectKey: String(row.aspect_key ?? ''),
    value: String(row.value ?? ''),
    category: String(row.category ?? ''),
    sign: String(row.sign ?? ''),
    gist: String(row.gist ?? ''),
    details,
    sourceIds,
    sourceIdSet: new Set(sourceIds),
    personal: Number(row.personal) === 1 ? 1 : 0,
    at: Number(row.at) || 0,
    fromAt: Number(row.from_at) || 0,
    dirty: false,
    fromDb: true,
  };
}

function batchFactKey(key, aspect) {
  return `${String(key)}\u0000${String(aspect)}`;
}

function getActiveFactState(db, st, key, aspect) {
  const batch = PROFILE_BATCH.get(db);
  const cacheKey = batchFactKey(key, aspect);
  if (batch && batch.facts.has(cacheKey)) return batch.facts.get(cacheKey);
  let row = null;
  try { row = st.activeByAspect.get(key, aspect); } catch { row = null; }
  const state = row ? factStateFromRow(row) : null;
  if (batch) batch.facts.set(cacheKey, state);
  return state;
}

function mergeStateSourceIds(state, ids) {
  const list = Array.isArray(ids) ? ids : [ids];
  for (const value of list) {
    const id = String(value ?? '');
    if (!id || state.sourceIdSet.has(id)) continue;
    state.sourceIdSet.add(id);
    state.sourceIds.push(id);
  }
}

function flushFactState(st, state) {
  if (!state || !state.dirty) return;
  st.updateFactMerge.run(
    state.gist,
    JSON.stringify(state.details || []),
    JSON.stringify(state.sourceIds || []),
    state.personal ? 1 : 0,
    state.at,
    state.fromAt,
    state.value,
    state.id
  );
  state.dirty = false;
}

function markFactStateDirty(db, st, state) {
  const batch = PROFILE_BATCH.get(db);
  state.dirty = true;
  if (batch) {
    batch.dirty.set(state.id, state);
    return;
  }
  flushFactState(st, state);
}

function insertFactState(db, st, key, aspect, value, category, sign, gist, details, sourceIds, personal, at, fromAt) {
  const detailsList = Array.isArray(details) ? details.slice() : [];
  const sourceList = Array.isArray(sourceIds) ? sourceIds.slice() : [];
  const info = st.insertFact.run(
    key, aspect, aspect, value, category, sign, gist,
    JSON.stringify(detailsList), JSON.stringify(sourceList), personal ? 1 : 0, at, fromAt
  );
  const state = {
    id: Number(info?.lastInsertRowid),
    key: String(key),
    aspectKey: String(aspect),
    value: String(value ?? ''),
    category: String(category ?? ''),
    sign: String(sign ?? ''),
    gist: String(gist ?? ''),
    details: detailsList,
    sourceIds: sourceList.map(String),
    sourceIdSet: new Set(sourceList.map(String)),
    personal: personal ? 1 : 0,
    at: Number(at) || 0,
    fromAt: Number(fromAt) || 0,
    dirty: false,
    fromDb: false,
  };
  const batch = PROFILE_BATCH.get(db);
  if (batch) batch.facts.set(batchFactKey(key, aspect), state);
  return state;
}

function batchDropFactStates(db, st, key, aspect, prefix = false) {
  const batch = PROFILE_BATCH.get(db);
  if (!batch || !batch.facts.size) return;
  const base = String(aspect || '').replace(/%+$/, '');
  for (const [cacheKey, state] of [...batch.facts]) {
    if (!state) continue;
    if (state.key !== String(key)) continue;
    const matches = prefix ? state.aspectKey.startsWith(base) : state.aspectKey === String(aspect);
    if (!matches) continue;
    if (state.dirty) flushFactState(st, state);
    batch.dirty.delete(state.id);
    batch.facts.delete(cacheKey);
  }
}

export function flushProfileBatch(db) {
  const batch = PROFILE_BATCH.get(db);
  if (!batch || !batch.dirty.size) return;
  const st = stmtsFor(db);
  const list = [...batch.dirty.values()].sort((a, b) => a.id - b.id);
  for (const state of list) flushFactState(st, state);
  batch.dirty.clear();
}

export function endProfileBatch(db, ok = true) {
  const batch = PROFILE_BATCH.get(db);
  if (!batch) return;
  try {
    if (ok) flushProfileBatch(db);
  } finally {
    PROFILE_BATCH.delete(db);
    if (!ok) {
      ACTIVE_FACT_CACHE.delete(db);
      REPEAT_CACHE.delete(db);
    }
  }
}

function loadedActiveFactCache(db, key) {
  const byDb = ACTIVE_FACT_CACHE.get(db);
  return byDb ? byDb.get(String(key)) || null : null;
}

function activeFactCacheFor(db, st, key) {
  const k = String(key);
  let byDb = ACTIVE_FACT_CACHE.get(db);
  if (!byDb) { byDb = new Map(); ACTIVE_FACT_CACHE.set(db, byDb); }
  let cache = byDb.get(k);
  if (cache) return cache;
  cache = {
    byId: new Map(),
    prefByObj: new Map(),
    prefCount: 0,
    maxObjLen: 0,
    residenceIds: new Set(),
    jobIds: new Set(),
  };
  let rows = [];
  try { rows = st.activeByConv.all(k); } catch { rows = []; }
  for (const row of rows) cacheAddActiveFactRow(cache, row);
  byDb.set(k, cache);
  return cache;
}

function cacheRemoveActiveFactId(cache, id) {
  const row = cache.byId.get(id);
  if (!row) return;
  cache.byId.delete(id);
  const aspect = row.aspect_key;
  if (aspect.startsWith('pref:')) {
    cache.prefCount = Math.max(0, cache.prefCount - 1);
    const obj = aspect.slice(5);
    const set = cache.prefByObj.get(obj);
    if (set) {
      set.delete(id);
      if (!set.size) cache.prefByObj.delete(obj);
    }
  } else if (aspect === 'residence') cache.residenceIds.delete(id);
  else if (aspect === 'identity:job') cache.jobIds.delete(id);
}

function cacheAddActiveFactRow(cache, row) {
  const id = Number(row.id);
  if (!Number.isFinite(id) || cache.byId.has(id)) return;
  const aspect = String(row.aspect_key ?? '');
  if (!(aspect.startsWith('pref:') || aspect === 'residence' || aspect === 'identity:job')) return;
  cache.byId.set(id, { id, aspect_key: aspect, value: String(row.value ?? '') });
  if (aspect.startsWith('pref:')) {
    cache.prefCount += 1;
    const obj = aspect.slice(5);
    if (obj) {
      let set = cache.prefByObj.get(obj);
      if (!set) { set = new Set(); cache.prefByObj.set(obj, set); }
      set.add(id);
      if (obj.length > cache.maxObjLen) cache.maxObjLen = obj.length;
    }
  } else if (aspect === 'residence') cache.residenceIds.add(id);
  else if (aspect === 'identity:job') cache.jobIds.add(id);
}

function cacheRemoveActiveFactAspect(cache, aspect) {
  const target = String(aspect ?? '');
  if (target.startsWith('pref:')) {
    const obj = target.slice(5);
    const set = cache.prefByObj.get(obj);
    if (set) for (const id of [...set]) cacheRemoveActiveFactId(cache, id);
    // Active rows with an empty object are not in prefByObj.
    if (!obj) {
      for (const [id, row] of [...cache.byId]) if (row.aspect_key === target) cacheRemoveActiveFactId(cache, id);
    }
    return;
  }
  if (target === 'residence') { for (const id of [...cache.residenceIds]) cacheRemoveActiveFactId(cache, id); return; }
  if (target === 'identity:job') { for (const id of [...cache.jobIds]) cacheRemoveActiveFactId(cache, id); }
}

function cacheRemoveActiveFactPrefix(cache, prefix) {
  const raw = String(prefix ?? '');
  const base = raw.endsWith('%') ? raw.slice(0, -1) : raw;
  for (const [id, row] of [...cache.byId]) {
    if (row.aspect_key.startsWith(base)) cacheRemoveActiveFactId(cache, id);
  }
}

function stmtsFor(db) {
  let st = DB_STMTS.get(db);
  if (st) return st;
  const rawInsertFact = db.prepare(
    `INSERT INTO profile_facts(conversation_key, fact_key, aspect_key, value, category, sign, gist, details_json, source_ids_json, personal, at, from_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const rawUpdateFactMerge = db.prepare(
    'UPDATE profile_facts SET gist = ?, details_json = ?, source_ids_json = ?, personal = ?, at = ?, from_at = ?, value = ? WHERE id = ?'
  );
  const rawSupersedeAspect = db.prepare('UPDATE profile_facts SET superseded_at = ? WHERE conversation_key = ? AND aspect_key = ? AND superseded_at IS NULL');
  const rawSupersedePrefix = db.prepare("UPDATE profile_facts SET superseded_at = ? WHERE conversation_key = ? AND aspect_key LIKE ? AND superseded_at IS NULL");
  st = {
    insertOwnerMsg: db.prepare('INSERT OR IGNORE INTO m5_owner_messages(conversation_key, message_id, at, local_date, text) VALUES (?, ?, ?, ?, ?)'),
    ownerRange: db.prepare('SELECT message_id, at, text, local_date FROM m5_owner_messages WHERE conversation_key = ? AND at >= ? AND at <= ? ORDER BY at ASC, message_id ASC'),
    ownerById: db.prepare('SELECT 1 AS x FROM m5_owner_messages WHERE conversation_key = ? AND message_id = ? LIMIT 1'),
    activeByAspect: db.prepare('SELECT * FROM profile_facts WHERE conversation_key = ? AND aspect_key = ? AND superseded_at IS NULL ORDER BY id DESC LIMIT 1'),
    activeByConv: db.prepare('SELECT * FROM profile_facts WHERE conversation_key = ? AND superseded_at IS NULL ORDER BY id ASC'),
    allByConv: db.prepare('SELECT * FROM profile_facts WHERE conversation_key = ? ORDER BY at ASC, id ASC'),
    insertFact: {
      run(...args) {
        const info = rawInsertFact.run(...args);
        const cache = loadedActiveFactCache(db, args[0]);
        if (cache) {
          cacheAddActiveFactRow(cache, {
            id: Number(info?.lastInsertRowid),
            aspect_key: String(args[2]),
            value: String(args[3]),
          });
        }
        return info;
      },
    },
    updateFactMerge: rawUpdateFactMerge,
    supersedeAspect: {
      run(...args) {
        batchDropFactStates(db, st, args[1], args[2], false);
        const info = rawSupersedeAspect.run(...args);
        const cache = loadedActiveFactCache(db, args[1]);
        if (cache) cacheRemoveActiveFactAspect(cache, args[2]);
        return info;
      },
    },
    supersedePrefix: {
      run(...args) {
        batchDropFactStates(db, st, args[1], args[2], true);
        const info = rawSupersedePrefix.run(...args);
        const cache = loadedActiveFactCache(db, args[1]);
        if (cache) cacheRemoveActiveFactPrefix(cache, args[2]);
        return info;
      },
    },
    repeatGroups: db.prepare('SELECT * FROM profile_repeat_groups WHERE conversation_key = ? ORDER BY created_at ASC, group_id ASC'),
    insertGroup: db.prepare('INSERT INTO profile_repeat_groups(conversation_key, group_id, place, action_cat, object_chars, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    updateGroup: db.prepare('UPDATE profile_repeat_groups SET place = ?, action_cat = ?, object_chars = ? WHERE conversation_key = ? AND group_id = ?'),
    insertObs: db.prepare(
      `INSERT INTO profile_repeat_obs(conversation_key, group_id, message_id, at, local_date, gist, details_json, source_ids_json, personal)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),
    obsByGroup: db.prepare('SELECT * FROM profile_repeat_obs WHERE conversation_key = ? AND group_id = ? ORDER BY at ASC, id ASC'),
  };
  DB_STMTS.set(db, st);
  return st;
}

function parseJsonArray(value) {
  try {
    const arr = JSON.parse(String(value || '[]'));
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

function mergeSourceIds(a, b) {
  const out = [];
  const seen = new Set();
  for (const id of [...(a || []), ...(b || [])]) {
    const s = String(id ?? '');
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}

function upsertMergedFact(db, st, key, aspect, value, category, sign, gist, details, sourceIds, personal, at) {
  const existing = st.activeByAspect.get(key, aspect);
  if (existing) {
    if (String(existing.value) === String(value)) {
      const mergedIds = mergeSourceIds(parseJsonArray(existing.source_ids_json), sourceIds);
      const existingDetails = parseJsonArray(existing.details_json);
      const mergedDetails = details && details.length ? details : existingDetails;
      const fromAt = Math.min(Number(existing.from_at) || at, at);
      st.updateFactMerge.run(gist, JSON.stringify(mergedDetails), JSON.stringify(mergedIds), personal || Number(existing.personal) === 1 ? 1 : 0, at, fromAt, value, existing.id);
      return;
    }
    st.supersedeAspect.run(at, key, aspect);
  }
  st.insertFact.run(key, aspect, aspect, String(value ?? ''), String(category ?? ''), String(sign ?? ''), gist, JSON.stringify(details || []), JSON.stringify(sourceIds || []), personal ? 1 : 0, at, at);
}

const PLACE_WORDS = '(?:阳台|露台|厨房|客厅|卧室|书房|餐厅|餐桌|卫生间|浴室|厕所|门口|玄关|楼下|楼上|小区|公园|河边|江边|湖边|海边|河堤|江堤|湖堤|海堤|堤坝|河岸|江岸|湖岸|海岸|岸边|绿道|步道|跑道|操场|球场|广场|健身房|游泳馆|游泳池|泳池|图书馆|书店|咖啡馆|咖啡店|茶馆|超市|菜市场|菜场|市场|商场|商店|地铁站|车站|公交站|公司|办公室|学校|校园|教室|食堂|宿舍|医院|诊所|药店|银行|邮局|院子|花园|天台|楼顶|窗台|书桌|床头|沙发|机场|火车站|运动场|小路|山路|街角|路口|巷子|胡同|菜园|果园|农田|田里|山上|山脚|树林|林子里|动物园|植物园|博物馆|美术馆|展览馆|电影院|剧院|琴房|画室|自习室|会议室|社区|养老院|福利院|体育馆|球馆|游乐园|乐园|码头|家里|家)';
const PLACE_EXPLICIT_RE = new RegExp(PLACE_WORDS, 'gu');
const PLACE_GENERIC_RE = /(?:(?!我|你|他|她|它|咱|的|在|去|到|回|了|着|过|和|跟|与|把|被|让|给|是|有|这|那|每|昨|今|明|早|晚|午|夜|上|下|里|外|中|前|后|个|家|间|座|条|片|块|只|次|趟|圈|又|再|还|也|就|都|才|很|太|更|最|不|没|别|要|会|能|可|来|走|跑|骑|坐|站|躺|呆|待|看|听|吃|喝|买|逛|玩|做|干|学|练|写|读|画|弹|唱|跳|游|打|洗|泡|种|浇|养|喂|遛|收|送|接|取|寄|修|搬|换|穿|脱|戴|拿|放|找|转|绕|沿|经|过)[\p{Script=Han}]){1,3}(?:街|路|巷|桥|山|湖|河|江|海|村|镇|岛|湾|滩|谷|峰|岭|林|园|馆|店|院|校|站|堤|岸|场|楼|室|厅|台|池|港|寺|庙)/gu;
const PLACE_STOP_CHARS = new Set('我你他她它的在了去回到和跟与把被让给是有这那每昨今明早晚午夜上中下里外前后面个家间座条片块只次趟圈又再还也就都才很太更最不没别要会能可来走跑骑坐站躺呆待看听吃喝买逛玩做干学练写读画弹唱跳游打洗泡种浇养喂遛收送接取寄修搬换穿脱戴拿放找转绕沿经过一');
const ACTION_CUT_RE = /(?:浇花|浇水|洒水|养花|种花|种菜|跑步|慢跑|晨跑|夜跑|长跑|散步|遛弯|快走|走路|健身|锻炼|撸铁|游泳|骑车|打球|看书|读书|阅读|看报|学习|复习|备考|刷题|练字|练琴|弹琴|画画|写字|做饭|下厨|炒菜|煮饭|烧菜|打扫|收拾|整理|加班|开会|冥想|打坐|遛狗|遛猫|浇|洒|养|种|打理|侍弄|伺候|照看|照顾|跑|走|游|骑|打|看|读|学|复习|练|画|弹|写|喝|吃|买|逛|喂|遛|做|炒|煮|烧|洗|泡|坐|躺|玩|睡|刷|聊|工作|上班|加班|给|帮|和|跟|把|开|上|下)/;

function findPlaceMention(text) {
  const s = String(text ?? '').replace(/\s+/g, '');
  if (!s) return '';
  const collect = (re) => {
    let best = null;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s))) {
      if (!m[0]) { re.lastIndex += 1; continue; }
      const end = m.index + m[0].length;
      if (!best || end > best.end) best = { start: m.index, end };
      if (re.lastIndex <= m.index) re.lastIndex = m.index + 1;
    }
    return best;
  };
  let hit = collect(PLACE_EXPLICIT_RE);
  if (!hit) hit = collect(PLACE_GENERIC_RE);
  if (!hit) return '';
  let start = hit.start;
  let extra = 0;
  while (start > 0 && extra < 3 && /\p{Script=Han}/u.test(s[start - 1]) && !PLACE_STOP_CHARS.has(s[start - 1])) {
    start -= 1;
    extra += 1;
  }
  return normalizePlace(s.slice(start, hit.end)) || normalizePlace(s.slice(hit.start, hit.end));
}

function extractPlace(view) {
  const s = stripTimeText(stripLeadingLead(view).view);
  const re = /(?:在|去|(?<![碰看听遇想等做收拿找买见感受睡醒察觉注意])到|回|往|绕|沿着?|顺着?|经过|路过|穿过|走过|跑到|走到|骑到|坐到|停在|待在|留在|住在)(?:了|过|着)?([^，。！？；,.;!?\s]{1,16})/g;
  const forbidden = /^(?:饭|东西|地方|那里|这里|那边|这边|外面|里面|时候|早上|晚上|上午|下午|中午|那边|这儿|那儿)$/;
  let m;
  while ((m = re.exec(s))) {
    let raw = m[1] || '';
    let candidate = findPlaceMention(raw);
    if (!candidate) {
      const cut = raw.search(ACTION_CUT_RE);
      if (cut >= 0) raw = raw.slice(0, cut);
      raw = raw.replace(/^(?:那|这|一|几)?(?:个|家|间|座|条|处|片|块)?/, '').trim();
      raw = raw.replace(/(?:多|一趟|一圈|一会儿|会儿|了|着|过|的)+$/g, '').replace(/(?:多|一|两|几|半|整)+$/g, '');
      if (raw && !forbidden.test(raw)) candidate = normalizePlace(raw);
    }
    if (candidate && !forbidden.test(candidate) && (candidate === '家' || candidate.length >= 2)) return candidate;
  }
  const fallback = findPlaceMention(s);
  return fallback && !forbidden.test(fallback) && (fallback === '家' || fallback.length >= 2) ? fallback : '';
}

function normalizePlace(place) {
  let p = String(place ?? '').replace(/\s+/g, '');
  p = p.replace(/^(?:在|去|到|回|往|绕|沿着?|顺着?|经过|路过|穿过|从|了|过|着|的)+/, '');
  p = p.replace(/(?:那家|这家|一家|那个|这个|附近(?:的)?|常去(?:的)?|固定(?:的)?|旁边(?:的)?|门口(?:的)?|楼上(?:的)?|楼下(?:的)?)/g, '');
  p = p.replace(/(?:那边|这边|那里|这里|里面|外面|一带|附近|里头|外边|那边|这边|那里|这里|里面|外面|里|上|中)+$/g, '');
  if (p === '家' || p === '家里') return '家';
  return p.trim();
}

function placesMatch(a, b) {
  const x = normalizePlace(a);
  const y = normalizePlace(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) >= 2;
  return false;
}

function actionCategory(text) {
  const s = String(text ?? '');
  if (/(?:浇|洒水|养花|种花|种菜|打理.{0,3}(?:花|草|菜|盆栽)|侍弄|伺候.{0,3}(?:花|草|菜)|照看.{0,3}(?:花|草))/.test(s)) return 'garden';
  if (/(?:跑步|慢跑|晨跑|夜跑|长跑)/.test(s)) return 'run';
  if (/(?:散步|遛弯|快走|走路)/.test(s)) return 'walk';
  if (/(?:健身|锻炼|撸铁|练器械|瑜伽|拉伸)/.test(s)) return 'gym';
  if (/(?:太极|打拳|跳舞|广场舞)/.test(s)) return 'exercise';
  if (/(?:游泳|泡泳池)/.test(s)) return 'swim';
  if (/(?:看书|读书|阅读|看报|看[^，。！？]{0,3}书|读[^，。！？]{0,3}书)/.test(s)) return 'read';
  if (/(?:学习|复习|备考|刷题|练字|写作业|上课)/.test(s)) return 'study';
  if (/(?:做饭|下厨|炒菜|煮饭|烧菜)/.test(s)) return 'cook';
  if (/(?:买菜|逛超市|逛市场|采购|买[^，。！？]{0,5}(?:菜|肉|水果|东西|日用品)|逛[^，。！？]{0,4}(?:市场|超市|菜市场|商场))/.test(s)) return 'shop';
  if (/(?:喂|遛狗|遛猫|铲屎|撸猫|撸狗|照顾.{0,2}(?:猫|狗))/.test(s)) return 'pet';
  if (/(?:弹琴|钢琴|吉他|练琴|唱歌)/.test(s)) return 'music';
  if (/(?:画画|写生|练画|书法)/.test(s)) return 'art';
  if (/(?:上班|工作|办公|加班)/.test(s)) return 'work';
  if (/(?:打坐|冥想|祈祷)/.test(s)) return 'meditate';
  if (/(?:咖啡|咖啡店|咖啡馆)/.test(s) && /(?:喝|买|泡|来|坐)/.test(s)) return 'coffee';
  if (/(?:喝茶|泡茶|品茶)/.test(s)) return 'tea';
  return '';
}

const HABIT_NOISE_RE = /(?:每天|每周|每个?周末|每|周末|平时|一般|通常|经常|常常|总是|老是|一直|向来|习惯|每次|一到|每到|早上|早晨|上午|中午|下午|晚上|夜里|夜间|凌晨|饭后|睡前|下班后|放学后|起床后|周[一二三四五六日天]|每月|都会|还会|自己|我们|咱们|我|都|会|要|去|来|到|在|的|了|着|过|一下|一会儿|一些|点儿|那|这|几|盆|只|个|圈|趟|杯|碗|盘|份|把|给|让|帮|和|跟|就|才|又|再|还|很|挺|比较|特别|能|可以|喜欢|爱|开始|先|然后|顺便|好好|慢慢)/g;

const ACTION_VERB_RE = /(?:浇水|洒水|打理|侍弄|伺候|照看|照顾|跑步|慢跑|晨跑|夜跑|长跑|散步|遛弯|快走|走路|健身|锻炼|撸铁|游泳|骑车|打球|看书|读书|阅读|看报|学习|复习|备考|刷题|练字|写字|练琴|弹琴|画画|下厨|炒菜|做饭|煮饭|烧菜|打扫|收拾|整理|加班|开会|冥想|打坐|遛狗|遛猫|浇|洒|养|种|跑|散|健|游|骑|打|看|读|学|习|复|备|考|刷|题|练|弹|画|写|喝|吃|买|逛|喂|遛|做|炒|煮|烧|洗|泡|坐|躺|工|作|上|班|加|开|会|给|帮|让|跟|和|把)/g;

function habitFeatures(view) {
  const raw = stripLeadingLead(view).view;
  const place = extractPlace(raw);
  const action = actionCategory(raw);
  let text = raw;
  if (place) {
    const esc = place.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(esc, 'g'), ' ');
  }
  text = stripTimeText(text).replace(HABIT_NOISE_RE, ' ').replace(ACTION_VERB_RE, ' ').replace(/[^\p{Script=Han}A-Za-z0-9]/gu, '');
  const chars = [...new Set([...text])].sort().join('');
  return { place, actionCat: action, objects: chars };
}

function featureSimilarity(group, feat) {
  const gp = String(group.place || '');
  const fp = String(feat.place || '');
  if (gp && fp && !placesMatch(gp, fp)) return 0;
  const ga = String(group.action_cat || '');
  const fa = String(feat.actionCat || '');
  if (ga && fa && ga !== fa) return 0;
  const go = new Set(String(group.object_chars || '').split('').filter(Boolean));
  const fo = new Set(String(feat.objects || '').split('').filter(Boolean));
  let shared = 0;
  for (const ch of go) if (fo.has(ch)) shared += 1;
  const minLen = Math.min(go.size, fo.size);
  let objScore = 0;
  if (go.size === 0 && fo.size === 0) objScore = 1;
  else if (minLen > 0) objScore = shared / minLen;
  if (gp && fp) {
    if (!placesMatch(gp, fp)) return 0;
    if (ga && fa) return 0.85 + 0.15 * objScore;
    if (ga || fa) {
      if (go.size > 0 && fo.size > 0) return objScore >= 0.5 ? 0.5 + objScore : 0;
      return 0.4;
    }
    if (go.size > 0 && fo.size > 0) return objScore >= 0.34 ? 0.6 + objScore : 0;
    return 0.35;
  }
  if (ga && fa && ga === fa) {
    if (go.size > 0 && fo.size > 0) return objScore >= 0.34 ? 0.5 + objScore : 0;
    return 0.55;
  }
  if (go.size > 0 && fo.size > 0) return objScore >= 0.5 ? 0.4 + objScore : 0;
  return 0;
}

function isRoutineHabitView(view, fact) {
  const s = stripLeadingLead(view).view;
  if (fact && ['boundary', 'address', 'family', 'occupation', 'activity', 'identity', 'residence', 'contact', 'health', 'body'].includes(fact.category)) return false;
  const hasRoutine = /(?:每天|每周|每个?周末|周末|平时|一般|通常|经常|常常|总是|老是|向来|一直|习惯|每次|一到|每到|早上|早晨|上午|中午|下午|晚上|夜里|饭后|睡前|下班后|放学后|起床后|周[一二三四五六日天]|每月)/.test(s);
  const place = extractPlace(s);
  const action = actionCategory(s);
  const hasAction = /(?:浇花|浇水|养花|种花|种菜|跑步|慢跑|晨跑|夜跑|散步|遛弯|快走|健身|锻炼|游泳|骑车|打球|看书|读书|看报|写|学习|复习|备考|刷题|练字|练琴|弹琴|画画|喝|吃|买|逛|喂|遛|做饭|下厨|炒菜|煮|打扫|收拾|整理|洗|泡|坐|躺|工作|上班|加班|开会|冥想|打坐|照顾|伺候|浇|种|养|练|读|太极|跳舞|广场舞)/.test(s);
  if (!hasAction && !action) return false;
  if (!hasRoutine && !(place && hasAction && (action || hasAction))) return false;
  if (fact && fact.category === 'preference') {
    const strong = /(?:喜欢|喜爱|最|很|爱|讨厌|厌恶|不吃|不喝|不能吃|不能喝|过敏|受不了)/.test(s);
    if (place && hasAction && (action || hasRoutine)) return true;
    if (hasRoutine && !strong) return true;
    return false;
  }
  if (!fact) return Boolean(action && (place || hasRoutine));
  if (fact.category === 'habit') return true;
  return false;
}

function addMapSet(map, key, id) {
  if (!key) return;
  let set = map.get(key);
  if (!set) { set = new Set(); map.set(key, set); }
  set.add(id);
}

function deleteMapSet(map, key, id) {
  if (!key) return;
  const set = map.get(key);
  if (!set) return;
  set.delete(id);
  if (!set.size) map.delete(key);
}

function addSetTo(target, source) {
  if (!source) return;
  for (const id of source) target.add(id);
}

function placeIndexKeys(place) {
  const out = new Set();
  for (let len = 2; len <= place.length; len += 1) {
    for (let i = 0; i + len <= place.length; i += 1) out.add(place.slice(i, i + len));
  }
  return out;
}

function indexAddRepeatGroup(cache, g) {
  const id = g.group_id;
  const pn = normalizePlace(g.place);
  const hasPlace = Boolean(g.place);
  if (pn) {
    addMapSet(cache.placeExact, pn, id);
    for (const sub of placeIndexKeys(pn)) addMapSet(cache.placeSubstr, sub, id);
  }
  if (!hasPlace) {
    cache.emptyPlace.add(id);
    addMapSet(cache.emptyPlaceByAction, g.action_cat, id);
    for (const ch of new Set(String(g.object_chars || ''))) {
      if (ch) addMapSet(cache.emptyPlaceByObjChar, ch, id);
    }
  }
  addMapSet(cache.byAction, g.action_cat, id);
  for (const ch of new Set(String(g.object_chars || ''))) {
    if (ch) addMapSet(cache.byObjChar, ch, id);
  }
}

function indexRemoveRepeatGroup(cache, g) {
  const id = g.group_id;
  const pn = normalizePlace(g.place);
  const hasPlace = Boolean(g.place);
  if (pn) {
    deleteMapSet(cache.placeExact, pn, id);
    for (const sub of placeIndexKeys(pn)) deleteMapSet(cache.placeSubstr, sub, id);
  }
  if (!hasPlace) {
    cache.emptyPlace.delete(id);
    deleteMapSet(cache.emptyPlaceByAction, g.action_cat, id);
    for (const ch of new Set(String(g.object_chars || ''))) {
      if (ch) deleteMapSet(cache.emptyPlaceByObjChar, ch, id);
    }
  }
  deleteMapSet(cache.byAction, g.action_cat, id);
  for (const ch of new Set(String(g.object_chars || ''))) {
    if (ch) deleteMapSet(cache.byObjChar, ch, id);
  }
}

function repeatCacheFor(db, st, key) {
  const k = String(key);
  let byDb = REPEAT_CACHE.get(db);
  if (!byDb) { byDb = new Map(); REPEAT_CACHE.set(db, byDb); }
  let cache = byDb.get(k);
  if (cache) return cache;
  cache = {
    byId: new Map(),
    obs: new Map(),
    placeExact: new Map(),
    placeSubstr: new Map(),
    emptyPlace: new Set(),
    byAction: new Map(),
    byObjChar: new Map(),
    emptyPlaceByAction: new Map(),
    emptyPlaceByObjChar: new Map(),
  };
  let rows = [];
  try { rows = st.repeatGroups.all(k); } catch { rows = []; }
  for (const row of rows) {
    const g = {
      group_id: String(row.group_id),
      place: String(row.place || ''),
      action_cat: String(row.action_cat || ''),
      object_chars: String(row.object_chars || ''),
      created_at: Number(row.created_at) || 0,
    };
    cache.byId.set(g.group_id, g);
    indexAddRepeatGroup(cache, g);
  }
  byDb.set(k, cache);
  return cache;
}

function repeatCompare(a, b) {
  return (a.created_at - b.created_at)
    || (a.group_id < b.group_id ? -1 : a.group_id > b.group_id ? 1 : 0);
}

function obsAggFromRows(rows, fallbackGist) {
  const dates = new Set();
  const ids = [];
  const idSet = new Set();
  const details = [];
  const detailSet = new Set();
  let maxAt = 0;
  let latestGist = String(fallbackGist || '');
  let latestAt = -Infinity;
  let latestId = -1;
  let anyPersonal = false;
  for (const row of rows) {
    if (row.local_date) dates.add(String(row.local_date));
    for (const id of parseJsonArray(row.source_ids_json)) {
      if (idSet.has(id)) continue;
      idSet.add(id);
      ids.push(id);
    }
    anyPersonal = anyPersonal || Number(row.personal) === 1;
    const rowAt = Number(row.at) || 0;
    maxAt = Math.max(maxAt, rowAt);
    latestGist = String(row.gist || latestGist);
    latestAt = rowAt;
    latestId = Number(row.id);
    for (const d of parseJsonArray(row.details_json)) {
      if (detailSet.has(d)) continue;
      detailSet.add(d);
      details.push(d);
    }
  }
  return { dates, ids, idSet, details, detailSet, maxAt, latestGist, latestAt, latestId, anyPersonal };
}

function repeatCandidateGroups(cache, feat) {
  const cand = new Set();
  const fp = String(feat.place || '');
  const fa = String(feat.actionCat || '');
  const fo = String(feat.objects || '');
  if (fp) {
    addSetTo(cand, cache.emptyPlaceByAction.get(fa));
    for (const ch of new Set(fo)) addSetTo(cand, cache.emptyPlaceByObjChar.get(ch));
    const fpNorm = normalizePlace(fp);
    if (fpNorm) {
      addSetTo(cand, cache.placeExact.get(fpNorm));
      if (fpNorm.length >= 2) {
        addSetTo(cand, cache.placeSubstr.get(fpNorm));
        for (let len = 2; len <= fpNorm.length; len += 1) {
          for (let i = 0; i + len <= fpNorm.length; i += 1) {
            addSetTo(cand, cache.placeSubstr.get(fpNorm.slice(i, i + len)));
          }
        }
      }
    }
  } else {
    if (fa) addSetTo(cand, cache.byAction.get(fa));
    for (const ch of new Set(fo)) addSetTo(cand, cache.byObjChar.get(ch));
  }
  const groups = [];
  for (const id of cand) {
    const g = cache.byId.get(id);
    if (g) groups.push(g);
  }
  groups.sort(repeatCompare);
  return groups;
}

function addRepeatObservation(db, st, key, messageId, at, localDate, gist, details, sourceIds, personal) {
  const feat = habitFeatures(gist);
  const cache = repeatCacheFor(db, st, key);
  let best = null;
  let bestScore = 0;
  for (const g of repeatCandidateGroups(cache, feat)) {
    const score = featureSimilarity(g, feat);
    if (score > bestScore) { best = g; bestScore = score; }
  }
  let groupId;
  if (best) {
    groupId = String(best.group_id);
    const nextPlace = best.place || feat.place || '';
    const nextAction = best.action_cat || feat.actionCat || '';
    const nextObjects = [...new Set([...String(best.object_chars || ''), ...String(feat.objects || '')])].filter(Boolean).sort().join('');
    if (nextPlace !== best.place || nextAction !== best.action_cat || nextObjects !== best.object_chars) {
      st.updateGroup.run(nextPlace, nextAction, nextObjects, key, groupId);
      indexRemoveRepeatGroup(cache, best);
      best.place = nextPlace;
      best.action_cat = nextAction;
      best.object_chars = nextObjects;
      indexAddRepeatGroup(cache, best);
    }
  } else {
    groupId = `rg_${sha1(`${key}\u0000${messageId}\u0000${gist}`).slice(0, 16)}`;
    st.insertGroup.run(key, groupId, feat.place || '', feat.actionCat || '', feat.objects || '', at);
    const g = {
      group_id: groupId,
      place: feat.place || '',
      action_cat: feat.actionCat || '',
      object_chars: feat.objects || '',
      created_at: Number(at) || 0,
    };
    cache.byId.set(groupId, g);
    indexAddRepeatGroup(cache, g);
  }
  const inserted = st.insertObs.run(key, groupId, messageId, at, localDate || '', gist, JSON.stringify(details || []), JSON.stringify(sourceIds || [messageId]), personal ? 1 : 0);
  let agg = cache.obs.get(groupId);
  const rowAt = Number(at) || 0;
  if (!agg || rowAt < agg.maxAt) {
    agg = obsAggFromRows(st.obsByGroup.all(key, groupId), gist);
    cache.obs.set(groupId, agg);
  } else {
    if (localDate) agg.dates.add(String(localDate));
    for (const id of parseJsonArray(JSON.stringify(sourceIds || [messageId]))) {
      if (agg.idSet.has(id)) continue;
      agg.idSet.add(id);
      agg.ids.push(id);
    }
    for (const d of parseJsonArray(JSON.stringify(details || []))) {
      if (agg.detailSet.has(d)) continue;
      agg.detailSet.add(d);
      agg.details.push(d);
    }
    agg.anyPersonal = agg.anyPersonal || Boolean(personal);
    agg.maxAt = rowAt;
    agg.latestAt = rowAt;
    agg.latestId = Number(inserted?.lastInsertRowid) || 0;
    agg.latestGist = String(gist || agg.latestGist);
  }
  if (agg.dates.size < 3) return;
  const aspect = `repeat:${groupId}`;
  const existing = getActiveFactState(db, st, key, aspect);
  if (existing) {
    if (existing.fromDb) {
      mergeStateSourceIds(existing, agg.ids);
      existing.fromDb = false;
    } else {
      mergeStateSourceIds(existing, parseJsonArray(JSON.stringify(sourceIds || [messageId])));
    }
    existing.details = agg.details.slice();
    existing.gist = agg.latestGist;
    existing.personal = agg.anyPersonal || existing.personal ? 1 : 0;
    existing.at = agg.maxAt;
    existing.fromAt = Number(existing.fromAt) || agg.maxAt;
    existing.value = groupId;
    markFactStateDirty(db, st, existing);
  } else {
    insertFactState(db, st, key, aspect, groupId, 'habit', '', agg.latestGist, agg.details, agg.ids, agg.anyPersonal ? 1 : 0, agg.maxAt, agg.maxAt);
  }
}

function prefObjectsInText(cache, text) {
  const out = new Set();
  const s = String(text ?? '');
  if (!s || !cache.prefByObj.size || !cache.maxObjLen) return out;
  const maxLen = Math.min(cache.maxObjLen, s.length);
  for (let i = 0; i < s.length; i += 1) {
    const limit = Math.min(maxLen, s.length - i);
    for (let len = 1; len <= limit; len += 1) {
      const ids = cache.prefByObj.get(s.slice(i, i + len));
      if (ids) for (const id of ids) out.add(id);
    }
  }
  return out;
}

function hasExplicitProfileRevision(text) {
  const s = String(text ?? '');
  if (!s.trim()) return false;
  return /(?:现在|目前|如今|后来|以后|从今|改|换|搬|住在|调|变|转|辞|不做|不干|不再|不(?:吃|喝|看|听|玩|去|穿|用|读|碰|沾|抽|买|养|喜欢|爱|讨厌|接受|忌口)|戒|开始|决定|其实|实际上|事实上|原来|本来|重新|最终|最后|还是|口味|忌口|偏好|习惯了?|受不了|能(?:吃|喝|接受)|可以(?:吃|喝|接受))/.test(s);
}

function vagueCorrectExisting(db, st, key, view, at) {
  const s = String(view ?? '');
  const trimmed = s.trim();
  if (!hasExplicitProfileRevision(s)) return false;
  const ownerCue = /(?:我|咱|自己|本人)/.test(s);
  let touched = false;
  const cache = activeFactCacheFor(db, st, key);
  const candidateIds = prefObjectsInText(cache, s);
  for (const id of cache.residenceIds) candidateIds.add(id);
  for (const id of cache.jobIds) candidateIds.add(id);
  if (!candidateIds.size) return false;
  const actives = [...candidateIds]
    .sort((a, b) => a - b)
    .map((id) => cache.byId.get(id))
    .filter(Boolean);
  for (const row of actives) {
    const aspect = String(row.aspect_key || '');
    if (aspect.startsWith('pref:')) {
      const obj = aspect.slice(5);
      if (!obj) continue;
      const esc = obj.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const objectFirst = new RegExp(`^${esc}[^，。！？；,.;!?]{0,10}(?:不|没|别|戒|改|换|现在|以后|后来|已经|能|可以|吃|喝|尝|碰|喜欢|爱|讨厌|忌口)`).test(trimmed);
      // Object-first clauses have no pronoun; anything led by another person
      // must not touch the owner's own preference.
      if (!ownerCue && !objectFirst) continue;
      const changeCue = /(?:吃|喝|尝|碰|口味|忌口|喜欢|爱|讨厌|接受|戒|改|现在|以后|后来|不再|不|没|能|可以)/.test(s);
      // The object must be tied to a change/consumption phrase in its own
      // clause; a passing mention in another clause must not withdraw it.
      const tiedToChange = new RegExp(
        `(?:${esc}[^，。！？；,.;!?]{0,10}(?:不|没|别|戒|改|换|现在|以后|后来|已经|能|可以|吃|喝|尝|碰|喜欢|爱|讨厌|忌口)|(?:吃|喝|尝|碰|喜欢|爱|讨厌|戒|忌口|现在|以后|后来|已经|能|可以)[^，。！？；,.;!?]{0,8}${esc})`
      ).test(s);
      if (tiedToChange && hasExplicitProfileRevision(s)) {
        if (!String(row.gist || '').trim() || hasSharedSubject(String(row.gist || ''), s)) {
          st.supersedeAspect.run(at, key, aspect);
          touched = true;
        }
      }
    } else if (aspect === 'residence') {
      const ownerMove = ownerCue || /^(?:搬家|搬走|搬出去|搬离|不住|不再住|换地方住|换住)/.test(trimmed);
      if (!ownerMove) continue;
      if (/(?:搬走|搬家|搬出去|搬离|不住|不(?:再)?住|换地方住|换住|住的地方(?:换|变|改))/.test(s) && !/(?:没|没有|还没|还没有|不打算|没打算|不会)(?:搬|离开|换地方|换住)/.test(s)) {
        st.supersedeAspect.run(at, key, aspect);
        touched = true;
      } else if (String(row.value || '').length >= 2 && s.includes(String(row.value)) && /(?:搬|不住|离开|不在)/.test(s) && !/(?:没|没有|还没|还没有)(?:搬|离开)/.test(s)) {
        st.supersedeAspect.run(at, key, aspect);
        touched = true;
      }
    } else if (aspect === 'identity:job') {
      const val = String(row.value || '');
      if (val.length >= 2 && s.includes(val) && /(?:不干|不做了|辞职|转行|改行|换了|现在做|现在干|不再)/.test(s)) {
        st.supersedeAspect.run(at, key, aspect);
        touched = true;
      }
    }
  }
  return touched;
}

export function indexProfileMessage(db, message, options = {}) {
  if (!db || !message || typeof message !== 'object') return false;
  const key = normalizeKey(message.key ?? message.conversationKey);
  const id = String(message.id ?? message.messageId ?? '').trim();
  const at = Number(message.at);
  if (!key || !id || !Number.isFinite(at) || at <= 0) return false;
  const m5 = message.m5;
  if (!m5 || !m5.quoteValid) return false;
  const ownText = String(m5.ownText || message.text || '').trim();
  if (!ownText) return false;
  const author = String(m5.author || message.speaker || '');
  if (author !== 'owner') return false;
  const localDate = String(message.localDate || localDateString(at, options.timeZone || 'Europe/London'));
  const st = stmtsFor(db);
  st.insertOwnerMsg.run(key, id, at, localDate, ownText);
  const personalWhole = isPersonal(ownText);
  const sentences = splitSentences(ownText);
  if (!sentences.length) return true;
  let messageHadFact = false;
  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = sentences[i];
    if (skippableSentence(sentence)) continue;
    const view = extractView(sentence);
    if (!view) continue;
    const trailing = [];
    for (let j = i + 1; j < sentences.length; j += 1) {
      if (!skippableSentence(sentences[j])) trailing.push(sentences[j].trim());
    }
    const fact = parseSentenceFact(view);
    if (fact) messageHadFact = true;
    if (fact && isRoutineHabitView(view, fact)) {
      addRepeatObservation(db, st, key, id, at, localDate, view, trailing, [id], personalWhole || isPersonal(view));
      continue;
    }
    if (fact) {
      const personal = personalWhole || isPersonal(view) || ['residence', 'contact', 'health', 'body'].includes(fact.category || '');
      const aspect = String(fact.aspectKey || `plain:${contentKeyOf(view) || sha1(view).slice(0, 12)}`);
      if (fact.vague) {
        if (fact.allAspectPrefix) {
          const prefixBase = String(fact.allAspectPrefix).replace(/%/g, '');
          const prefix = `${prefixBase}%`;
          let matching = [];
          if (prefixBase === 'pref') {
            const cache = activeFactCacheFor(db, st, key);
            if (cache.prefCount === 1) {
              matching = [...cache.byId.values()].filter((row) => String(row.aspect_key || '').startsWith(prefixBase));
            } else if (cache.prefCount > 1) {
              matching = [null, null];
            }
          } else {
            matching = st.activeByConv.all(key).filter((row) => String(row.aspect_key || '').startsWith(prefixBase));
          }
          // An unnamed "that thing" cannot tell two different objects apart;
          // only withdraw when it clearly points at the single active one.
          if (matching.length === 1) st.supersedeAspect.run(at, key, String(matching[0].aspect_key));
          else if (matching.length === 0) st.supersedePrefix.run(at, key, prefix);
        } else if (aspect) {
          st.supersedeAspect.run(at, key, aspect);
        }
        continue;
      }
      const value = fact.value != null && String(fact.value) !== '' ? String(fact.value) : String(fact.sign || fact.category || 'yes');
      const sign = String(fact.sign || '');
      const category = String(fact.category || '');
      // Same-value statements merge into one active fact; changed aspects replace old.
      const existing = getActiveFactState(db, st, key, aspect);
      if (existing && String(existing.value) === value) {
        mergeStateSourceIds(existing, [id]);
        existing.details = trailing.length ? trailing.slice() : existing.details;
        existing.gist = view;
        existing.personal = personal || existing.personal ? 1 : 0;
        existing.at = at;
        existing.fromAt = Math.min(Number(existing.fromAt) || at, at);
        existing.value = value;
        markFactStateDirty(db, st, existing);
      } else {
        if (existing) {
          if (!hasExplicitProfileRevision(view)) {
            // Unclear or incidental restatement: keep both facts instead of
            // withdrawing the old one.
            insertFactState(db, st, key, aspect, value, category, sign, view, trailing, [id], personal ? 1 : 0, at, at);
            continue;
          }
          st.supersedeAspect.run(at, key, aspect);
        }
        insertFactState(db, st, key, aspect, value, category, sign, view, trailing, [id], personal ? 1 : 0, at, at);
      }
      continue;
    }
    const vagueTouched = vagueCorrectExisting(db, st, key, view, at);
    if (vagueTouched) continue;
    if (/(?:^|[，,])我|自己|本人/.test(view) || isRoutineHabitView(view, null)) {
      addRepeatObservation(db, st, key, id, at, localDate, view, trailing, [id], personalWhole || isPersonal(view));
    }
  }
  // Remembered owner messages without a parsed fact remain knowledge, as before.
  if (!messageHadFact && !m5.hasQuote && /(?:帮我记住|帮我记一下|帮我记着|记住这|记住：|记住:|记一下|记下来|别忘了|别忘记|提醒我|要记得|记牢)/.test(ownText)) {
    const valid = sentences.map((s) => String(s || '').trim()).filter(Boolean);
    if (valid.length) {
      const stripRemember = (s) => s.replace(/^(?:帮我记住|帮我记一下|帮我记着|记住这?|记住[：:]?|记一下|记下来|别忘了|别忘记|提醒我(?:自己)?|要记得|记牢)[，,：:\s]*/, '').trim();
      const chosen = valid.find((s) => stripRemember(s).length >= 2) || valid[0];
      const details = valid.filter((s) => s !== chosen);
      const aspect = `remember:${contentKeyOf(chosen) || sha1(chosen).slice(0, 12)}`;
      const personal = personalWhole || isPersonal(chosen);
      const existing = getActiveFactState(db, st, key, aspect);
      if (existing && String(existing.value) === 'yes') {
        mergeStateSourceIds(existing, [id]);
        existing.details = details.slice();
        existing.gist = chosen;
        existing.personal = personal || existing.personal ? 1 : 0;
        existing.at = at;
        existing.fromAt = Math.min(Number(existing.fromAt) || at, at);
        existing.value = 'yes';
        markFactStateDirty(db, st, existing);
      } else {
        if (existing) st.supersedeAspect.run(at, key, aspect);
        insertFactState(db, st, key, aspect, 'yes', 'other', '', chosen, details, [id], personal ? 1 : 0, at, at);
      }
    }
  }
  return true;
}

export function getOwnerMessagesRange(db, key, from, to) {
  if (!db) return [];
  try {
    return stmtsFor(db).ownerRange.all(String(key), Number(from), Number(to));
  } catch {
    return [];
  }
}

export function isOwnerMessageId(db, key, messageId) {
  if (!db) return false;
  try {
    return Boolean(stmtsFor(db).ownerById.get(String(key), String(messageId)));
  } catch {
    return false;
  }
}

const GENERIC_CLAIM_TOKENS = new Set([
  '去了', '来了', '做了', '看了', '买了', '吃了', '喝了', '玩了', '聊了', '见了', '回了', '到了',
  '起去', '起了', '去了', '了去', '了一', '一下', '一个', '我们', '咱们', '一起', '主人', '今天',
  '昨天', '明天', '后来', '然后', '当时', '一起', '我们', '自己', '事情', '时候', '地方',
]);

export function ownerCorroborates(db, key, text, at) {
  if (!db) return false;
  const claimTokens = meaningfulTokensM5(text);
  if (!claimTokens.size) return false;
  const from = Number(at) - 2 * DAY_MS;
  const to = Number(at) + 2 * DAY_MS;
  const rows = getOwnerMessagesRange(db, key, from, to);
  for (const row of rows) {
    const evTokens = meaningfulTokensM5(row.text);
    for (const token of claimTokens) {
      if (!evTokens.has(token)) continue;
      if (token === '一起' || token === '我们' || token === '主人') continue;
      if (GENERIC_CLAIM_TOKENS.has(token)) continue;
      return true;
    }
  }
  return false;
}

function tableRowsFor(store, key) {
  if (!store || !store.db) return [];
  const rev = Number.isFinite(Number(store.m5Revision)) ? Number(store.m5Revision) : dbSignature(store);
  let cache = FACTS_CACHE.get(store);
  if (!cache || cache.rev !== rev) {
    cache = { rev, byKey: new Map() };
    FACTS_CACHE.set(store, cache);
  }
  if (cache.byKey.has(key)) return cache.byKey.get(key);
  let rows = [];
  try {
    rows = stmtsFor(store.db).allByConv.all(key);
  } catch {
    rows = [];
  }
  cache.byKey.set(key, rows);
  return rows;
}

function loadMarks(store, key) {
  const blocked = new Set();
  const remembered = new Set();
  if (!store || !store.db) return { blocked, remembered };
  const rev = Number.isFinite(Number(store.m5Revision)) ? Number(store.m5Revision) : dbSignature(store);
  let cache = MARKS_CACHE.get(store);
  if (!cache || cache.rev !== rev) {
    cache = { rev, byKey: new Map() };
    MARKS_CACHE.set(store, cache);
  }
  let entry = cache.byKey.get(key);
  if (!entry) {
    entry = { blocked: new Set(), remembered: new Set() };
    try {
      const rows = store.db.prepare('SELECT kind, message_id FROM marks WHERE conversation_key = ?').all(key);
      for (const row of rows) {
        if (row.kind === 'forget' || row.kind === 'disputed') entry.blocked.add(String(row.message_id));
        else if (row.kind === 'remember') entry.remembered.add(String(row.message_id));
      }
    } catch {}
    cache.byKey.set(key, entry);
  }
  return entry;
}

function buildFactsFromTable(store, key, { ownerQQ, timeZone, ownerPrivateKey, now, markInfo, checker = null }) {
  const rows = tableRowsFor(store, key);
  const cutoff = Number.isFinite(Number(now)) ? Number(now) : Infinity;
  const out = [];
  const personalSourceIds = [];
  for (const row of rows) {
    const fromAt = Number(row.from_at) || Number(row.at) || 0;
    const supersededAt = row.superseded_at == null ? null : Number(row.superseded_at);
    if (fromAt > cutoff) continue;
    if (supersededAt != null && Number.isFinite(supersededAt) && supersededAt <= cutoff) continue;
    const gist = String(row.gist || '').trim();
    if (!gist) continue;
    const rowAt = Number(row.at) || 0;
    if (checker) {
      if (checker({ key, at: rowAt, text: gist })) continue;
      if (typeof checker.isTextHidden === 'function' && checker.isTextHidden(gist, key, rowAt)) continue;
    }
    let sourceIds = parseJsonArray(row.source_ids_json).filter((id) => !markInfo.blocked.has(id));
    if (checker) {
      sourceIds = sourceIds.filter((id) => !checker({ key, messageId: String(id), at: rowAt, text: gist }));
    }
    if (!sourceIds.length) continue;
    const personal = Number(row.personal) === 1 || isPersonal(gist);
    if (personal) {
      for (const sid of sourceIds) if (!personalSourceIds.includes(sid)) personalSourceIds.push(sid);
    }
    let details = parseJsonArray(row.details_json).filter(Boolean);
    if (checker) {
      details = details.filter((d) => !checker({ key, at: rowAt, text: d }) && !checker.isTextHidden?.(d, key, rowAt));
    }
    const item = {
      kind: 'knowledge',
      gist,
      details,
      at: rowAt,
      speaker: 'owner',
      sourceIds,
      personal,
      _category: String(row.category || ''),
      _sign: String(row.sign || ''),
      _aspectKey: String(row.aspect_key || ''),
      _value: String(row.value || ''),
    };
    if (personal && key !== ownerPrivateKey) {
      // personal facts are only visible in the owner's private chat
      continue;
    }
    out.push(item);
  }
  out.sort((a, b) => (b.at - a.at) || String(a.gist).localeCompare(String(b.gist)) || a._aspectKey.localeCompare(b._aspectKey));
  return { items: out, personalSourceIds };
}

export function createProfile(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const store = opts.store || null;
  const ownerQQ = opts.ownerQQ != null ? String(opts.ownerQQ).trim() : String(store?.options?.ownerQQ || '').trim();
  const timeZone = typeof opts.timeZone === 'string' && opts.timeZone.trim()
    ? opts.timeZone.trim()
    : (store?.options?.timeZone || 'Europe/London');
  const ownerPrivateKey = String(
    opts.ownerKey
    || store?.ownerKey
    || (ownerQQ ? `private:${ownerQQ}` : '')
  ).trim();
  let hiddenChecker = null;
  const getHiddenChecker = () => {
    if (typeof opts.__sharedHiddenChecker === 'function') return opts.__sharedHiddenChecker;
    if (!hiddenChecker) {
      hiddenChecker = createHiddenChecker({
        ...opts,
        store,
        dbPath: opts.dbPath || store?.dbPath,
        stateDir: opts.stateDir || store?.options?.stateDir,
        historyFile: opts.historyFile || store?.options?.historyFile,
        ownerQQ,
        timeZone,
      });
    } else if (typeof hiddenChecker.refresh === 'function') {
      hiddenChecker.refresh();
    }
    return hiddenChecker;
  };
  return {
    facts(args = {}) {
      if (!store || !store.db) return attachItems([]);
      const key = normalizeKey(args.key ?? args.conversationKey ?? args.conversation_key);
      if (!key) return attachItems([]);
      const now = Number.isFinite(Number(args.now)) ? Number(args.now) : Date.now();
      let built = { items: [], personalSourceIds: [] };
      try {
        const markInfo = loadMarks(store, key);
        built = buildFactsFromTable(store, key, {
          ownerQQ,
          timeZone,
          ownerPrivateKey,
          now,
          markInfo,
          checker: getHiddenChecker(),
        });
      } catch {
        built = { items: [], personalSourceIds: [] };
      }
      const out = built.items.map((item) => ({
        kind: 'knowledge',
        gist: item.gist,
        details: item.details.slice(),
        at: item.at,
        speaker: 'owner',
        sourceIds: item.sourceIds.slice(),
        personal: item.personal === true,
      }));
      return attachItems(out, { personalSourceIds: built.personalSourceIds });
    },
  };
}

function factMetaFromItem(item) {
  const sentences = splitSentences(`${item.gist || ''}${Array.isArray(item.details) ? item.details.join(' ') : ''}`);
  for (const s of sentences) {
    const parsed = parseSentenceFact(s);
    if (parsed) return parsed;
  }
  if (item._category || item._sign) return { category: item._category || '', sign: item._sign || '' };
  if (isPersonal(item.gist || '')) return { category: 'health', sign: '' };
  return { category: '', sign: '' };
}

function detectIntents(text) {
  const s = String(text ?? '');
  const out = new Set();
  const open = /(?:什么|啥|哪些|哪样|哪个|哪口|多少|吗|呢)/.test(s);
  if (/(?:忌口|不吃|不能吃|不能喝|过敏|口味|偏好)/.test(s) && (open || /我.*(?:忌口|过敏|口味)/.test(s))) out.add('preference:neg');
  if (/(?:喜欢|爱吃|爱喝|讨厌|不爱|最爱)/.test(s) && open) out.add('preference');
  if (/(?:住|家|地址|老家|来自)/.test(s) && (/(?:哪|什么|哪儿|哪里|什么地方|城市)/.test(s) || /我.*(?:住在|住哪|家在哪|地址)/.test(s))) out.add('residence');
  if (/(?:手机号|手机号码|电话号码|电话|身份证|护照|微信号|微信|QQ号|qq号|账号|帐号|银行卡|邮箱|地址|住址|证件)/.test(s)
    && (open || /我.*(?:手机|电话|身份证|护照|微信|QQ|账号|银行卡|邮箱|地址|住址)/.test(s))) out.add('contact');
  if (/(?:身高|体重|血型|生日|年龄|多大|几岁|身体|病史|近视)/.test(s) && (open || /我.*(?:身高|体重|血型|生日|年龄|身体|近视)/.test(s))) out.add('health');
  if (/(?:我叫什么|名字叫什么|我姓什么|我多大|我几岁|做什么工作|我职业|我是做什么)/.test(s)) out.add('identity');
  return out;
}

function selfIntent(text) {
  const s = String(text ?? '');
  if (!/你/.test(s)) return false;
  return /(?:最近|上次|之前|去过|做过|做了什么|干什么|经历|日记|生活|发生过|去了哪|去哪)/.test(s);
}

export function filterRelevantM5(items, queryText, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const query = String(queryText ?? '').trim();
  if (!query || !list.length) return [];
  const store = options.store || null;
  const kind = String(options.kind || '');
  const intents = detectIntents(query);
  const wantsSelf = kind === 'self' && selfIntent(query);
  const sanitizedQuery = sanitizeMatchText(stripLocationPhrases(query));
  const tokens = [...meaningfulTokensM5(sanitizedQuery)].filter((t) => t.length >= 2);
  const coreQuery = sanitizedQuery.replace(/\s+/g, '');
  if (!tokens.length && !intents.size && !wantsSelf) return [];
  let rareLimit = 8;
  try {
    if (store && Number(store.eventCount) > 0) rareLimit = Math.max(8, Math.ceil(Number(store.eventCount) * 0.002));
  } catch {}
  const dfOf = (token) => {
    try {
      if (store && typeof store.dfOf === 'function') return Number(store.dfOf(token)) || 0;
    } catch {}
    return 0;
  };
  const scored = [];
  for (const item of list) {
    const text = [item.gist, ...(Array.isArray(item.details) ? item.details : [])].filter(Boolean).join(' ');
    const itemTokens = new Set([...meaningfulTokensM5(sanitizeMatchText(text))].filter((t) => t.length >= 2));
    const shared = [];
    let score = 0;
    let hasSpecificShared = false;
    for (const token of tokens) {
      if (!itemTokens.has(token)) continue;
      const df = dfOf(token);
      shared.push(token);
      if (!GENERIC_MATCH_TOKENS.has(token)) hasSpecificShared = true;
      score += df > 0 ? Math.log((Math.max(1, Number(store?.eventCount) || 1000) + 1) / (df + 1)) + 1 : 6;
    }
    let matched = shared.length >= 2 && hasSpecificShared;
    if (!matched && shared.length === 1) {
      const token = shared[0];
      if (!GENERIC_MATCH_TOKENS.has(token) && coreQuery.length >= 2
        && (text.includes(coreQuery) || sanitizeMatchText(text).replace(/\s+/g, '').includes(coreQuery))) {
        matched = true;
      }
    }
    if (!matched && intents.size && kind !== 'self') {
      const meta = factMetaFromItem(item);
      const category = meta.category || '';
      if (intents.has('preference:neg')
        && ((category === 'preference' && meta.sign === 'neg')
          || (category === 'health' && /(?:过敏|忌口|不吃|不喝|不能吃|不能喝)/.test(text))
          || /(?:过敏|忌口|不吃|不喝|不能吃|不能喝)/.test(text))) matched = true;
      if (!matched && intents.has('preference')
        && (category === 'preference' || (category === 'health' && /(?:过敏|忌口|不吃|不喝)/.test(text)))) matched = true;
      if (!matched && intents.has('residence') && (category === 'residence' || /(?:住在|我家|老家|地址|来自)/.test(text))) matched = true;
      if (!matched && intents.has('contact') && (category === 'contact' || isPersonal(text))) matched = true;
      if (!matched && intents.has('health') && (category === 'health' || isPersonal(text))) matched = true;
      if (!matched && intents.has('identity') && (category === 'identity' || /(?:我叫|我姓|名字|\d+岁|[一二三四五六七八九十百]+岁)/.test(text))) matched = true;
      if (matched) score += 0.5;
    }
    if (!matched && kind === 'self' && wantsSelf) {
      matched = true;
      score += 0.25;
    }
    if (!matched) continue;
    scored.push({ item, score, at: Number(item.at) || 0 });
  }
  scored.sort((a, b) => (b.score - a.score)
    || (b.at - a.at)
    || String(a.item.gist || '').localeCompare(String(b.item.gist || '')));
  return scored.map((x) => x.item);
}

function attachItems(items, extra = null) {
  const arr = Array.isArray(items) ? items : [];
  try {
    Object.defineProperty(arr, 'items', { value: arr, enumerable: false, configurable: true });
    if (extra && typeof extra === 'object') {
      for (const [k, v] of Object.entries(extra)) {
        Object.defineProperty(arr, k, { value: v, enumerable: false, configurable: true });
      }
    }
  } catch {}
  return arr;
}

function recordIsRole(rec, role, ownerQQ) {
  if (!rec) return null;
  if (role === 'owner') {
    if (rec.isSelf) return false;
    if (rec.isOwner === true) return true;
    if (rec.isOwner === false) return false;
    return Boolean(ownerQQ && rec.senderId && rec.senderId === String(ownerQQ));
  }
  if (role === 'self') return rec.isSelf === true;
  return false;
}

function collectRoleEvents(store, key, { role, rawMap, ownerQQ, timeZone, markInfo }) {
  // Legacy helper retained for compatibility; new self indexing uses tables.
  const eventRows = [];
  try {
    eventRows.push(...store.db.prepare(
      "SELECT id, gist, status, pinned, speaker, speaker_id, origin, first_at, last_at, summary_message_id FROM events WHERE conversation_key = ? AND status = 'active' ORDER BY first_at ASC, id ASC"
    ).all(key));
  } catch {
    return [];
  }
  const out = [];
  for (const event of eventRows) {
    let text = '';
    let at = Number(event.last_at) || Number(event.first_at) || 0;
    const sid = String(event.summary_message_id || '').trim();
    if (rawMap && sid) {
      const rec = getRawRecord(rawMap, key, sid);
      if (rec) {
        if (!rec.quoteValid || !rec.ownText.trim() || !recordIsRole(rec, role, ownerQQ)) continue;
        text = String(rec.ownText || '').trim();
        at = Number(rec.at) || at;
      } else {
        if (String(event.speaker || '') !== role) continue;
        text = String(event.gist || '').trim();
      }
    } else {
      if (event.speaker !== role) continue;
      text = String(event.gist || '').trim();
    }
    if (!text) continue;
    out.push({
      eventId: String(event.id),
      text,
      at,
      localDate: localDateString(at, timeZone),
      sourceIds: sid ? [sid] : [],
      origin: event.origin || 'message',
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

export const __m5Shared = {
  normalizeKey,
  parseTime,
  localDateString,
  loadRawMap,
  meaningfulTokensM5,
  stripTimeText,
  stripLocationPhrases,
  sanitizeMatchText,
  splitSentences,
  skippableSentence,
  hasQuestionForm,
  isHypothetical,
  isJokeOrSarcasm,
  isOtherSubject,
  extractView,
  detectPersonal,
  isPersonal,
  recordIsRole,
  collectRoleEvents,
  loadMarks,
  dbSignature,
  attachItems,
  detectIntents,
  parseSentenceFact,
  isRoutineHabitView,
  habitFeatures,
  featureSimilarity,
  extractPlace,
  actionCategory,
};

// Pre-compile the rule regexes once at import time so the first chat sync after
// startup does not pay V8 regex compilation cost inside its latency budget.
try {
  isPersonal('测试');
  skippableSentence('我不吃香菜。');
  const samples = [
    '我不吃香菜。',
    '我喜欢喝咖啡。',
    '我现在吃香菜了。',
    '我住在示例城。',
    '我搬走了。',
    '我是在医院做护士。',
    '我最近在准备考试。',
    '以后你叫我阿明就行。',
    '别在我吃饭的时候打电话。',
    '我有个姐姐。',
    '我天生是左撇子。',
    '我对花生过敏。',
    '我周末约了朋友见面。',
    '我已经把话记下来了。',
  ];
  for (let i = 0; i < 50; i += 1) {
    isPersonal(samples[i % samples.length]);
    skippableSentence(samples[i % samples.length]);
    for (const sample of samples) parseSentenceFact(sample);
    isRoutineHabitView('我每天早上去公园散步。', null);
    habitFeatures('我每天早上去公园散步。');
  }
} catch {}

export default createProfile;
