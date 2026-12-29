// M3: open items — things the owner mentioned that are not finished yet.
// States: planned -> ongoing -> done / cancelled / expired.
// Classification and date parsing are shared with T6 in ../purpose-engine.js.
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createHiddenChecker } from './sealed.mjs';
import {
  analyzePlanMessage,
  analyzePlanOutcome,
  planContentOf,
  planHasMajorResultReport,
  looksNonPlanWithoutTime,
  looksLikeDeferralOnly,
  looksPastOnlyPlanStatement,
  detectOtherPlanSubject,
  planDayNumber,
  formatPlanDay,
  PLAN_MAJOR_GRACE_DAYS,
} from '../purpose-engine.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const ASKED_KIND = 'asked';
const RESULT_UNKNOWN = '过期，不知道结果';
const PLAN_CUE_RE = /(?:要(?![紧命是死不的么多少吗])|得(?=去|来|办|做|交|参加|搬|看|上|考试|面试|体检|出差|开会|处理|准备|还|先|把|找|买|写|改|复|回|弄|整|跟|和|给|陪|带|抽|跑|赶|送|取|拿|签|谈|聊|见|约|补|修|学|练|背|查|问|等)|准备|打算|计划|约了|约好|定在|安排|提醒|记一下|记一笔|记在|处理|办|交|参加|搬|去|来|做|开会|上班|考试|面试|看病|体检|手术|出差|比赛|答辩|签|结婚|婚礼|聚会|旅行|旅游|培训|讲座|办证|领证|取件|买菜|健身|跑步|看电影|看房|见面)/;
const CANCEL_RE = /(?:取消掉?|取消了?|推掉(?:了|啦)?|推了|退掉(?:了)?|退了|放弃(?:了)?|吹了(?![吹风空气])|黄了|泡汤(?:了|啦)?|没戏(?:了|啦)?|凉了|告吹|作罢|拉倒|去不了(?:了)?|做不了(?:了)?|办不了(?:了)?|参加不了|赶不上|来不及|没去成|没参加成?|没弄成|没办成|算了(?![一下账钱算])|不去了?|不去|不做了?|不办了?|不搬了?|不考了?|不面试了?|不面了?|不看了?|不参加了?|不上了?|不来了?|不弄了?)/;
const RESCHEDULE_RE = /(?:改到|改在|改成|改期|推迟|延期|延后|顺延|挪到|调到|重新约|改天|换个时间|换到)/;
const CANCEL_GLOBAL_RE = new RegExp(CANCEL_RE.source, 'g');
const CHANGE_NOISE_RE = /(?:我们|咱们|我|俺|你|你们|他们|她们|他|她|它|那个|这个|那件|这件|那件事|这件事|事情|事儿|的事|事|件|一下|一场|一个|已经|直接|干脆|还是|确实|先|就|也|都|还|再|把|被|让|叫|给|要|得|准备|打算|计划|约了|约好|定在|安排|了|啦|吧|呢|啊|呀|哦|嘛|的|地|着|过)/g;

function findCancelCue(raw) {
  const s = String(raw ?? '');
  const re = new RegExp(CANCEL_RE.source, 'g');
  let m;
  while ((m = re.exec(s))) {
    const before = s.slice(Math.max(0, m.index - 5), m.index);
    if (/(?:没|没有|未|别|不要|不能|不会|不想|不打算|没打算|并不|并未|不是|还不|先不|暂不)\s*$/.test(before)) continue;
    return { cue: m[0], index: m.index };
  }
  return null;
}

// R3: “算了/凉了/黄了/没戏/泡汤”这类含糊说法，只有在明确说不去/取消/没这回事时才算取消；
// 计划日期之后还这样说，更偏向是在说结果。
const EXPLICIT_STOP_RE = /(?:取消(?:掉)?了?|推掉(?:了|啦)?|推了|退掉(?:了)?|退了|放弃(?:了)?|去不了|做不了|办不了|参加不了|赶不上|来不及|没去成|没参加成?|没弄成|没办成|不去了?|不去|不做了?|不办了?|不搬了?|不考了?|不面试了?|不面了?|不看了?|不参加了?|不上了?|不来了?|不弄了?|不招了|没这回事|没有这回事|停办|不举办了?)/;
const RESULT_DROP_CLAUSE_RE = /^(?:那|就|还是)?(?:算了(?:不想了|不想想了|吧)?|不想了|不想想了|不纠结了|不去了?|不去|拉倒吧?|无所谓了?|随它去吧?|不考了?|不面试了?)[。.!！~～\s]*$/;
function resultSegmentOf(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return s;
  const kept = [];
  const re = /[^，,。.!！？?；;\n\r]+/g;
  let m;
  while ((m = re.exec(s))) {
    const start = m.index + (m[0].length - m[0].trimStart().length);
    const t = m[0].trim();
    if (!t || RESULT_DROP_CLAUSE_RE.test(t)) continue;
    kept.push([start, start + t.length]);
  }
  if (!kept.length) return s;
  return s.slice(kept[0][0], kept[kept.length - 1][1]).trim() || s;
}

