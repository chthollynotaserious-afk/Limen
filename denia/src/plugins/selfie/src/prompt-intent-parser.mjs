/**
 * Structured parsing of free-text selfie requests.
 *
 * The Qwen prompt is assembled from structured `compiledMetadata`, not from the
 * raw `userMessage` (which only ever fed keyword heuristics). This module turns
 * the small set of high-value requests — hand pose / hand quality, body
 * proportion, and a few framing switches — into explicit fields that the prompt
 * builders can inject deterministically.
 *
 * Design rules:
 * - Every word list lives here, at the top of the module.
 * - A message that matches nothing is NOT an error: all fields stay null/false
 *   and the caller keeps its existing defaults.
 */

const NUM_ZH = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

const CN_DIGIT = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

import { handUse } from './shot-plan.mjs';

const HAND_PATTERNS = [
  // Hands intentionally kept out of the frame.
  {
    id: 'avoid_hands',
    re: /(不要拍手|别拍手|不拍手|手(?:在|放在|收在|藏到)?(?:画外|镜头外|画面外|画框外)|不露手|看不到手|手不入镜|手不要入镜|不要拍到手|别拍到?手|只拍脸|只拍上半身不拍手)/,
    zh: '双手放在画面之外，画面中不出现手部',
  },
  {
    id: 'behind_back',
    re: /(手藏背后|双手背在身后|双手藏在背后|背着手|手背在身后|手放背后|手放在背后)/,
    zh: '双手收在身后，不出现手部动作特写',
  },
  {
    id: 'both_hands_cup',
    re: /(?:双手|两只手|两手)[^，。；,.;]{0,4}?(?:捧着|握住|握着|端着|扶着|抱住|抱着|托着).{0,12}(?:杯|马克杯|咖啡|热饮|奶茶)/,
    zh: '双手分别握住杯身',
  },
  {
    id: 'both_hands_hold',
    re: /(?:双手|两只手|两手)[^，。；,.;]{0,4}?(?:捧着|握住|握着|端着|拿着|扶着|抱住|抱着|托着)/,
    zh: '双手自然地捧着物品',
  },
  {
    id: 'one_hand_hold',
    re: /(?:单手|一只手)[^，。；,.;]{0,4}?(?:捧着|握住|握着|端着|拿着|扶着|托着)/,
    zh: '单手自然地拿着物品',
  },
  {
    id: 'hands_resting',
    re: /(?:双手|两手)(?:自然)?(?:放|搭|交叠|放在|搭在).{0,8}(?:膝|腿|桌|台面|身前)|(?:双手|两手)自然放松/,
    zh: '双手自然放松',
  },
];

// Positive hand-quality descriptors the model can follow directly.
const HAND_POSITIVE_PATTERNS = [
  { re: /(手指自然分开|手指分开|手指舒展)/, zh: '手指自然分开、不并拢粘连' },
  { re: /(五根手指|五指|手指数量正确|不(?:要)?多指|不(?:要)?少指)/, zh: '五根手指数量正确' },
  { re: /(关节|指节).{0,4}(自然|正确|清晰)|手腕(?:自然|正常)/, zh: '指节与手腕结构自然' },
];

const HAND_NEGATIVE_PATTERNS = [
  { re: /(粘连|黏连|融合|长在一起)/, zh: '手指粘连或融合' },
  { re: /(变形|畸形|扭曲|扭折|歪曲)/, zh: '手指或手腕变形扭曲' },
  { re: /(多指|六指|少指|缺指|断指)/, zh: '多指、少指或断指' },
];

const DEFAULT_HAND_POSITIVE = '手指自然分开、五根手指数量正确、指节与手腕结构自然、手与物体接触自然';

const BODY_DETAIL_PATTERNS = [
  { re: /(颈部修长|脖颈修长|天鹅颈|颈部线条清晰|颈部清晰)/, zh: '颈部修长清晰' },
  { re: /(肩线与锁骨自然|肩颈舒展|肩颈线条自然|锁骨自然|锁骨清晰)/, zh: '肩线与锁骨自然' },
  { re: /(手臂长度正常|手臂比例正常|手臂匀称|手臂纤细)/, zh: '手臂长度正常' },
  { re: /(腿部比例正常|双腿修长|腿部修长)/, zh: '腿部比例自然' },
];

const RANGE_RE =
  /([0-9]+(?:\.[0-9]+)?|[零〇一二两三四五六七八九十]+(?:点[零〇一二三四五六七八九])?)\s*(?:到|至|-|~|—|－)\s*([0-9]+(?:\.[0-9]+)?|[零〇一二两三四五六七八九十]+(?:点[零〇一二三四五六七八九])?)\s*头身/;
const SINGLE_RE =
  /([0-9]+(?:\.[0-9]+)?|[零〇一二两三四五六七八九十]+(?:点[零〇一二三四五六七八九])?)\s*头身/;
const RANGE_EN_RE = /(\d+(?:\.\d+)?)\s*(?:-|–|to|~)\s*(\d+(?:\.\d+)?)\s*heads?\s*tall/i;
const STANDARD_RE = /(标准人体比例|标准比例|正常人体比例|真实人体比例|成年人比例|修长比例)/;

