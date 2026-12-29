// Shared correction rules for memory events and profile facts.
// A revision is accepted only when the new sentence names the same subject
// (a rare substantive token, ignoring time / quantity / politeness / common
// verbs) or is an immediate same-speaker elliptical change of the same type
// (time-to-time, place-to-place, quantity-to-quantity). Vague cancellations
// without a subject or concrete replacement value never replace anything.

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
  '多少', '还记得', '想起来', '起来', '出来', '回来', '过来', '上去', '下去', '进去', '出去',
  '大概', '左右', '差不多', '比如说', '对了', '嗯嗯', '好的', '好吧', '行吧', '谢谢', '不客气',
  '没事', '没关系', '对不起', '抱歉', '请问', '麻烦', '辛苦', '加油', '拜拜', '再见', '回见',
  '早安', '早上好', '午安', '下午好', '晚上好', '晚安', '你好', '您好', '哈喽', '在吗', '在不在',
  '哈哈', '嘿嘿', '嘻嘻', '呵呵', '主要', '重要', '正常', '顺利', '结果', '最后', '最终', '后来',
  '接着', '开始', '结束', '完成', '弄完', '办完', '搞定', '必须', '肯定', '一定', '也许', '似乎',
  '认为', '以为', '希望', '想要', '打算', '准备', '需要', '用不着', '不用', '不能', '不要', '不会',
  '不是', '而是', '以及', '比如', '例如', '关于', '对于', '按照', '根据', '通过', '为了', '由于',
  '因此', '只要', '只有', '除了', '并且', '同时', '另外', '一边', '一次', '两个', '几个', '每个',
  '所有', '很多', '好多', '不少', '确实', '实在', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '啦',
  '嘛', '么', '呗', '喽', '哈', '嘿', '嘻', '的', '了', '和', '跟', '给', '把', '被', '在', '是',
  '有', '我', '你', '他', '她', '它', '算计', '算了', '好', '行', '可以', '改了', '改了没', '什么',
  '这个', '那个', '怎么样', '怎么了', '怎么回事', '没事了', '不去了', '不来了', '不买了', '不吃了',
  '不做了', '不办了', '不参加了', '不弄了', '不看了', '不选了', '不用了', '不要了', '取消了',
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'are', 'was', 'were', 'have', 'has', 'not',
  '手机', '电脑', '电视', '冰箱', '空调', '公司', '学校', '超市', '商场', '医院', '公园', '小区',
  '楼下', '楼上', '门口', '路边', '店里', '家里', '房间', '客厅', '卧室', '厨房', '阳台',
  '司楼', '忙活', '折腾', '整天', '缓过', '进展', '总算', '感觉', '忍不住', '发现', '觉得',
  '有了', '了点', '点进', '会儿', '等会', '下班', '回来', '路上', '一会儿', '好一会',
  '早点铺', '收银员', '昨晚', '今晚', '早上', '上午', '中午', '下午', '晚上', '夜里', '半夜',
]);

const FUNCTION_CHARS = new Set(
  '的了和跟给把被在是有吗呢吧啊呀哦嗯啦嘛么就还也都才又再很太最更不会能可让对从到为以于与及或但而且虽因所如若则其此该每各某种件事样怎什哪谁几我你他她它咱自己大家这那哪一二三四五六七八九十两半没不要想请别勿着过地得之等上下里外前后中间'
);

const SUBJECT_TIME_RE = /(?:今天早上|今天上午|今天下午|今天晚上|明天早上|明天上午|明天下午|明天晚上|昨天早上|昨天上午|昨天下午|昨天晚上|前天|后天|今天|明天|昨天|今晚|明晚|昨晚|明早|今早|今年|去年|明年|下个月|这个月|上个月|月底|月初|下周[一二三四五六日天]?|上周[一二三四五六日天]?|这周|本周|下周|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]?|上午|下午|中午|早上|早晨|晚上|凌晨|傍晚|白天|夜里|夜间|半夜|深夜|清晨|周末|平时|刚才|刚刚|最近|之前|以前|以后|后来|最后|原本|原来|本来|现在|目前|如今|当时|这会儿|那会儿|前阵子|那阵子|早先|前不久|不久前|前几天|这两天|这几天|一整天|一阵子?|(?:大概|大约|差不多|将近|接近|约|快)?[0-9零一二两三四五六七八九十百千万几半]+(?:个)?(?:来|多|左右)?(?:年|个月|月|周|星期|天|日|季度|季|小时|分钟|秒钟?)前|[0-9零一二两三四五六七八九十百千万几半]+\s*(?:点(?:半|钟)?|号|日|月|年|周|天|小时|分钟))/g;