function topicScorerFor(events) {
  const df = new Map();
  let docs = 0;
  for (const ev of events) {
    const tokens = topicTokens(topicBaseText(ev.text));
    if (!tokens.size) continue;
    docs += 1;
    for (const token of tokens) df.set(token, (df.get(token) || 0) + 1);
  }
  const pairWeight = (token, shared) => {
    const total = df.get(token) || 0;
    const otherDocs = Math.max(0, total - 1 - (shared ? 1 : 0));
    return 1 / (1 + otherDocs);
  };
  const score = (aSet, bSet) => {
    if (!aSet.size || !bSet.size) return { sim: 0, contain: 0 };
    let totalA = 0;
    let totalB = 0;
    let shared = 0;
    for (const token of aSet) {
      const isShared = bSet.has(token);
      const weight = pairWeight(token, isShared);
      totalA += weight;
      if (isShared) shared += weight;
    }
    for (const token of bSet) totalB += pairWeight(token, aSet.has(token));
    if (!(shared > 0)) return { sim: 0, contain: 0 };
    const contain = shared / Math.max(1e-9, Math.min(totalA, totalB));
    const sim = shared / Math.max(1e-9, totalA + totalB - shared);
    return { sim, contain };
  };
  const itemTokens = (text) => topicTokens(topicBaseText(text));
  const changeTokens = (text) => {
    const cleaned = String(text ?? '')
      .replace(CANCEL_GLOBAL_RE, ' ')
      .replace(CHANGE_NOISE_RE, ' ')
      .replace(RESCHEDULE_RE, ' ');
    return topicTokens(topicBaseText(cleaned));
  };
  return {
    docs,
    topicMatch: (a, b) => score(itemTokens(a), itemTokens(b)),
    changeTopicMatch: (itemText, raw) => score(itemTokens(itemText), changeTokens(raw)),
  };
}

function sha1(value) {
  return crypto.createHash('sha1').update(value).digest('hex');
}

function cleanText(value) {
  return String(value ?? '').trim();
}

function isJokeOrRhetorical(text) {
  const s = String(text ?? '');
  if (/(?:难道|怎么可能|哪有|谁说的|做梦吧|想得美|才不信)/.test(s)) return true;
  if (/(?:要是|如果|假如|巴不得).{0,30}(?:就|该多|好了|的话)/.test(s)) return true;
  const joked = /(?:开玩笑|逗你玩|逗你的|闹着玩|说着玩|不是真的|骗你的|别当真)/.test(s);
  if (joked && !/(?:不是|没|不)开玩笑/.test(s)) return true;
  return false;
}

const TOPIC_NOISE_RE = /(?:要去|得去|约了去|约了|定在|处理|的事|这事|那事|那件事|这件事|那会儿|还算|不过|其实|就是|还是|已经|一下|一个|这个|那个|我们|他们|你们|自己|什么|怎么|可以|应该|因为|所以|但是|然后|而且|或者|如果|虽然|后来|现在|今天|昨天|明天|前天|昨晚|刚才|刚刚|最近|之前|以后)/g;
const TOPIC_HAN_RUN_RE = /\p{Script=Han}+/gu;
const TOPIC_ASCII_WORD_RE = /[a-z0-9_]{2,}/g;
function topicBaseText(text) {
  return planContentOf(String(text ?? '')).replace(TOPIC_NOISE_RE, '');
}
function topicTokens(text) {
  const s = String(text ?? '').toLowerCase();
  const set = new Set();
  for (const m of s.matchAll(TOPIC_ASCII_WORD_RE)) set.add(m[0]);
  for (const m of s.matchAll(TOPIC_HAN_RUN_RE)) {
    const run = m[0];
    if (run.length === 1) set.add(run);
    else for (let i = 0; i < run.length - 1; i += 1) set.add(run.slice(i, i + 2));
  }
  return set;
}

function normalizeKey(value) {
  return String(value ?? '').trim();
}

const FILLER_CLAUSE_RE = /^(?:嗯+|哦+|啊+|呃+|额+|对了|哎|诶|好|行|好吧|然后|就是|不过|但是|而且|所以|另外|顺便|顺带|后来|结果|那个)$/;
function clauseList(raw) {
  return String(raw ?? '').split(/[，,。.!！？?；;\n\r]+/).map((s) => s.trim()).filter(Boolean);
}
function firstClauseOf(raw) {
  const clauses = clauseList(raw).filter((c) => !FILLER_CLAUSE_RE.test(c));
  return clauses[0] || cleanText(raw);
}
function resultHeadOf(raw) {
  const clauses = clauseList(raw).filter((c) => !FILLER_CLAUSE_RE.test(c));
  return (clauses.length ? clauses.slice(0, 2) : [cleanText(raw)]).join('，');
}

