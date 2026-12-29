// LifeSim completed facts → existing memory-card records, plus scoped recall text (Phase III §6).
//
// Boundaries:
//   · LifeSim SQLite stays the authority; this module never writes to it.
//   · Owner-scoped records only: audience 'owner', private, conversationKey private:<ownerQQ>.
//     The existing context-selector `visible()` keeps them out of groups and other private chats.
//   · Other targets get only the Phase II public sentence for the event type, no names, times,
//     observations or spend, and only when the host says the target is authorized.
//   · Simulated activity, external observation and subjective feeling are labelled separately;
//     unknown spend is written as unknown, never as zero.
//   · Pure functions; no model calls, no network, no new dependency.

export const LIFE_FACT_SOURCE = 'lifesim';
export const LIFE_FACT_MODES = Object.freeze(['off', 'shadow', 'live']);
const TIME_ZONE = 'Europe/London';

// Same wording as LifeSim's sharing whitelist (sharing-journal-engine publicFacts), past tense for recall.
const PUBLIC_FACT_TEXT = Object.freeze({
  outing_completed: '出门散过一会儿步，已经回来了。',
  intercity_completed: '出过一趟远门，已经到了。',
});

const ACTIVITY_LABEL = Object.freeze({ outing_completed: '出门散步', intercity_completed: '跨城出行' });

export function normalizeLifeFactMode(value) {
  const mode = String(value ?? '').trim().toLowerCase();
  return LIFE_FACT_MODES.includes(mode) ? mode : 'off';
}

function cleanOwner(ownerQQ) {
  const id = String(ownerQQ ?? '').trim();
  return /^[1-9]\d{4,19}$/.test(id) ? id : '';
}

function timeOf(value) {
  const t = Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? t : NaN;
}

const londonDate = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const londonClock = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function localDate(iso) { return Number.isFinite(timeOf(iso)) ? londonDate.format(new Date(timeOf(iso))) : ''; }
function localClock(iso) { return Number.isFinite(timeOf(iso)) ? londonClock.format(new Date(timeOf(iso))) : ''; }

function cleanText(value, max = 60) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Defense in depth: the LifeSim query already filters, but memory must never record an
 * unfinished, cancelled or time-inconsistent activity as completed.
 */
export function validateLifeFact(fact) {
  if (!fact || typeof fact !== 'object') return { ok: false, reason: 'not_object' };
  if (!/^evt_[A-Za-z0-9_:-]{3,120}$/.test(String(fact.factId ?? ''))) return { ok: false, reason: 'bad_fact_id' };
  if (!Object.hasOwn(PUBLIC_FACT_TEXT, fact.factType)) return { ok: false, reason: 'unsupported_type' };
  if (fact.evidenceKind !== 'simulated_activity') return { ok: false, reason: 'bad_evidence_kind' };
  const t = fact.timeline ?? {};
  const order = fact.factType === 'outing_completed'
    ? [t.startedAt, t.arrivedAt, t.returnStartedAt, t.completedAt]
    : [t.startedAt, t.completedAt];
  const times = order.map(timeOf);
  if (times.some(x => !Number.isFinite(x))) return { ok: false, reason: 'incomplete_timeline' };
  for (let i = 1; i < times.length; i += 1) if (times[i] < times[i - 1]) return { ok: false, reason: 'timeline_out_of_order' };
  if (timeOf(fact.occurredAt) !== times[times.length - 1]) return { ok: false, reason: 'occurred_mismatch' };
  return { ok: true };
}

export function ownerFactText(fact) {
  const t = fact.timeline;
  const date = localDate(t.completedAt);
  const dest = cleanText(fact.destination?.name);
  const category = cleanText(fact.destination?.category, 30);
  const where = dest ? `${dest}${category && category !== 'city' ? `（${category}）` : ''}` : '目的地未记录';
  const parts = [];
  if (fact.factType === 'outing_completed') {
    parts.push(`【模拟生活·已完成】${date} 出门散步，去了${where}。`);
    parts.push(`伦敦时间 ${localClock(t.startedAt)} 出发，${localClock(t.arrivedAt)} 到达，${localClock(t.returnStartedAt)} 往回走，${localClock(t.completedAt)} 到家。`);
  } else {
    parts.push(`【模拟生活·已完成】${date} 跨城出行到${where}。`);
    parts.push(`伦敦时间 ${localClock(t.startedAt)} 出发，${localClock(t.completedAt)} 到达。`);
  }
  const obs = Array.isArray(fact.observations) ? fact.observations : [];
  if (obs.length) {
    const dates = obs.map(o => cleanText(o.captureDate, 10)).filter(Boolean);
    parts.push(`外部观测：看过 ${obs.length} 张历史街景参考${dates.length ? `（拍摄于 ${[...new Set(dates)].join('、')}，不是当天实景）` : '（不是当天实景）'}。`);
  }
  parts.push(fact.expenditures?.status === 'linked' && fact.expenditures.items?.length
    ? `模拟消费：${fact.expenditures.items.map(i => `${cleanText(i.label, 20)} ${Number(i.amount) || 0}`).join('、')}。`
    : '模拟消费：没有关联记录（未知，不是零）。');
  parts.push('这是模拟生活里的经历，不是现实中发生的事；当时的感受没有记录。');
  return parts.join('');
}