const AVOID_CLOSEUP_RE = /(不要|别|避免|不用|不必).{0,6}(怼脸|大特写|脸部特写|面部特写|近景特写|特写)/;
const CLOSEUP_RE = /(特写|怼脸|近景)/;
const WIDE_RE = /(远景|全身照|全身|远拍|大场景|环境照)/;
const MEDIUM_RE = /(中景|半身|三脚架|站远一点|定时|倒计时)/;

function parseNumToken(token) {
  if (token == null) return null;
  const s = String(token).trim();
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  const decMatch = s.match(/^([零〇一二两三四五六七八九十]+)点([零〇一二三四五六七八九])$/);
  if (decMatch) {
    const whole = parseNumToken(decMatch[1]);
    const frac = CN_DIGIT[decMatch[2]];
    if (whole == null || frac == null) return null;
    return whole + frac / 10;
  }
  if (s === '十') return 10;
  const m = s.match(/^十([一二三四五六七八九])$/);
  if (m) return 10 + CN_DIGIT[m[1]];
  if (s.length === 1 && CN_DIGIT[s] != null) return CN_DIGIT[s];
  return null;
}

export function numberToZh(n) {
  if (n == null || !Number.isFinite(n)) return '';
  const whole = Math.floor(n);
  const frac = Math.round((n - whole) * 10);
  const wholeZh = whole >= 0 && whole <= 10 ? NUM_ZH[whole] : String(whole);
  if (frac === 0) return wholeZh;
  return `${wholeZh}点${NUM_ZH[frac] || frac}`;
}

function uniquePush(arr, value) {
  if (value && !arr.includes(value)) arr.push(value);
}

function parseBodyProportion(text) {
  if (!text) return null;

  let min = null;
  let max = null;
  let standard = false;

  const zhRange = text.match(RANGE_RE);
  if (zhRange) {
    min = parseNumToken(zhRange[1]);
    max = parseNumToken(zhRange[2]);
  } else {
    const enRange = text.match(RANGE_EN_RE);
    if (enRange) {
      min = Number(enRange[1]);
      max = Number(enRange[2]);
    } else {
      const zhSingle = text.match(SINGLE_RE);
      if (zhSingle) {
        min = parseNumToken(zhSingle[1]);
        max = min;
      }
    }
  }

  if (min == null || max == null) {
    if (!STANDARD_RE.test(text)) return null;
    standard = true;
    min = 7;
    max = 8;
  }
  if (min > max) [min, max] = [max, min];

  const details = [];
  for (const { re, zh } of BODY_DETAIL_PATTERNS) {
    if (re.test(text)) uniquePush(details, zh);
  }

  const same = min === max;
  return {
    min,
    max,
    standard,
    detailsZh: details,
    textZh: same ? `约${numberToZh(min)}头身` : `约${numberToZh(min)}到${numberToZh(max)}头身`,
    textEn: same ? `about ${min} heads tall` : `about ${min} to ${max} heads tall`,
    overrideIdentityAnchor: true,
  };
}

function parseHands(text) {
  if (!text) {
    return { handPose: null, handPoseZh: null, avoidHands: false, positives: [], negatives: [] };
  }

  let handPose = null;
  let handPoseZh = null;
  let avoidHands = false;
  for (const p of HAND_PATTERNS) {
    if (p.re.test(text)) {
      handPose = p.id;
      handPoseZh = p.zh;
      avoidHands = p.id === 'avoid_hands';
      break;
    }
  }

  const positives = [];
  const negatives = [];
  for (const { re, zh } of HAND_POSITIVE_PATTERNS) {
    if (re.test(text)) uniquePush(positives, zh);
  }
  for (const { re, zh } of HAND_NEGATIVE_PATTERNS) {
    if (re.test(text)) uniquePush(negatives, zh);
  }

  // A recognized hand pose implies we should state basic anatomy positively,
  // and a hand-quality complaint implies basic anatomy negatives.
  // Negative hand requirements are always paired with a positive anatomy
  // instruction, so the prompt is not just a pile of negations.
  if ((handPose && !avoidHands) || negatives.length) {
    if (!positives.length) positives.push(DEFAULT_HAND_POSITIVE);
  }

  return { handPose, handPoseZh, avoidHands, positives, negatives };
}

function parseFraming(text) {
  if (!text) return { cameraDistance: null, isCloseUp: false, avoidCloseUp: false, compositionHintZh: null };

  const avoidCloseUp = AVOID_CLOSEUP_RE.test(text);
  const isCloseUp = !avoidCloseUp && CLOSEUP_RE.test(text);
  let cameraDistance = null;
  if (WIDE_RE.test(text)) cameraDistance = 'wide';
  else if (MEDIUM_RE.test(text)) cameraDistance = 'medium';
  else if (isCloseUp) cameraDistance = 'close';

  let compositionHintZh = null;
  if (avoidCloseUp) {
    compositionHintZh = '构图使用中景或半身，不要脸部大特写、不要怼脸近景';
  } else if (cameraDistance === 'wide') {
    compositionHintZh = '远景/全身构图，人物与周围环境都要完整可见';
  } else if (cameraDistance === 'medium') {
    compositionHintZh = '中景或半身构图，人物与周围环境自然入镜';
  } else if (cameraDistance === 'close') {
    compositionHintZh = '近景特写构图';
  }

  return { cameraDistance, isCloseUp, avoidCloseUp, compositionHintZh };
}