function eventTextWithOwner(ev, raw, isOther, otherLabel) {
  const text = cleanText(raw);
  if (!isOther) return text;
  if (otherLabel && !text.includes(otherLabel)) return `${otherLabel}：${text}`;
  if (ev.speaker === 'other' && !text.includes('别人') && !text.includes('对方')) return `别人：${text}`;
  return text;
}

function loadStoreRows(store, key, withVersion = true, checker = null) {
  const db = store?.db;
  if (!db) return { version: '', events: [], asked: [] };
  let candidateQuery = true;
  let eventRows = [];
  try {
    eventRows = db.prepare(
      `SELECT id, conversation_key, first_at, last_at, gist, kind, status, speaker, speaker_id, summary_message_id, replaced_by
         FROM events WHERE conversation_key = ? AND open_candidate = 1
        ORDER BY last_at ASC, first_at ASC, id ASC`
    ).all(key);
  } catch {
    candidateQuery = false;
    try {
      eventRows = db.prepare(
        `SELECT id, conversation_key, first_at, last_at, gist, kind, status, speaker, speaker_id, summary_message_id, replaced_by
           FROM events WHERE conversation_key = ?
          ORDER BY last_at ASC, first_at ASC, id ASC`
      ).all(key);
    } catch {
      eventRows = [];
    }
  }
  let marks = [];
  try {
    for (const row of db.prepare("SELECT kind, message_id, event_id, note FROM marks WHERE conversation_key = ? AND kind IN ('forget', 'disputed', 'asked')").all(key)) {
      marks.push(row);
    }
  } catch {
    marks = [];
  }
  const hasBlockedMark = marks.some((m) => m.kind === 'forget' || m.kind === 'disputed');
  const needsMentions = hasBlockedMark || eventRows.some((r) => !String(r.summary_message_id ?? '').trim());
  const mentionRows = [];
  const mentionsByEvent = new Map();
  if (eventRows.length && needsMentions) {
    try {
      const rows = candidateQuery
        ? db.prepare(
          `SELECT m.event_id, m.message_id, m.at, m.speaker, m.local_date
             FROM mentions m JOIN events e ON e.id = m.event_id
            WHERE e.conversation_key = ? AND e.open_candidate = 1
            ORDER BY m.at ASC, m.message_id ASC`
        ).all(key)
        : db.prepare(
          'SELECT event_id, message_id, at, speaker, local_date FROM mentions WHERE conversation_key = ? ORDER BY at ASC, message_id ASC'
        ).all(key);
      for (const m of rows) {
        mentionRows.push(m);
        const eid = String(m.event_id);
        if (!mentionsByEvent.has(eid)) mentionsByEvent.set(eid, []);
        mentionsByEvent.get(eid).push(m);
      }
    } catch {}
  }
  let version = '';
  if (withVersion) {
    const eventSig = eventRows.map((r) => `${r.id}:${r.first_at}:${r.last_at}:${r.status}:${r.summary_message_id ?? ''}:${r.gist}`).join('\u0001');
    const mentionSig = mentionRows.map((m) => `${m.event_id}:${m.message_id}:${m.at}:${m.speaker}`).join('\u0001');
    const markSig = marks.map((m) => `${m.kind}:${m.message_id}:${m.event_id ?? ''}:${m.note ?? ''}`).join('\u0001');
    const hiddenSig = typeof checker?.signature === 'function' ? checker.signature() : '';
    version = `${eventRows.length}|${hiddenSig}|${eventSig}|${mentionSig}|${markSig}`;
  }
  const blockedMessages = new Set();
  const asked = [];
  for (const m of marks) {
    const kind = String(m.kind || '');
    if (kind === 'forget' || kind === 'disputed') blockedMessages.add(String(m.message_id || ''));
    else if (kind === ASKED_KIND) {
      asked.push({
        messageId: String(m.message_id || ''),
        eventId: m.event_id == null ? '' : String(m.event_id),
        note: m.note == null ? '' : String(m.note),
      });
    }
  }
  const events = [];
  for (const row of eventRows) {
    const id = String(row.id);
    const status = String(row.status || 'active');
    if (status === 'forgotten' || status === 'disputed') continue;
    const mentions = mentionsByEvent.get(id) || [];
    if (mentions.some((m) => blockedMessages.has(String(m.message_id)))) continue;
    const lastMention = mentions.length ? mentions[mentions.length - 1] : null;
    const summaryId = row.summary_message_id != null ? String(row.summary_message_id).trim() : '';
    const sourceId = summaryId || String(lastMention?.message_id || '').trim();
    if (!sourceId) continue;
    if (checker) {
      // The derived item keeps its source message id(s), so the authoritative
      // message-id index is precise and O(1) here (no per-event text hashing).
      let hidden = checker({ key, messageId: sourceId });
      if (!hidden && summaryId) hidden = checker({ key, messageId: summaryId });
      if (!hidden && mentions.length) {
        hidden = mentions.some((m) => checker({
          key: m.conversation_key || key,
          messageId: String(m.message_id || ''),
        }));
      }
      if (hidden) continue;
    }
    const at = Number(row.last_at) || Number(lastMention?.at) || Number(row.first_at) || 0;
    if (!Number.isFinite(at) || at <= 0) continue;
    const text = cleanText(row.gist);
    if (!text) continue;
    events.push({
      id,
      text,
      at,
      speaker: String(row.speaker || lastMention?.speaker || 'unknown'),
      sourceId,
      status,
    });
  }
  return { version, events, asked };
}