const SUBJECT_QUANTITY_RE = /[0-9零一二两三四五六七八九十百千万整半几]+\s*(?:个|次|块|元|天|年|月|日|号|岁|分钟|小时|层|楼|斤|公斤|公里|人|只|本|台|张|瓶|包|件|杯|碗|盒|支|把|位|份|盆|箱|袋|罐|桶|壶|盘|碟|束|朵|棵|双|套|批|堆|串|颗|粒|片|根|条)/g;

const SUBJECT_CUE_RE = /(?:改放在|改放到|改放在|改在|改到|改成|改为|改去|改了|改过|改口|改主意|改期|改约|换到|换成|换为|换在|换个|换作|换掉|换了|换过|换去|挪到|挪在|挪成|挪去|搬到|搬去|移到|移去|调到|调成|调去|推迟到?|推迟|延期|延后|顺延|往后推|推到|延到|提前到?|提前|提早|取消|作罢|更正一下|更正为|更正|纠正|修改|更改|调整|调换|更换|替换|重新安排|重新定|重新约|重定|重约|重新|最后定|最终定|定下来|定成|定为|拍板|定稿|确定下来|确定|决定|安排|现在按|现在定|现在改|现在是|如今是|目前是|其实是|实际上|事实上|原本|原来|本来|现在|目前|如今|最后|最终|后来|还是|就按|按这个|就这么|别记岔|先按|选的是|结果是|结果就是|记错了|说错了|搞错了|弄错了|记混了|说岔了|口误|说反了|写错了|压根没|并不是|不是|并非|而是|不要了|不用了|不去了|不来了|不买了|不吃了|不做了|不办了|不参加了|不弄了|不看了|不选了|不去|不来|不买|不吃|不做|不办|不参加|不弄|不看|不选|不用|不要|好了|行了|算了|没事了?|去了|来了|已经|刚刚|刚才)/g;

const POLITE_FILLER_RE = /(?:算了|没事了?|没事|好了|行了?|可以了?|不用了?|不要了?|谢谢|抱歉|不好意思|请问|麻烦|辛苦了?|没关系|不客气|拜拜|再见|哈喽|你好|您好|嗯+|哦+|啊+|呀+|哈+|嘿+|嘿嘿|哈哈)/g;

function compactForSubject(text) {
  return String(text ?? '')
    .replace(SUBJECT_TIME_RE, ' ')
    .replace(SUBJECT_QUANTITY_RE, ' ')
    .replace(POLITE_FILLER_RE, ' ')
    .replace(SUBJECT_CUE_RE, ' ')
    .replace(/[了啦吧啊呀呢嘛哦嗯的]/g, ' ')
    .replace(/\s+/g, ' ');
}

function rawTokens(text) {
  const s = String(text ?? '').toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9_]{2,}/g)) out.add(m[0]);
  for (const m of s.matchAll(/\p{Script=Han}+/gu)) {
    const run = m[0];
    if (run.length === 1) {
      out.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
    }
  }
  return out;
}

function allowedSubjectToken(token, options = {}) {
  const t = String(token ?? '');
  if (!t) return false;
  if (STOP_WORDS.has(t)) return false;
  if (t.length === 1 && '买卖吃喝看听说讲问做干弄搞放拿带送给交借还收取走跑去回来到开关用穿戴洗修住想要会能可有是在改换调搬挪移定约选加减找等试玩睡醒起坐站躺挂摆装拆擦扫拖'.includes(t)) return false;
  if (FUNCTION_CHARS.has(t)) return false;
  if (/^[0-9]+$/.test(t)) return false;
  let allFunction = true;
  for (const ch of t) {
    if (!FUNCTION_CHARS.has(ch)) { allFunction = false; break; }
  }
  if (allFunction) return false;
  const isRare = options?.isRare;
  if (typeof isRare === 'function' && !isRare(t)) return false;
  return true;
}

export function subjectTokens(text, options = {}) {
  const cleaned = compactForSubject(text);
  const out = new Set();
  for (const token of rawTokens(cleaned)) {
    if (allowedSubjectToken(token, options)) out.add(token);
  }
  return out;
}

