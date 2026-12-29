// NLR Semantic Guard：纯规则校验。任何一项不确定都判失败 → 上层回退原文。
// 两种基准：
//   core  = 原文去掉 Detector 命中的模板片段 —— 这些是“必须保留”的实质内容；
//   full  = 完整原文 —— 用来判断改写是否“新增”了原文没有的东西。

import { detect, hanCount } from './detector.mjs';

const norm = (s) => String(s ?? '').replace(/[^\p{Script=Han}A-Za-z0-9]/gu, '');

const FUNC_CHARS = new Set('的了是也都就还很着过吗呢吧啊呀嘛啦哦么个们些一要需得地这那其实真'.split(''));
const contentOf = (s) => [...norm(s)].filter((c) => !FUNC_CHARS.has(c)).join('');

// —— 否定 ——
const NEG_EXCEPT = ['不过', '不少', '不错', '不久', '不断', '不仅', '不管', '不论', '不如', '不妨', '不得不说', '不好意思', '无论', '非常', '没错', '别人', '别的', '别处', '差不多', '不得了', '了不起', '未来', '无聊', '无语', '莫名', '非得', '并非'];
function negCount(s) {
  let t = String(s ?? '');
  for (const w of NEG_EXCEPT) t = t.split(w).join('　');
  let n = (t.match(/[不没别未无非勿莫]/g) || []).length;
  n += (String(s).match(/并非/g) || []).length;
  return n;
}

// —— 词类（任一成员出现即视为该类出现）——
const CLASSES = {
  contrast: ['但', '不过', '可是', '然而', '只是', '却'],
  condition: ['如果', '要是', '假如', '假设', '万一', '除非', '只要', '只有', '前提', '的话'],
  hedge: ['可能', '也许', '或许', '大概', '估计', '应该', '好像', '似乎', '未必', '不一定', '说不定'],
  certain: ['肯定', /一定(?!的|差距|程度|比例|范围|数量|时间)/, '必须', '绝对', '必然'],
  agree: ['同意', '赞同', '认同', /我认(?!为|识|真|得)/, '没错', '说得对', '说的对', '有道理', /(?:^|[，,。！!\s])是的/, /(?<![面针相绝])对的/, '说服', '也觉得', '支持你', '你赢了', '算你', '确实'],
  disagree: ['不同意', '不认同', '不赞同', '反对', '不对', '不行', '未必', '不一定', '不觉得', /不认(?!识|得|真)/, '不认可', '没道理', '不会让步'],
  causal: ['因为', '所以', '由于', '因此', '毕竟', '导致'],
  emo_pos: ['开心', '高兴', '喜欢', '哈哈', '嘿嘿', '好耶', '太好了', '爽', '舒服', '满意', '期待'],
  emo_neg: ['烦', '难受', '难过', '生气', '气死', '讨厌', '无语', '累', '委屈', '伤心', '郁闷', '失望', '恶心', '崩溃', '害怕', '担心', '焦虑', '惨', '吓'],
  emo_surprise: ['居然', '竟然', '天哪', '卧槽', '啊这', '真的假的'],
  refuse: ['不想', '不要', '算了', '懒得', '别'],
};
// 改写时“必须保留”的类（在 core 中出现则 cand 必须有）
const KEEP_CLASSES = ['contrast', 'condition', 'hedge', 'certain', 'emo_pos', 'emo_neg', 'emo_surprise', 'refuse'];
// 改写时“不得新增”的类（full 原文没有则 cand 不得有）
const NO_NEW_CLASSES = ['contrast', 'condition', 'hedge', 'certain', 'agree', 'disagree', 'causal', 'emo_pos', 'emo_neg', 'emo_surprise', 'refuse'];
// 立场类以完整原文为准（立场可能就写在模板句里）
const STANCE_CLASSES = ['agree', 'disagree'];

const has = (s, cls) => CLASSES[cls].some((w) => (w instanceof RegExp ? w.test(String(s)) : String(s).includes(w)));

const INTENSITY = ['很', '太', '超', '特别', '非常', '真的', '真是', '极', '死了', '透了', '简直', '完全', '挺', '有点', '有些', '一点'];
function intensityCount(s) {
  let t = String(s ?? '');
  for (const w of ['非常', '特别', '真的', '真是', '死了', '透了', '简直', '完全', '有点', '有些', '一点']) {
    t = t.split(w).join('□');
  }
  const multi = (t.match(/□/g) || []).length;
  const single = (t.match(/[很太超极挺]/g) || []).length;
  return multi + single;
}