function buildBaseItems(events, key, timeZone, analysisCache = null) {
  const topicScorer = topicScorerFor(events);
  const items = [];
  const findActive = (isOther) => items.filter((it) => it.baseState === 'active' && it.isOther === isOther);
  const addSource = (item, sourceId) => {
    if (sourceId && !item.sourceIds.includes(sourceId)) item.sourceIds.push(sourceId);
  };
  const touch = (item, ev) => {
    item.updatedAt = ev.at;
    item.lastEventAt = Math.max(item.lastEventAt || 0, ev.at);
    addSource(item, ev.sourceId);
  };
  const createItem = (ev, { text, isOther, baseState, plan, result = null, major = false, analysis = null }) => {
    let itemId = analysis?.itemId || '';
    if (!itemId) {
      itemId = `oi_${sha1(`${key}\u0000${ev.id || ev.sourceId}`).slice(0, 24)}`;
      if (analysis) analysis.itemId = itemId;
    }
    const id = itemId;
    const item = {
      id,
      key,
      text,
      baseState,
      dueFromDay: plan?.hasTime ? plan.dueFromDay : null,
      dueToDay: plan?.hasTime ? plan.dueToDay : null,
      fuzzy: Boolean(plan?.fuzzy),
      major: Boolean(major || (plan?.primaryEvents?.length ? plan.primaryMajor : plan?.major)),
      result,
      sourceIds: ev.sourceId ? [ev.sourceId] : [],
      isOther,
      ruleIds: analysis ? analysis.ruleIds.slice() : [...new Set(plan?.primaryRuleIds || plan?.ruleIds || [])],
      cancelAmbiguous: false,
      suppressDue: false,
      createdAt: ev.at,
      updatedAt: ev.at,
      lastEventAt: ev.at,
    };
    items.push(item);
    return item;
  };

  const matchForResult = (raw, outcome, plan, isOther) => {
    const candidates = findActive(isOther);
    const outRules = new Set([...(outcome.ruleIds || []), ...(outcome.briefRuleIds || [])]);
    let best = null;
    let bestScore = 0;
    const briefRules = new Set(outcome.briefRuleIds || []);
    for (const item of candidates) {
      const itemRules = item.ruleIds.filter((id) => id !== 'generic');
      let score = 0;
      const tm = topicScorer.topicMatch(item.text, raw);
      const strongTopic = tm.contain >= 0.33 && tm.sim > 0;
      if (itemRules.some((id) => briefRules.has(id))) score += 12;
      if (itemRules.some((id) => outRules.has(id)) && (item.major || strongTopic)) score += 10;
      if (outcome.genericMatch && strongTopic) score += 8;
      if (plan?.ruleIds?.some((id) => id !== 'generic' && itemRules.includes(id)) && strongTopic) score += 3;
      if (score > bestScore || (score === bestScore && score > 0 && item.createdAt > (best?.createdAt || 0))) {
        best = item;
        bestScore = score;
      }
    }
    if (!best && outRules.size === 0 && (outcome.explicitOutcome || outcome.genericMatch) && candidates.length === 1) {
      return candidates[0];
    }
    return best;
  };

  const matchForChange = (raw, plan, isOther, { fallbackSingle = false } = {}) => {
    const candidates = findActive(isOther);
    const newRules = (plan?.ruleIds || []).filter((id) => id !== 'generic');
    let best = null;
    let bestScore = 0;
    for (const item of candidates) {
      const itemRules = item.ruleIds.filter((id) => id !== 'generic');
      let score = 0;
      if (itemRules.some((id) => newRules.includes(id))) score += 5;
      const tm = topicScorer.topicMatch(item.text, raw);
      if (tm.contain >= 0.33 && tm.sim > 0) score += tm.contain * 10 + 2;
      if (score > bestScore || (score === bestScore && score > 0 && item.createdAt > (best?.createdAt || 0))) {
        best = item;
        bestScore = score;
      }
    }
    if (!best && fallbackSingle && candidates.length === 1) return candidates[0];
    return best;
  };

  const rankCancelCandidates = (raw, plan, isOther) => {
    const candidates = findActive(isOther);
    if (!candidates.length) return { matches: [], ambiguous: false };
    const newRules = (plan?.ruleIds || []).filter((id) => id !== 'generic');
    const scored = [];
    for (const item of candidates) {
      const itemRules = item.ruleIds.filter((id) => id !== 'generic');
      const ruleHit = itemRules.some((id) => newRules.includes(id));
      const tm = topicScorer.changeTopicMatch(item.text, raw);
      const topicStrong = tm.contain >= 0.25 && tm.sim > 0;
      if (!topicStrong && !ruleHit) continue;
      let score = 0;
      if (ruleHit) score += 5;
      if (topicStrong) score += tm.contain * 10 + 2;
      if (tm.contain >= 0.6) score += 2;
      scored.push({ item, score, tm, ruleHit });
    }
    scored.sort((a, b) => (b.score - a.score) || (b.item.createdAt - a.item.createdAt) || String(a.item.id).localeCompare(String(b.item.id)));
    if (!scored.length) {
      const leftover = topicBaseText(String(raw ?? '').replace(CANCEL_GLOBAL_RE, ' ').replace(CHANGE_NOISE_RE, ' ').replace(RESCHEDULE_RE, ' '));
      const anaphoric = /(?:那个|这个|那件|这件|那事|这事|它|那边|这边)/.test(raw);
      if (!leftover && candidates.length === 1 && anaphoric) {
        return { matches: [candidates[0]], ambiguous: false };
      }
      if (!leftover && candidates.length > 1 && anaphoric) {
        return { matches: candidates, ambiguous: true };
      }
      return { matches: [], ambiguous: false };
    }
    if (scored.length >= 2 && scored[0].score - scored[1].score < 2) {
      const topScore = scored[0].score;
      return { matches: scored.filter((s) => topScore - s.score < 2).map((s) => s.item), ambiguous: true };
    }
    return { matches: [scored[0].item], ambiguous: false };
  };

  for (const ev of events) {
    if (!ev.sourceId || !ev.text) continue;
    if (ev.speaker === 'self' || ev.speaker === 'unknown') continue;

    const raw = ev.text;
    const cacheKey = analysisCache ? `${ev.id}\u0000${ev.at}\u0000${ev.sourceId}\u0000${raw}` : '';
    let analysis = cacheKey ? analysisCache.get(cacheKey) : null;
    if (!analysis) {
      const plan = analyzePlanMessage(raw, ev.at, { timeZone });
      const leadClause = firstClauseOf(raw);
      const resultHead = resultHeadOf(raw);
      const primaryEvents = plan.primaryEvents?.length ? plan.primaryEvents : plan.events;
      const primaryMajor = plan.primaryEvents?.length ? plan.primaryMajor : plan.major;
      const primaryRuleIds = plan.primaryRuleIds?.length ? plan.primaryRuleIds : plan.ruleIds;
      const msgDay = planDayNumber(ev.at, timeZone);
      const futureDated = plan.hasTime && plan.dueToDay != null && plan.dueToDay >= msgDay;
      const planCue = PLAN_CUE_RE.test(raw);
      const ruleIds = [...new Set(plan.primaryRuleIds?.length ? plan.primaryRuleIds : (plan.ruleIds || []))];
      const qualifiesNew = Boolean(
        primaryEvents?.length
        && ((futureDated && (primaryEvents.some((e) => e.id !== 'generic') || planCue))
          || (plan.fuzzy && (primaryEvents.some((e) => e.id !== 'generic') || planCue)))
      );
      analysis = {
        plan,
        leadClause,
        resultHead,
        primaryEvents,
        primaryMajor,
        primaryRuleIds,
        ruleIds,
        futureDated,
        qualifiesNew,
        ownerOutcome: null,
        otherOutcome: null,
        otherSubject: detectOtherPlanSubject(raw),
        joke: isJokeOrRhetorical(raw),
        skipQuestion: /[?？]/.test(raw) || looksNonPlanWithoutTime(resultHead),
        reschedule: RESCHEDULE_RE.test(leadClause),
        cancelCue: findCancelCue(raw),
        deferral: looksLikeDeferralOnly(raw),
        pastOnly: undefined,
      };
      if (cacheKey) {
        if (analysisCache.size >= 20000) {
          const oldest = analysisCache.keys().next().value;
          analysisCache.delete(oldest);
        }
        analysisCache.set(cacheKey, analysis);
      }
    }
    if (analysis.joke || analysis.skipQuestion) continue;

    const isOtherBySpeaker = ev.speaker === 'other';
    const otherSubject = isOtherBySpeaker ? '' : analysis.otherSubject;
    const isOther = isOtherBySpeaker || Boolean(otherSubject);
    const otherLabel = isOtherBySpeaker ? '别人' : otherSubject;
    const { plan, leadClause, resultHead, primaryEvents, primaryMajor, primaryRuleIds } = analysis;
    if (isOther) {
      if (!analysis.otherOutcome) analysis.otherOutcome = analyzePlanOutcome(resultHead, { includeOther: true });
    } else if (!analysis.ownerOutcome) {
      analysis.ownerOutcome = analyzePlanOutcome(resultHead);
    }
    const outcome = isOther ? analysis.otherOutcome : analysis.ownerOutcome;
    const hasRescheduleCue = analysis.reschedule;
    const cancelCue = analysis.cancelCue;
    const futureDated = analysis.futureDated;
    const qualifiesNew = analysis.qualifiesNew;
    const eventResult = (outcome.ruleIds?.length || 0) > 0 || (outcome.briefRuleIds?.length || 0) > 0;
    const looksResult = outcome.isResult && !(plan.fuzzy && !eventResult);

    // A reschedule message usually carries a new date and the same topic.
    if (hasRescheduleCue) {
      const matched = matchForChange(raw, { ...plan, ruleIds: primaryRuleIds }, isOther, { fallbackSingle: true });
      if (matched) {
        if (plan.hasTime) {
          matched.dueFromDay = plan.dueFromDay;
          matched.dueToDay = plan.dueToDay;
          matched.fuzzy = false;
        } else if (plan.fuzzy || !futureDated) {
          matched.dueFromDay = null;
          matched.dueToDay = null;
          matched.fuzzy = true;
        }
        matched.ruleIds = [...new Set([...matched.ruleIds, ...primaryRuleIds])];
        matched.major = matched.major || primaryMajor;
        matched.cancelAmbiguous = false;
        matched.suppressDue = false;
        touch(matched, ev);
        continue;
      }
    }

    if (looksResult) {
      const matched = matchForResult(raw, outcome, { ...plan, ruleIds: primaryRuleIds }, isOther);
      if (matched) {
        matched.baseState = 'done';
        matched.result = resultSegmentOf(raw);
        matched.major = matched.major || primaryMajor;
        matched.ruleIds = [...new Set([...matched.ruleIds, ...primaryRuleIds])];
        matched.cancelAmbiguous = false;
        matched.suppressDue = false;
        touch(matched, ev);
        continue;
      }
      const majorRule = primaryEvents?.some((e) => e.id !== 'generic' && e.major);
      if (primaryEvents?.length && primaryMajor && (majorRule || planHasMajorResultReport(raw))) {
        createItem(ev, {
          text: eventTextWithOwner(ev, raw, isOther, otherLabel),
          isOther,
          baseState: 'done',
          plan,
          result: resultSegmentOf(raw),
          major: true,
          analysis,
        });
      }
      continue;
    }

    if (cancelCue) {
      const ranked = rankCancelCandidates(raw, { ...plan, ruleIds: primaryRuleIds }, isOther);
      if (ranked.ambiguous) {
        for (const item of ranked.matches) {
          item.cancelAmbiguous = true;
          item.suppressDue = true;
        }
        continue;
      }
      if (ranked.matches.length) {
        const msgDay = planDayNumber(ev.at, timeZone);
        const explicitStop = EXPLICIT_STOP_RE.test(raw);
        const resultAfterDate = !explicitStop
          && ranked.matches.every((item) => item.dueToDay != null && msgDay > item.dueToDay);
        if (resultAfterDate) {
          for (const matched of ranked.matches) {
            matched.baseState = 'done';
            matched.result = resultSegmentOf(raw);
            matched.cancelAmbiguous = false;
            matched.suppressDue = false;
            touch(matched, ev);
          }
        } else {
          for (const matched of ranked.matches) {
            matched.baseState = 'cancelled';
            matched.cancelAmbiguous = false;
            matched.suppressDue = false;
            touch(matched, ev);
          }
        }
      }
      continue;
    }

    if (!qualifiesNew) continue;
    if (analysis.deferral) continue;
    if (analysis.pastOnly === undefined) {
      analysis.pastOnly = looksPastOnlyPlanStatement(raw, ev.at, { timeZone });
    }
    if (analysis.pastOnly) continue;
    createItem(ev, {
      text: eventTextWithOwner(ev, raw, isOther, otherLabel),
      isOther,
      baseState: 'active',
      plan,
      analysis,
    });
  }
  items.sort((a, b) => (a.createdAt - b.createdAt) || a.id.localeCompare(b.id));
  return items;
}