/**
 * @param {{userMessage?: string, customPose?: string, sceneDescription?: string}} input
 */
export function parsePromptIntent(input = {}) {
  const parts = [input.userMessage, input.customPose, input.sceneDescription]
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  const text = parts.join('。');

  const bodyProportion = parseBodyProportion(text);
  const action = [input.customPose, input.userMessage].filter(Boolean).join('。');
  const hands = parseHands(action.replace(/(?:不用|不要|避免|禁止|别用|不)(?:用)?(?:双手|两手|两只手)[^，。,]*/g, ''));
  const use = handUse(action);
  if (!hands.handPose && use.occupied) {
    hands.handPose = 'both_hands_busy';
    hands.handPoseZh = /比心/.test(action) ? '双手比心' : /捧|拿|捏|抱/.test(action) ? '双手拿着指定物品' : '双手分别按动作安排';
  } else if (!hands.handPose && use.holdsPhone && /捏|拿信|持信/.test(action)) {
    hands.handPose = 'one_hand_hold';
    hands.handPoseZh = '一手持机，另一手拿物品';
  }
  if (hands.handPose && !hands.avoidHands && !hands.positives.length) hands.positives.push(DEFAULT_HAND_POSITIVE);
  const framing = parseFraming(text);

  const matchedAny = Boolean(
    bodyProportion ||
      hands.handPose ||
      hands.positives.length ||
      hands.negatives.length ||
      framing.compositionHintZh
  );

  return {
    matchedAny,
    handPose: hands.handPose,
    handPoseZh: hands.handPoseZh,
    avoidHands: hands.avoidHands,
    handQualityHints: {
      positive: hands.positives,
      negative: hands.negatives,
    },
    bodyProportion,
    cameraDistance: framing.cameraDistance,
    isCloseUp: framing.isCloseUp,
    avoidCloseUp: framing.avoidCloseUp,
    compositionHintZh: framing.compositionHintZh,
  };
}

/**
 * Replace the canonical "about 6-6.5 heads tall / 约6到6.5头身" phrase in an
 * identity-anchor string with the ratio requested for this generation.
 * Returns the input untouched when the intent carries no override.
 */
export function applyBodyProportionOverride(text, intent) {
  if (!text || !intent?.bodyProportion) return text;
  const { min, max } = intent.bodyProportion;
  const minZh = numberToZh(min);
  const maxZh = numberToZh(max);
  const zhTarget = min === max ? `约${minZh}头身` : `约${minZh}到${maxZh}头身`;
  const enTarget = min === max ? `about ${min} heads tall` : `about ${min} to ${max} heads tall`;
  return String(text)
    .replace(/约?\s*6(?:\.0)?\s*(?:到|至|-|~|—|－)\s*6\.5\s*头身/g, zhTarget)
    .replace(/about\s+6(?:\.0)?\s*(?:to|-|–|~)\s*6\.5\s+heads\s+tall/gi, enTarget);
}

/** Chinese clause for the Qwen prompt's action section. */
export function buildHandClauseZh(intent) {
  if (!intent) return null;
  const negative = intent.handQualityHints?.negative || [];
  const tail = negative.length ? `；避免：${negative.join('、')}` : '';

  if (intent.avoidHands) {
    return '手部处理：双手放在画面之外，画面中不出现手部，不要手部特写和手指细节';
  }

  const positive = intent.handQualityHints?.positive || [];
  if (intent.handPoseZh) {
    const quality = positive.length ? `；${positive.join('、')}` : '';
    return `手部处理：${intent.handPoseZh}${quality}${tail}`;
  }
  if (positive.length) {
    return `手部处理：${positive.join('、')}${tail}`;
  }
  if (negative.length) {
    return `手部要求：${tail.replace(/^；/, '')}`;
  }
  return null;
}

/** English clause for promptText (Gemini / local / Flow). */
export function buildHandClauseEn(intent) {
  if (!intent) return null;
  const negative = intent.handQualityHints?.negative || [];
  const tail = negative.length ? `; avoid ${negative.join(', ')}` : '';

  if (intent.avoidHands) {
    return 'Hands stay out of frame: do not show hands or fingers and avoid any hand close-ups';
  }

  const positive = intent.handQualityHints?.positive || [];
  if (intent.handPoseZh) {
    const quality = positive.length ? `, ${positive.join(', ')}` : '';
    return `${intent.handPoseZh}${quality}${tail}`;
  }
  if (positive.length) return `${positive.join(', ')}${tail}`;
  if (negative.length) return `avoid ${negative.join(', ')}`;
  return null;
}