export function subjectTokensWithDf(text, options = {}) {
  const dfOf = typeof options.dfOf === 'function' ? options.dfOf : null;
  const raw = subjectTokens(text, {});
  const out = new Map();
  for (const token of raw) {
    let df = 0;
    if (dfOf) {
      try { df = Number(dfOf(token)) || 0; } catch { df = 0; }
    }
    out.set(token, df);
  }
  return out;
}

export function isRareSubjectToken(token, options = {}) {
  const t = String(token ?? '');
  if (!allowedSubjectToken(t, {})) return false;
  const dfOf = typeof options.dfOf === 'function' ? options.dfOf : null;
  if (!dfOf) return true;
  let df = 0;
  try { df = Number(dfOf(t)) || 0; } catch { df = 0; }
  const limit = Number(options.rareLimit);
  if (!Number.isFinite(limit) || limit <= 0) return true;
  return df <= limit;
}

export function firstSentencePart(text) {
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i += 1) {
    if ('。！？!?；;\n'.includes(s[i])) return s.slice(0, i + 1);
  }
  return s;
}

export function sentencePartAt(text, index) {
  const s = String(text ?? '');
  const at = Math.max(0, Math.min(s.length, Number(index) || 0));
  let start = at;
  while (start > 0 && !'。！？!?；;\n'.includes(s[start - 1])) start -= 1;
  let end = at;
  while (end < s.length && !'。！？!?；;\n'.includes(s[end])) end += 1;
  return s.slice(start, Math.min(s.length, end + 1));
}

export function sharedSubjectTokens(oldText, newText, options = {}) {
  const a = subjectTokens(firstSentencePart(oldText), {});
  const b = subjectTokens(firstSentencePart(newText), {});
  const out = [];
  for (const token of a) {
    if (!b.has(token)) continue;
    if (!isRareSubjectToken(token, options)) continue;
    out.push(token);
  }
  return out;
}

export function hasSharedSubject(oldText, newText, options = {}) {
  return sharedSubjectTokens(oldText, newText, options).length > 0;
}

// ── aspect extraction for elliptical follow-ups ──────────────────────────────

const ASPECT_TIME_IGNORE = new Set([
  '现在', '目前', '如今', '原来', '本来', '原本', '其实', '实际上', '事实上',
  '之前', '以前', '以后', '后来', '最后', '最终', '当时', '平时', '刚才', '刚刚',
]);
const ASPECT_TIME_RE = new RegExp(SUBJECT_TIME_RE.source, 'g');
const ASPECT_QUANTITY_RE = /[0-9零一二两三四五六七八九十百千万整半几]+\s*(?:个|次|块|元|岁|层|楼|斤|公斤|公里|人|只|本|台|张|瓶|包|件|杯|碗|盒|支|把|位|份|盆|箱|袋|罐|桶|壶|盘|碟|束|朵|棵|双|套|批|堆|串|颗|粒|片|根|条)/g;
const PLACE_SUFFIX_RE = /(?:医院|诊所|药店|学校|公园|广场|商场|超市|饭店|餐厅|火锅店|面馆|咖啡厅|咖啡馆|图书馆|办公室|公司|楼|层|室|街|路|号|站|柜|抽屉|桌|床|阳台|窗边|电视柜|鞋柜|柜子|架子|纸箱|花架|洗手间|厨房|客厅|卧室|书房|玄关|门口|楼下|楼上|小区|家里|宿舍|教室|会议室|校区|车站|地铁站)/;
const PLACE_MARK_RE = /(?:改放在|改放到|改在|改到|换到|换在|换到|挪到|挪在|挪去|调到|调成|调去|搬到|搬去|移到|移去|放在|放到|收在|搁在|约在|定在|地点在|安排在|位于|停在|在|去|到)([^，。！？；,.;!?\s]{1,14})/g;

function cleanAspectValue(value) {
  return String(value ?? '')
    .replace(SUBJECT_TIME_RE, ' ')
    .replace(SUBJECT_QUANTITY_RE, ' ')
    .replace(/[，。！？；：,.!?;:、\s]/g, '')
    .trim();
}

function isTimeOnlyValue(value) {
  const raw = String(value ?? '').replace(/\s+/g, '');
  if (!raw) return true;
  const stripped = raw.replace(SUBJECT_TIME_RE, '');
  return stripped.length === 0;
}