function isAsked(item, askedMarks) {
  if (!askedMarks?.length) return false;
  for (const mark of askedMarks) {
    if (mark.note && mark.note === item.id) return true;
    if (mark.messageId && item.sourceIds.includes(mark.messageId)) return true;
  }
  return false;
}

function publicItem(item, nowDay) {
  let state;
  let result = item.result;
  if (item.baseState === 'done') {
    state = 'done';
  } else if (item.baseState === 'cancelled') {
    state = 'cancelled';
  } else if (item.dueFromDay == null || item.dueToDay == null) {
    state = 'planned';
  } else if (nowDay < item.dueFromDay) {
    state = 'planned';
  } else if (nowDay <= item.dueToDay) {
    state = 'ongoing';
  } else {
    state = 'expired';
    if (!result) result = RESULT_UNKNOWN;
  }
  return {
    id: item.id,
    text: item.text,
    state,
    dueFrom: item.dueFromDay == null ? null : formatPlanDay(item.dueFromDay),
    dueTo: item.dueToDay == null ? null : formatPlanDay(item.dueToDay),
    result: result == null ? null : String(result),
    sourceIds: item.sourceIds.slice(),
  };
}

function queryIntent(text) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  const specific = /(?:最新|确认|怎么定|最后定|后来|原话|细节|回忆|记得|说过|提过|当时)/.test(s);
  const planQuery = !specific && (
    /有什么(?:安排|计划|日程)/.test(s)
    || /(?:最近|接下来|未来几天|之后|现在).{0,12}(?:安排|计划|日程|要办|没办完|作数|约了什么事)/.test(s)
    || /(?:理一下|提醒我一下)/.test(s)
    || /(?:还作数|没办完)的?(?:安排|事)/.test(s)
  );
  if (planQuery) return 'plan';
  const majorQuery = /(?:这两天|最近|近来|这阵子).{0,16}(?:要紧|大事|特别的事|特别|值得记|发生.*什么|顺利|怎么样|还好吗)/.test(s)
    || /(?:有没有|有什么).{0,8}(?:要紧事|大事|特别的事)/.test(s);
  if (majorQuery) return 'recent-major';
  return '';
}