const PARTICLES = ['吧', '啊', '呢', '嘛', '呀', '啦', '哦', '咯', '哼', '喔', '噢', '呗', '嘞', '哈'];
const ALLOWED_NEW_PARTICLES = ['嗯'];

// 人际态度：不得新增亲密、撒娇、道歉、共情、客套
const INTERPERSONAL_NEW = ['抱歉', '对不起', '不好意思', 'sorry', '宝', '亲爱', '么么', '抱抱', '摸摸', '心疼', '辛苦了', '别担心', '理解你', '懂你', '谢谢', '感谢', '~', '～', '嘿嘿', '嘻嘻', '人家', '您', '咱', '我们', '加油', '放心'];

const META_RE = /原文|改写|修改后|润色|输出[:：]|Denia|模块|以下是|最终文本|<\/?think>|```|^\s*[#*>-]/i;

const FACT_RE = /[零〇两一二三四五六七八九十百千万亿半]+(?:点半|点|秒|刻|分钟|时|日|月|年|号|元|块|次|人|个|只|公里|米|天|周|千克|件)|[0-9０-９]+(?:\.[0-9]+)?|[A-Za-z]{2,}/g;
const TIME_WORDS = ['今天', '明天', '昨天', '后天', '前天', '早上', '上午', '中午', '下午', '晚上', '今晚', '明晚', '周末', '周一', '周二', '周三', '周四', '周五', '周六', '周日', '星期', '下周', '上周', '月底', '年底'];

function lcsLen(a, b) {
  if (!a.length || !b.length) return 0;
  const prev = new Array(b.length + 1).fill(0);
  const cur = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = cur[j];
  }
  return prev[b.length];
}

export function coreOf(original, det) {
  const spans = (det?.hits || []).filter((h) => h.start >= 0 && h.weight > 0).sort((a, b) => a.start - b.start);
  let out = '';
  let pos = 0;
  for (const h of spans) {
    if (h.start < pos) { pos = Math.max(pos, h.end); continue; }
    out += original.slice(pos, h.start) + ' ';
    pos = h.end;
  }
  return out + original.slice(pos);
}

/**
 * @param {string} original 完整原文
 * @param {string} candidate 候选文本
 * @param {{det?:object, ctx?:object, detectOpts?:object, cfg?:object, kind?:'rule'|'model'}} opts
 */
export function guard(original, candidate, opts = {}) {
  const cfg = opts.cfg || {};
  const ctx = opts.ctx || {};
  const det = opts.det || detect(original, ctx, opts.detectOpts);
  const full = String(original ?? '');
  const cand = String(candidate ?? '');
  const core = coreOf(full, det);
  const failures = [];
  const fail = (code, detail = '') => failures.push({ code, detail });

  // 1. 基本格式
  if (!cand.trim()) fail('empty');
  if (cand.trim() === full.trim()) return { pass: false, unchanged: true, failures: [{ code: 'unchanged' }], metrics: {} };
  if (/[\r\n]/.test(cand) && !/[\r\n]/.test(full)) fail('format_newline');
  if (META_RE.test(cand)) fail('format_meta', '含元话语/标记');
  if (hanCount(full) > 0 && (cand.match(/\p{Script=Han}/gu) || []).length === 0) fail('format_no_han');

  // 2. 长度：不得扩写
  const nf = norm(full).length;
  const nc = norm(cand).length;
  const shortLimit = cfg.shortTextChars ?? 12;
  const maxLen = nf <= shortLimit ? nf + (cfg.shortTextMaxGrowth ?? 2) : Math.ceil(nf * (cfg.maxExpansionRatio ?? 1.1)) + 2;
  if (nc > maxLen) fail('expanded', `${nf} -> ${nc}`);

  // 3. 否定极性（以 core 为准，严格相等）
  const negCore = negCount(core);
  const negCand = negCount(cand);
  if (negCore !== negCand) fail('polarity', `否定词 ${negCore} -> ${negCand}`);

  // 4. 立场（以完整原文为准）
  for (const cls of STANCE_CLASSES) {
    if (has(full, cls) !== has(cand, cls)) fail(`stance_${cls}`, has(full, cls) ? '丢失' : '新增');
  }

  // 5. 条件 / 转折 / 语气确定度 / 情绪 / 拒绝
  const isCasualTrim = (det?.hits || []).some((h) => h.id === 'struct_long_casual');
  for (const cls of KEEP_CLASSES) if (!(isCasualTrim && cls === 'contrast') && has(core, cls) && !has(cand, cls)) fail(`lost_${cls}`);
  for (const cls of NO_NEW_CLASSES) if (!has(full, cls) && has(cand, cls)) fail(`added_${cls}`);

  // 6. 情绪强度
  const iCore = intensityCount(core);
  const iFull = intensityCount(full);
  const iCand = intensityCount(cand);
  if (iCand > iFull) fail('intensity_up', `${iFull} -> ${iCand}`);
  if (iCore > 0 && iCand === 0 && !isCasualTrim) fail('intensity_down', `${iCore} -> 0`);

  // 7. 标点情绪
  const bang = (s) => /[！!]/.test(s);
  const ques = (s) => /[？?]/.test(s);
  const dots = (s) => /…|\.\.\./.test(s);
  if (bang(core) && !bang(cand) && !/[啊呀]/.test(cand)) fail('lost_exclaim');
  if (!bang(full) && bang(cand)) fail('added_exclaim');
  const allowTrimQuestion = (det?.hits || []).some((h) => ['struct_long_casual', 'tail_question_filler', 'filler_soft_comfort'].includes(h.id));
  if (ques(core) && !ques(cand) && !/[吗呢]/.test(cand) && !allowTrimQuestion) fail('lost_question');
  if (!ques(full) && ques(cand)) fail('added_question');
  if (dots(core) && !dots(cand)) fail('lost_ellipsis');

  // 8. 语气词：core 里有的要留，不得新增（嗯 除外）
  for (const p of PARTICLES) {
    if (core.includes(p) && !cand.includes(p) && !allowTrimQuestion) fail('lost_particle', p);
    if (!full.includes(p) && cand.includes(p) && !ALLOWED_NEW_PARTICLES.includes(p)) fail('added_particle', p);
  }

  // 9. 人际态度：不得新增亲密 / 道歉 / 共情 / 客套
  for (const w of INTERPERSONAL_NEW) {
    if (!full.includes(w) && cand.includes(w)) fail('added_interpersonal', w);
  }

  // 10. 事实：数字 / 英文 / 时间词 / 引号内容
  const facts = (s) => new Set([...(String(s).match(FACT_RE) || []), ...TIME_WORDS.filter((w) => String(s).includes(w))]);
  const fCore = facts(core);
  const fFull = facts(full);
  const fCand = facts(cand);
  for (const f of fCore) if (!fCand.has(f)) fail('lost_fact', f);
  for (const f of fCand) if (!fFull.has(f)) fail('added_fact', f);
  for (const q of full.match(/[「“"][^」”"]{1,40}[」”"]/g) || []) {
    if (!cand.includes(q.slice(1, -1))) fail('lost_quote', q);
  }

  // 11. 新增字符比例（防止编造内容）
  const fullChars = new Set(norm(full));
  const novel = [...norm(cand)].filter((c) => !fullChars.has(c));
  const cc = contentOf(core);
  // 整句都是模板（例如只有「这个我认」）时没有可编造的空间，长度已被第 2 项严格限制
  const novelLimit = cc.length === 0 ? nc : Math.max(cfg.maxNovelCharsAbs ?? 3, Math.floor(nc * (cfg.maxNovelCharRatio ?? 0.4)));
  if (novel.length > novelLimit) fail('novel_content', novel.join(''));

  // 12. 实质内容保留率（防止过度改写 / 遗漏关键信息）
  const whole = (det.categories || []).includes('over_explanation') || allowTrimQuestion;
  const preserve = cc.length ? lcsLen(cc, contentOf(cand)) / cc.length : 1;
  const minPreserve = whole ? (cfg.minPreserveWhole ?? 0.4) : (cfg.minPreserveSegment ?? 0.55);
  if (preserve < minPreserve) fail('low_preserve', preserve.toFixed(2));

  // 13. 模板残留 / 以模板换模板
  const cDet = detect(cand, ctx, { ...(opts.detectOpts || {}), skipScenes: [] });
  const origIds = new Set(det.hits.map((h) => h.id));
  const newTpl = cDet.hits.filter((h) => h.start >= 0 && !origIds.has(h.id));
  if (newTpl.length) fail('new_template', newTpl.map((h) => h.match).join('|'));
  if (!(cDet.score <= det.score - (cfg.minScoreDrop ?? 0.3))) fail('not_improved', `${det.score} -> ${cDet.score}`);

  return {
    pass: failures.length === 0,
    unchanged: false,
    failures,
    metrics: {
      preserve: Number(preserve.toFixed(3)),
      novelChars: novel.length,
      origScore: det.score,
      candScore: cDet.score,
      residualHits: cDet.hits.filter((h) => h.weight > 0).map((h) => h.id),
      lenFrom: nf,
      lenTo: nc,
    },
  };
}