export function aspectValues(text) {
  const s = String(text ?? '');
  const out = { time: new Set(), place: new Set(), quantity: new Set() };
  ASPECT_TIME_RE.lastIndex = 0;
  for (const m of s.matchAll(ASPECT_TIME_RE)) {
    const v = String(m[0] || '').replace(/\s+/g, '');
    if (v && !ASPECT_TIME_IGNORE.has(v)) out.time.add(v);
  }
  ASPECT_QUANTITY_RE.lastIndex = 0;
  for (const m of s.matchAll(ASPECT_QUANTITY_RE)) {
    const v = String(m[0] || '').replace(/\s+/g, '');
    if (v) out.quantity.add(v);
  }
  PLACE_MARK_RE.lastIndex = 0;
  for (const m of s.matchAll(PLACE_MARK_RE)) {
    const raw = String(m[1] || '').replace(/[了啦吧啊呀呢嘛哦嗯的]/g, ' ').trim();
    if (!raw || isTimeOnlyValue(raw)) continue;
    const compact = raw.replace(/\s+/g, '');
    if (!compact) continue;
    // Avoid treating a bare quantity or particle as a place.
    if (/^[0-9零一二两三四五六七八九十百千万整半几]+(?:个|次|块|元|岁|斤|公斤|公里|人|只|本|台|张|瓶|包|件|杯|碗|盒|支|把|位|份|盆|箱|袋|罐|桶|壶|盘|碟|束|朵|棵|双|套|批|堆|串|颗|粒|片|根|条)$/.test(compact)) continue;
    const marker = String(m[0] || '').slice(0, m[0].length - String(m[1] || '').length);
    const hasSuffix = PLACE_SUFFIX_RE.test(compact);
    const hasPlaceMarker = /(?:放在|放到|收在|搁在|约在|定在|地点在|安排在|位于|停在|改放|搬到|搬去|移到|移去|挪到|挪去|调到|调去|改到|改在|换到|换在|放到|放在|收在|搁在|停在)/.test(marker);
    if (hasSuffix || hasPlaceMarker) {
      const value = cleanAspectValue(compact);
      if (value && value.length >= 1) out.place.add(value);
    }
  }
  return out;
}

export function aspectTypes(text) {
  const values = aspectValues(text);
  const out = new Set();
  if (values.time.size) out.add('time');
  if (values.place.size) out.add('place');
  if (values.quantity.size) out.add('quantity');
  return out;
}

export function hasDifferentAspectValue(oldText, newText, type) {
  const oldValues = aspectValues(oldText)[type] || new Set();
  const newValues = aspectValues(newText)[type] || new Set();
  for (const value of newValues) if (!oldValues.has(value)) return true;
  return false;
}

export function isImmediateEllipsisChange(oldText, newText, options = {}) {
  const newTypes = aspectTypes(newText);
  if (!newTypes.size) return false;
  const oldTypes = aspectTypes(oldText);
  for (const type of newTypes) {
    if (!oldTypes.has(type)) return false;
    if (!hasDifferentAspectValue(oldText, newText, type)) return false;
  }
  return options.immediate === true && options.withinTenMinutes === true;
}

export function isNearlySameSentence(a, b) {
  const clean = (value) => String(value ?? '')
    .toLowerCase()
    .replace(/[\s，。！？；：、,.!?;:~～"'“”‘’（）()【】\[\]]/g, '');
  const x = clean(a);
  const y = clean(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const minLen = Math.min(x.length, y.length);
  const maxLen = Math.max(x.length, y.length);
  if (minLen >= 2 && (x.includes(y) || y.includes(x)) && minLen / maxLen >= 0.8) return true;
  if (minLen < 2) return false;
  const grams = (s) => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
    return set;
  };
  const ga = grams(x);
  const gb = grams(y);
  if (!ga.size || !gb.size) return false;
  let shared = 0;
  for (const g of ga) if (gb.has(g)) shared += 1;
  const dice = (2 * shared) / (ga.size + gb.size);
  return dice >= 0.8;
}

export default {
  subjectTokens,
  subjectTokensWithDf,
  firstSentencePart,
  sentencePartAt,
  sharedSubjectTokens,
  hasSharedSubject,
  isRareSubjectToken,
  aspectValues,
  aspectTypes,
  hasDifferentAspectValue,
  isImmediateEllipsisChange,
  isNearlySameSentence,
};
