export const MEMORY_BOOK_VERSION = 1;

export const CLARITY_WEIGHT = Object.freeze({
  vivid: 1, clear: 0.8, fuzzy: 0.45, trace: 0.2, forgotten: 0,
});

function timeOf(value, fallback = 0) {
  const t = Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? t : fallback;
}

function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }

function short(text, max = 90) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s;
}

function asArray(value) { return Array.isArray(value) ? value : []; }

/** 0–1 的记忆强度：重要性、情绪、清晰度、近因、被回想次数。只用于排序/截断。 */
export function memoryStrength(record, now = Date.now()) {
  if (!record || typeof record !== 'object') return 0;
  const created = timeOf(record.createdAt, now);
  const ageDays = Math.max(0, (now - created) / 86_400_000);
  const importance = clamp(Number(record.importance) || 0, 0, 100) / 100;
  const emotional = clamp(Number(record.emotional) || 0, 0, 24) / 24;
  const clarity = CLARITY_WEIGHT[record.clarity] ?? 0.5;
  const recall = clamp(Number(record.recallCount) || 0, 0, 10) / 10;
  // 半衰期 180 天；锚点（pinned / 初次相遇 / 主人首次）不会因为时间掉到 0。
  let recency = Math.exp(-ageDays / 180);
  if (record.pinned || record.firstMet) recency = Math.max(recency, 0.55);
  const strength = (0.30 * importance) + (0.20 * emotional) + (0.22 * clarity)
    + (0.20 * recency) + (0.08 * recall);
  // 锚点记忆（置顶/初次相遇）不因时间久、写得短就被压在底层。
  const finalStrength = (record.pinned || record.firstMet) ? Math.max(strength, 0.6) : strength;
  return Math.round(clamp(finalStrength, 0, 1) * 1000) / 1000;
}

/**
 * 可见性：私聊记录只给同一会话或主人；群记录只给同群或主人；
 * 无会话键的旧私有记录只给主人。共享/B站/桌宠且未标私有则公开。
 */
export function recordVisibleTo(record, { conversationKey = '', isOwner = false } = {}) {
  if (!record) return false;
  if (isOwner) return true;
  const key = String(conversationKey ?? '');
  if (record.private === true) {
    return Boolean(key) && Boolean(record.conversationKey) && String(record.conversationKey) === key;
  }
  if (record.groupId) {
    const gid = String(record.groupId);
    return Boolean(key) && (key === `group:${gid}` || key === gid
      || (record.conversationKey && String(record.conversationKey) === key));
  }
  if (record.conversationKey) return String(record.conversationKey) === key;
  // 没有任何会话绑定的普通记录按共享记忆处理；标了 private 的走上面的严格分支。
  return true;
}

function personKeyOf(record) {
  if (record.private) return record.conversationKey ? String(record.conversationKey) : 'private:unknown';
  if (record.groupId) return `group:${record.groupId}`;
  if (record.source === 'bili') return 'bili';
  if (record.source === 'pet' || record.scope === 'pet') return 'pet';
  return record.conversationKey || 'shared';
}

function personTitleOf(record) {
  if (record.groupName) return record.groupName;
  if (record.groupId) return `群 ${record.groupId}`;
  if (record.private) return record.speaker ? `与 ${record.speaker} 的私聊` : '私聊';
  if (record.source === 'bili') return 'B站';
  if (record.source === 'pet' || record.scope === 'pet') return '桌宠';
  return '零散记忆';
}

function entryOf(record) {
  return {
    id: String(record.id ?? ''),
    title: short(record.title || record.text, 80),
    kind: String(record.kind ?? 'event'),
    source: String(record.source ?? 'system'),
    speaker: short(record.speaker ?? '', 40),
    groupId: String(record.groupId ?? ''),
    groupName: short(record.groupName ?? '', 60),
    conversationKey: String(record.conversationKey ?? ''),
    private: record.private === true,
    scope: String(record.scope ?? 'qq'),
    tags: asArray(record.tags).map(String).slice(0, 6),
    importance: Number(record.importance) || 0,
    emotional: Number(record.emotional) || 0,
    clarity: record.clarity || 'clear',
    pinned: record.pinned === true,
    firstMet: record.firstMet === true,
    createdAt: record.createdAt || '',
    lastSeenAt: record.lastSeenAt || record.createdAt || '',
    personKey: personKeyOf(record),
    personTitle: personTitleOf(record),
  };
}

function coreOf(record, now) {
  return {
    ...entryOf(record),
    text: short(record.text, 120),
    strength: memoryStrength(record, now),
  };
}

