/**
 * Offer Tracker: tracks concrete assistance offers across turns (`lastOfferState`)
 * without touching memory-card, memory-book, or message-history.
 * Default-off via `socialV2.lastOfferTracking.enabled = false`.
 */

const CONCRETE_OFFER_PATTERNS = [
  { kind: 'compare_options', re: /(?:我可以|我来|要不我)?帮你?(?:比|比较|对比)(?:一下)?(?:这[两几]份|这[两几]个)?(?:工作|岗位|方案|选择|offer)?/ },
  { kind: 'search_jobs', re: /(?:我可以|我来|我去|要不我)?帮你?(?:查|搜|找)(?:一下)?(?:附近|其他|更多)?(?:兼职|招聘|岗位|工作|机会)/ },
  { kind: 'plan_schedule', re: /(?:我可以|我来|要不我)?帮你?(?:列|排|整理|规划|做)(?:一下|个)?(?:复习|考试|时间|日程|计划|顺序|表)/ },
  { kind: 'review_material', re: /(?:我可以|我来|要不我)?帮你?(?:改|看看|润色|审)(?:一下)?(?:简历|作品集|作业|代码|报告)/ },
];

const GENERIC_CARE_RE = /^(?:需要我帮忙吗|有什么事可以告诉我|有需要随时叫我|随时告诉我)[？?。!！~～\s]*$/;

const ACCEPT_RE = /(?:好呀|好的|行啊|行呀|可以啊|麻烦你了?|那你帮我|帮我(?:弄|比|查|列|整理|看看)吧|继续吧|来吧|嗯嗯|好啊)/;
const DECLINE_RE = /(?:不用了|不需要|算了|我自己来|先不用|别忙活了|不必了|没关系我自己)/;
const RE_REQUEST_RE = /(?:还是帮我|再帮我|重新帮我|刚才那个.*帮我|继续刚才|帮我.*吧)/;

const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
const DEFAULT_MAX_TURNS = 4;

/**
 * Detect whether Denia's reply contains a concrete, actionable offer of help
 * (distinct from generic polite care like "有什么事可以告诉我").
 * @param {string} replyText
 */
export function detectConcreteOffer(replyText) {
  const text = String(replyText || '').trim();
  if (!text || GENERIC_CARE_RE.test(text)) return null;
  for (const { kind, re } of CONCRETE_OFFER_PATTERNS) {
    const m = re.exec(text);
    if (m) {
      return {
        kind,
        summary: m[0].slice(0, 60),
        confidence: 0.86,
      };
    }
  }
  return null;
}

/**
 * Record a new pending offer when Denia makes a concrete offer.
 */
export function recordOfferState(prevState, replyText, { turnIndex = 0, now = Date.now(), topicId = null } = {}) {
  const detected = detectConcreteOffer(replyText);
  if (!detected) return prevState || null;
  return {
    kind: detected.kind,
    summary: detected.summary,
    topicId: topicId || null,
    turnIndex: Number(turnIndex) || 0,
    createdAt: Number(now) || Date.now(),
    status: 'pending',
    confidence: detected.confidence,
  };
}

/**
 * Advance `lastOfferState` based on the incoming user message, topic change, and turn/time expiry.
 */
export function updateOfferStateOnUserTurn(
  prevState,
  userText,
  { turnIndex = 0, now = Date.now(), topicChanged = false, maxAgeMs = DEFAULT_MAX_AGE_MS, maxTurns = DEFAULT_MAX_TURNS } = {},
) {
  if (!prevState || typeof prevState !== 'object') return null;
  const text = String(userText || '').trim();
  const ageMs = (Number(now) || Date.now()) - (Number(prevState.createdAt) || 0);
  const turnDelta = (Number(turnIndex) || 0) - (Number(prevState.turnIndex) || 0);

  if (prevState.status === 'pending' || prevState.status === 'ignored') {
    if (ageMs > maxAgeMs || turnDelta > maxTurns) {
      return { ...prevState, status: 'expired' };
    }
    if (DECLINE_RE.test(text)) {
      return { ...prevState, status: 'declined' };
    }
    if (ACCEPT_RE.test(text) || RE_REQUEST_RE.test(text)) {
      return { ...prevState, status: 'accepted' };
    }
    if (topicChanged) {
      return { ...prevState, status: 'topic_changed' };
    }
    // User ignored the offer and continued talking on same topic -> keep pending (short-term)
    return { ...prevState, status: 'pending' };
  }

  // If previously declined/topic_changed/expired, allow re-opening only if user explicitly re-requests help
  if (RE_REQUEST_RE.test(text)) {
    return { ...prevState, status: 'accepted', turnIndex: Number(turnIndex) || 0, createdAt: Number(now) || Date.now() };
  }

  return prevState;
}

/**
 * Build a concise prompt hint only when an offer is still active (`pending`) and relevant,
 * preventing repeated unsolicited offers without blocking explicit user requests.
 */
export function buildOfferPromptHint(state) {
  if (!state || state.status !== 'pending') return '';
  return `【跨轮提议提醒】上一轮已提出过「${state.summary}」的帮助，对方尚未要求继续。本轮不要重复提出相同或类似的帮助方案，先自然回应当前消息。`;
}