export function createOpenItems(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const store = opts.store || null;
  const timeZone = typeof opts.timeZone === 'string' && opts.timeZone.trim()
    ? opts.timeZone.trim()
    : (store?.options?.timeZone || 'Europe/London');
  const cache = new Map();
  const analysisCache = new Map();
  let tempDb = null;
  let tempKey = '';
  let hiddenChecker = opts.checker && typeof opts.checker === 'function' ? opts.checker : null;
  const getChecker = () => {
    if (!hiddenChecker) {
      hiddenChecker = createHiddenChecker({
        ...opts,
        store,
        dbPath: opts.dbPath || store?.dbPath,
        stateDir: opts.stateDir || store?.options?.stateDir,
        historyFile: opts.historyFile || store?.options?.historyFile,
        ownerQQ: opts.ownerQQ || store?.options?.ownerQQ,
        timeZone: opts.timeZone || store?.options?.timeZone,
      });
    } else if (typeof hiddenChecker.refresh === 'function') {
      hiddenChecker.refresh();
    }
    return hiddenChecker;
  };

  const resolveStore = () => {
    if (store?.db) return store;
    const dbPath = opts.dbPath || opts.path || '';
    if (!dbPath) return null;
    if (tempDb && tempKey === dbPath) return { ...store, db: tempDb, options: { ...(store?.options || {}), timeZone } };
    try {
      tempDb = new DatabaseSync(String(dbPath));
      tempKey = String(dbPath);
      tempDb.exec('PRAGMA busy_timeout = 5000');
      return { ...store, db: tempDb, options: { ...(store?.options || {}), timeZone } };
    } catch {
      tempDb = null;
      return null;
    }
  };

  const load = (key) => {
    const k = normalizeKey(key);
    const activeStore = resolveStore();
    if (!activeStore?.db || !k) return { items: [], asked: [] };
    const checker = getChecker();
    const hiddenSig = typeof checker?.signature === 'function' ? checker.signature() : '';
    let rev = null;
    try { rev = activeStore.db.prepare("SELECT value FROM meta WHERE key = 'open_rev'").get()?.value ?? null; } catch {}
    if (rev != null && rev !== '') {
      const version = `${k}|r|${rev}|${hiddenSig}`;
      const cached = cache.get(k);
      if (cached && cached.version === version) {
        return { items: cached.items, asked: cached.asked || [] };
      }
      const loaded = loadStoreRows(activeStore, k, false, checker);
      const items = buildBaseItems(loaded.events, k, timeZone, analysisCache);
      cache.set(k, { version, items, asked: loaded.asked });
      return { items, asked: loaded.asked };
    }
    const loaded = loadStoreRows(activeStore, k, true, checker);
    const version = `${k}|${loaded.version}`;
    const cached = cache.get(k);
    if (cached && cached.version === version) {
      return { items: cached.items, asked: cached.asked || loaded.asked };
    }
    const items = buildBaseItems(loaded.events, k, timeZone, analysisCache);
    cache.set(k, { version, items, asked: loaded.asked });
    return { items, asked: loaded.asked };
  };

  return {
    list({ key, now } = {}) {
      const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      const nowDay = planDayNumber(nowMs, timeZone);
      const { items } = load(key);
      return items.map((item) => publicItem(item, nowDay));
    },

    due({ key, now } = {}) {
      const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      const nowDay = planDayNumber(nowMs, timeZone);
      const { items, asked } = load(key);
      const out = [];
      for (const item of items) {
        if (!item.isOther && !item.suppressDue && item.baseState === 'active' && item.major && item.dueToDay != null) {
          const diff = nowDay - item.dueToDay;
          if (diff > 0 && diff <= PLAN_MAJOR_GRACE_DAYS && !isAsked(item, asked)) {
            out.push(publicItem(item, nowDay));
          }
        }
      }
      out.sort((a, b) => String(a.dueTo).localeCompare(String(b.dueTo)) || a.id.localeCompare(b.id));
      return out;
    },

    noteAsked({ key, id, now } = {}) {
      const k = normalizeKey(key);
      const itemId = String(id ?? '').trim();
      const activeStore = resolveStore();
      if (!activeStore?.db || !k || !itemId) return { ok: false, error: 'invalid-args' };
      const { items } = load(k);
      const item = items.find((it) => it.id === itemId);
      if (!item) return { ok: false, error: 'not-found' };
      const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      let result = { ok: false, error: 'not-found' };
      for (const sourceId of item.sourceIds) {
        if (!sourceId) continue;
        if (typeof activeStore.mark === 'function') {
          result = activeStore.mark({
            kind: ASKED_KIND,
            conversationKey: k,
            messageId: sourceId,
            at: nowMs,
            source: 'open-items',
            note: item.id,
          });
        }
        if (result?.ok) break;
      }
      if (!result?.ok) {
        // Fallback for stores that do not expose the asked mark kind.
        try {
          const messageId = item.sourceIds.find(Boolean);
          const mention = messageId
            ? activeStore.db.prepare('SELECT event_id FROM mentions WHERE conversation_key = ? AND message_id = ? LIMIT 1').get(k, messageId)
            : null;
          if (messageId) {
            activeStore.db.prepare(
              `INSERT OR IGNORE INTO marks(kind, conversation_key, message_id, at, source, event_id, note)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).run(ASKED_KIND, k, messageId, nowMs, 'open-items', mention?.event_id ?? null, item.id);
            result = { ok: true, inserted: 1, eventId: mention?.event_id ?? null };
          }
        } catch {
          result = { ok: false, error: 'write-failed' };
        }
      }
      if (result?.ok) cache.delete(k);
      return result?.ok ? { ok: true, id: item.id, inserted: Number(result.inserted) || 0 } : result;
    },

    // M3: query-aware view used by recall.mjs. Keeps all selection rules in this file.
    forRecall({ key, text, now } = {}) {
      const intent = queryIntent(text);
      if (!intent) return [];
      const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      const nowDay = planDayNumber(nowMs, timeZone);
      const { items, asked } = load(key);
      const picked = [];
      if (intent === 'plan') {
        const active = items.filter((it) => {
          if (it.isOther || it.baseState !== 'active') return false;
          const pub = publicItem(it, nowDay).state;
          return pub === 'planned' || pub === 'ongoing';
        });
        active.sort((a, b) => {
          const ad = a.dueFromDay == null ? Number.MAX_SAFE_INTEGER : a.dueFromDay;
          const bd = b.dueFromDay == null ? Number.MAX_SAFE_INTEGER : b.dueFromDay;
          return (ad - bd) || (a.createdAt - b.createdAt) || a.id.localeCompare(b.id);
        });
        for (const item of active) picked.push(item);
      } else if (intent === 'recent-major') {
        const recent = items.filter((it) => {
          if (it.isOther || !it.major) return false;
          const pub = publicItem(it, nowDay);
          if (pub.state !== 'done') return false;
          if (it.sourceIds.length > 1) return false;
          const eventDay = planDayNumber(it.lastEventAt || it.createdAt, timeZone);
          return eventDay <= nowDay && eventDay >= nowDay - 3;
        });
        recent.sort((a, b) => (b.lastEventAt - a.lastEventAt) || a.id.localeCompare(b.id));
        for (const item of recent) picked.push(item);
      }
      return picked.map((item) => {
        const pub = publicItem(item, nowDay);
        const at = intent === 'recent-major' ? (item.lastEventAt || item.createdAt) : item.createdAt;
        const details = pub.state === 'done' && item.result && !item.text.includes(item.result)
          ? [String(item.result)]
          : [];
        return {
          kind: 'event',
          gist: pub.text,
          details,
          at: Number(at) || 0,
          speaker: item.isOther ? 'other' : 'owner',
          sourceIds: pub.sourceIds.slice(),
          origin: 'open-items',
        };
      });
    },

    // Source message ids of still-planned/ongoing owner items, used by the
    // nightly seal sweep so an unfinished todo is never sealed at the source.
    unfinishedSourceIds({ key, now } = {}) {
      const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      const nowDay = planDayNumber(nowMs, timeZone);
      const { items } = load(key);
      const ids = new Set();
      for (const item of items) {
        if (item.isOther || item.baseState !== 'active') continue;
        const state = publicItem(item, nowDay).state;
        if (state !== 'planned' && state !== 'ongoing') continue;
        for (const sid of item.sourceIds || []) if (sid) ids.add(String(sid));
      }
      return [...ids];
    },

    close() {
      if (tempDb) {
        try { tempDb.close(); } catch {}
        tempDb = null;
        tempKey = '';
      }
    },
  };
}

export default createOpenItems;