function isCoreCandidate(record) {
  if (record.pinned || record.firstMet) return true;
  if (Number(record.importance) >= 70) return true;
  if (Number(record.emotional) >= 8 && Number(record.importance) >= 45) return true;
  return record.clarity === 'vivid' && Number(record.importance) >= 50;
}

function buildPeople(entries) {
  const map = new Map();
  for (const e of entries) {
    const key = e.personKey || 'shared';
    let p = map.get(key);
    if (!p) {
      p = {
        key, title: e.personTitle || key, count: 0, private: e.private,
        conversationKey: e.conversationKey, groupId: e.groupId,
        firstAt: e.createdAt, lastAt: e.createdAt,
      };
      map.set(key, p);
    }
    p.count += 1;
    if (timeOf(e.createdAt, 0) < timeOf(p.firstAt, Number.MAX_SAFE_INTEGER)) p.firstAt = e.createdAt;
    if (timeOf(e.createdAt, 0) > timeOf(p.lastAt, 0)) p.lastAt = e.createdAt;
  }
  return [...map.values()].sort((a, b) => timeOf(b.lastAt, 0) - timeOf(a.lastAt, 0));
}

function buildGroups(entries) {
  const map = new Map();
  for (const e of entries) {
    if (!e.groupId) continue;
    let g = map.get(e.groupId);
    if (!g) {
      g = { groupId: e.groupId, name: e.groupName || `群 ${e.groupId}`, count: 0, lastAt: e.createdAt };
      map.set(e.groupId, g);
    }
    g.count += 1;
    if (timeOf(e.createdAt, 0) > timeOf(g.lastAt, 0)) g.lastAt = e.createdAt;
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

function buildTopics(entries) {
  const map = new Map();
  for (const e of entries) {
    for (const tag of e.tags) {
      const key = String(tag).trim();
      if (!key) continue;
      let t = map.get(key);
      if (!t) { t = { tag: key, count: 0, lastAt: e.createdAt }; map.set(key, t); }
      t.count += 1;
      if (timeOf(e.createdAt, 0) > timeOf(t.lastAt, 0)) t.lastAt = e.createdAt;
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count).slice(0, 200);
}

function buildTimeline(entries) {
  const map = new Map();
  for (const e of entries) {
    const t = timeOf(e.createdAt, 0);
    if (!t) continue;
    const d = new Date(t);
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    map.set(month, (map.get(month) ?? 0) + 1);
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([month, count]) => ({ month, count }));
}

/** 纯函数：从记录数组构建 L2 索引（不返回正文，控制体积）。 */
export function buildMemoryIndex(records, { now = Date.now(), maxEntries = 20000 } = {}) {
  const list = asArray(records).filter((r) => r && typeof r === 'object');
  const entries = [];
  const core = [];
  let total = 0;
  for (const record of list) {
    total += 1;
    if (entries.length < maxEntries) entries.push(entryOf(record));
    if (isCoreCandidate(record)) {
      core.push(coreOf(record, now));
      if (core.length > 80) {
        core.sort((a, b) => b.strength - a.strength);
        core.length = 60;
      }
    }
  }
  core.sort((a, b) => {
    const rank = (x) => (x.firstMet ? 3 : 0) + (x.pinned ? 2 : 0) + x.strength;
    return rank(b) - rank(a);
  });
  return {
    version: MEMORY_BOOK_VERSION,
    builtAt: new Date(now).toISOString(),
    total,
    entries,
    core: core.slice(0, 40),
    people: buildPeople(entries),
    groups: buildGroups(entries),
    topics: buildTopics(entries),
    timeline: buildTimeline(entries),
  };
}

export function buildChapters(entries, { maxChapters = 60 } = {}) {
  const map = new Map();
  for (const e of asArray(entries)) {
    const key = e.personKey || 'shared';
    let chapter = map.get(key);
    if (!chapter) {
      chapter = {
        key, title: e.personTitle || key, kind: e.groupId ? 'group' : (e.private ? 'private' : 'source'),
        count: 0, firstAt: e.createdAt, lastAt: e.createdAt, private: e.private,
        conversationKey: e.conversationKey, groupId: e.groupId,
      };
      map.set(key, chapter);
    }
    chapter.count += 1;
    if (timeOf(e.createdAt, 0) < timeOf(chapter.firstAt, Number.MAX_SAFE_INTEGER)) chapter.firstAt = e.createdAt;
    if (timeOf(e.createdAt, 0) > timeOf(chapter.lastAt, 0)) chapter.lastAt = e.createdAt;
  }
  return [...map.values()]
    .sort((a, b) => timeOf(b.lastAt, 0) - timeOf(a.lastAt, 0))
    .slice(0, maxChapters);
}