/** One completed fact → input for memory-card `addMemoryRecord`. Returns null when not ingestible. */
export function lifeFactToMemoryInput(fact, { ownerQQ = '' } = {}) {
  const owner = cleanOwner(ownerQQ);
  if (!owner || !validateLifeFact(fact).ok) return null;
  const dest = cleanText(fact.destination?.name, 40);
  const label = ACTIVITY_LABEL[fact.factType];
  return {
    source: LIFE_FACT_SOURCE,
    sourceId: `${LIFE_FACT_SOURCE}:${fact.factId}`,
    title: `${label}${dest ? `：${dest}` : ''}（${localDate(fact.timeline.completedAt)}）`,
    text: ownerFactText(fact),
    // Owner-only scope. isOwner stays false: the owner did not say this, Denia lived it.
    audience: 'owner',
    private: true,
    conversationKey: `private:${owner}`,
    scope: 'qq',
    platform: 'qq',
    speaker: '',
    manual: false,
    tags: ['lifesim', fact.factType, 'simulated', label, ...(dest ? [dest] : [])],
    createdAt: timeOf(fact.occurredAt),
    lastSeenAt: timeOf(fact.occurredAt),
    // Life facts are worth keeping clear longer than a raw chat line (default 8), below owner anchors.
    manualImportance: 55,
  };
}

/** Public projection: only the whitelisted sentence plus a coarse relative day. */
export function publicLifeFactView(fact, { nowMs = Date.now() } = {}) {
  if (!validateLifeFact(fact).ok) return null;
  const today = londonDate.format(new Date(nowMs));
  const yesterday = londonDate.format(new Date(nowMs - 86_400_000));
  const day = localDate(fact.occurredAt);
  const when = day === today ? '今天' : day === yesterday ? '昨天' : '前些天';
  return { factType: fact.factType, when, text: PUBLIC_FACT_TEXT[fact.factType] };
}

/**
 * Recall block for the current chat turn.
 * - owner private chat: concrete facts (destination, logical time, observations, spend status);
 * - other chat with `publicAuthorized === true` from the host's target policy: public sentences only;
 * - anything else: empty string (fail closed).
 */
export function formatLifeFactRecall(facts, { conversationKey = '', ownerQQ = '', publicAuthorized = false, nowMs = Date.now(), max = 3 } = {}) {
  const key = String(conversationKey ?? '').trim();
  const owner = cleanOwner(ownerQQ);
  const valid = (Array.isArray(facts) ? facts : []).filter(f => validateLifeFact(f).ok)
    .sort((a, b) => timeOf(b.occurredAt) - timeOf(a.occurredAt)).slice(0, Math.max(1, max));
  if (!valid.length || !/^(private|group):[1-9]\d*$/.test(key)) return '';
  if (owner && key === `private:${owner}`) {
    return ['[最近完成的模拟生活经历，可按事实回答主人；没有记录的细节就说不记得]',
      ...valid.map(f => `- ${ownerFactText(f)}`)].join('\n');
  }
  if (publicAuthorized !== true) return '';
  const lines = valid.map(f => publicLifeFactView(f, { nowMs })).filter(Boolean).map(v => `- ${v.when}${v.text}`);
  return lines.length ? ['[可以公开提起的近期生活（不含地点和时间细节）]', ...lines].join('\n') : '';
}

/** One-line owner status tail: concrete instead of "已有一次完成的模拟散步记录". */
export function ownerRecentLifeLine(fact) {
  if (!validateLifeFact(fact).ok) return '';
  const dest = cleanText(fact.destination?.name, 40);
  const t = fact.timeline;
  const what = fact.factType === 'outing_completed' ? '散步' : '跨城出行';
  return `最近一次完成的模拟${what}：${localDate(t.completedAt)} ${localClock(t.startedAt)}–${localClock(t.completedAt)}（伦敦时间）${dest ? `，去了${dest}` : ''}。`;
}
