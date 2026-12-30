export const STAGES = Object.freeze([
  { id: 'stranger', label: '陌生', min: 0 },
  { id: 'acquaintance', label: '认识', min: 20 },
  { id: 'familiar', label: '熟悉', min: 40 },
  { id: 'friend', label: '朋友', min: 60 },
  { id: 'close-friend', label: '亲近的朋友', min: 80 },
]);

const METRICS = Object.freeze(['familiarity', 'trust', 'comfort']);
const DAILY_CAPS = Object.freeze({ familiarity: 5, trust: 3, comfort: 3 });
const START = Object.freeze({ familiarity: 8, trust: 12, comfort: 50 });

const INTERACTIONS = Object.freeze({
  chat: { familiarity: 1 },
  shared: { familiarity: 2, trust: 1 },
  kind: { trust: 1, comfort: 1 },
  promise: { trust: 2 },
  boundary: { comfort: -2 },
  harass: { comfort: -3, trust: -1 },
  // 重复问候只维持存在感，不加分。
  'repeat-greeting': {},
});

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function dayKey(ms) {
  const d = new Date(Number(ms) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function stageFor(overall) {
  const score = clamp(num(overall), 0, 100);
  let stage = STAGES[0];
  for (const item of STAGES) if (score >= item.min) stage = item;
  return { id: stage.id, label: stage.label, min: stage.min };
}

/** 近期活跃只看最近联系时间与近 7 天互动次数；不参与「友谊是否还在」的判断。 */
export function activityFor(profile, at = Date.now()) {
  const last = num(profile?.lastSeenAt);
  if (!last) return 0;
  const days = Math.max(0, (Number(at) - last) / 86_400_000);
  const recency = clamp(100 - days * 8, 0, 100);
  const recent = clamp(num(profile?.recent7d) * 4, 0, 100);
  return Math.round((recency * 0.7) + (recent * 0.3));
}

export function overallFor(profile, at = Date.now()) {
  const familiarity = clamp(num(profile?.familiarity, START.familiarity), 0, 100);
  const trust = clamp(num(profile?.trust, START.trust), 0, 100);
  const comfort = clamp(num(profile?.comfort, START.comfort), 0, 100);
  const activity = activityFor(profile, at);
  return Math.round((familiarity * 0.35) + (trust * 0.30) + (comfort * 0.25) + (activity * 0.10));
}

export function createProfile(personId, { name = '', at = Date.now() } = {}) {
  const id = String(personId ?? '').trim().slice(0, 24);
  return {
    personId: id,
    name: String(name || '').trim().slice(0, 40),
    familiarity: START.familiarity,
    trust: START.trust,
    comfort: START.comfort,
    recent7d: 0,
    interactions: 0,
    sharedExperiences: 0,
    lastSeenAt: 0,
    firstSeenAt: 0,
    dayKey: dayKey(at),
    daily: { familiarity: 0, trust: 0, comfort: 0 },
    lastGreetingDay: '',
    greetingStreak: 0,
    updatedAt: at,
  };
}

function normalizeProfile(raw, personId) {
  const base = createProfile(personId || raw?.personId, { name: raw?.name });
  return {
    ...base,
    familiarity: clamp(num(raw?.familiarity, base.familiarity), 0, 100),
    trust: clamp(num(raw?.trust, base.trust), 0, 100),
    comfort: clamp(num(raw?.comfort, base.comfort), 0, 100),
    recent7d: clamp(num(raw?.recent7d), 0, 50),
    interactions: Math.max(0, num(raw?.interactions)),
    sharedExperiences: Math.max(0, num(raw?.sharedExperiences)),
    lastSeenAt: Math.max(0, num(raw?.lastSeenAt)),
    firstSeenAt: Math.max(0, num(raw?.firstSeenAt)),
    dayKey: String(raw?.dayKey || base.dayKey).slice(0, 10),
    daily: {
      familiarity: clamp(num(raw?.daily?.familiarity), -20, 20),
      trust: clamp(num(raw?.daily?.trust), -20, 20),
      comfort: clamp(num(raw?.daily?.comfort), -20, 20),
    },
    lastGreetingDay: String(raw?.lastGreetingDay || '').slice(0, 10),
    greetingStreak: Math.max(0, num(raw?.greetingStreak)),
    updatedAt: Math.max(0, num(raw?.updatedAt)),
  };
}

function rollDay(profile, at) {
  const today = dayKey(at);
  if (profile.dayKey !== today) {
    profile.dayKey = today;
    profile.daily = { familiarity: 0, trust: 0, comfort: 0 };
  }
}

/**
 * 应用一次互动。返回 { profile, applied, stage, overall }，applied 是实际生效的增量。
 * type: chat/shared/kind/promise/boundary/harass/repeat-greeting
 */
export function applyInteraction(profile, type, { at = Date.now(), greeting = false, weight = 1 } = {}) {
  const p = normalizeProfile(profile, profile?.personId);
  const t = Number(at) || Date.now();
  rollDay(p, t);
  const w = clamp(num(weight, 1), 0, 3);
  const key = String(type || 'chat');
  const delta = { ...(INTERACTIONS[key] || INTERACTIONS.chat) };

  // 同一天把同样的问候重复说很多遍：只记第一次，之后不加分。
  if (key === 'chat' && greeting) {
    const today = dayKey(t);
    if (p.lastGreetingDay === today) {
      p.greetingStreak += 1;
      if (p.greetingStreak >= 2) {
        p.lastSeenAt = t;
        p.recent7d = clamp(p.recent7d + 1, 0, 50);
        p.updatedAt = t;
        return { profile: p, applied: {}, stage: stageFor(overallFor(p, t)), overall: overallFor(p, t) };
      }
    } else {
      p.lastGreetingDay = today;
      p.greetingStreak = 1;
    }
  }

  const applied = {};
  for (const metric of METRICS) {
    let change = (delta[metric] || 0) * w;
    if (!change) continue;
    // 正向变化受单日上限约束；负向变化不受正向额度影响。
    if (change > 0) {
      const room = Math.max(0, DAILY_CAPS[metric] - Math.max(0, p.daily[metric]));
      change = Math.min(change, room);
    }
    if (!change) continue;
    p.daily[metric] += change;
    p[metric] = clamp(p[metric] + change, 0, 100);
    applied[metric] = Math.round(change * 10) / 10;
  }

  p.lastSeenAt = t;
  if (!p.firstSeenAt) p.firstSeenAt = t;
  p.interactions += 1;
  p.recent7d = clamp(p.recent7d + 1, 0, 50);
  if (key === 'shared') p.sharedExperiences += 1;
  p.updatedAt = t;
  const overall = overallFor(p, t);
  return { profile: p, applied, stage: stageFor(overall), overall };
}

/** 只让「近期活跃」随时间下降；熟悉/信任/舒适不会被清零。 */
export function applyPassiveDecay(profile, at = Date.now()) {
  const p = normalizeProfile(profile, profile?.personId);
  const t = Number(at) || Date.now();
  if (!p.lastSeenAt) return p;
  const days = (t - p.lastSeenAt) / 86_400_000;
  if (days >= 1) p.recent7d = clamp(Math.floor(p.recent7d * Math.pow(0.85, Math.min(30, days))), 0, 50);
  p.updatedAt = t;
  return p;
}

/** 给提示词的一行关系描述：只给阶段与分寸，不给数值。 */
export function buildAffinityLine(profile, { at = Date.now() } = {}) {
  const p = normalizeProfile(profile, profile?.personId);
  const overall = overallFor(p, at);
  const stage = stageFor(overall);
  const name = p.name ? `和「${p.name}」` : '和对方';
  const hints = {
    stranger: '还不熟，保持基本礼貌和分寸，不用刻意热络。',
    acquaintance: '见过几次，可以正常接话，别自来熟。',
    familiar: '算熟了，可以放松一点、偶尔开玩笑，但别越界。',
    friend: '是朋友，可以更直接、更能调侃，也可以主动接话。',
    'close-friend': '很熟，可以自然损一句、说自己的判断，但仍要尊重边界。',
  };
  return `【关系】${name}现在是「${stage.label}」阶段。${hints[stage.id] || ''}这不是恋爱关系，不要用恋人语气。`;
}
