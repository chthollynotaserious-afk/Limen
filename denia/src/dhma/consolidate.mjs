/**
 * DHMA Phase 3 — nightly consolidation (pure code, no model calls, no API cost).
 *
 * What it does, in order:
 *   1. classify  — tag owner standing instructions as 'procedure', and self-disclosed facts as 'semantic'
 *                  once someone confirmed them (store.confirmById). Repetition is not confirmation.
 *   2. weigh     — recompute every live event's weight from information content, kind and age
 *                  (idempotent: weight is derived from the row each night, never decayed cumulatively).
 *   3. merge     — same actor + same text up to punctuation/spacing inside one scope → keep the
 *                  earliest, mark the rest status='merged' (text kept, meta.mergedInto points at it).
 *   4. archive   — old, near-zero-value chatter → status='archived' (kept on disk, out of retrieval).
 *   5. link      — rebuild the associative layer: 'context' (reply pairs) and 'entity' (shared rare
 *                  names / quoted terms / @mentions) links, same scope only.
 *
 * Principles kept from the DHMA spec: raw text is never rewritten or deleted here; disputed,
 * superseded, preference and decision-keyed rows are left alone; everything is scope-local.
 */

import { isOwnerSpeaking, isSelf, isSummary, stripForMeaning, subjectKey } from './provenance.mjs';

const DAY_MS = 24 * 3600 * 1000;
const DEFAULT_CONFIDENCE = 0.8; // what addEvent gives ordinary chat

export const CONSOLIDATION_DEFAULTS = Object.freeze({
  halfLifeDays: 60,        // age decay half-life for the decaying part of the weight
  floorShare: 0.35,        // share of the base weight that never decays (important things never vanish)
  archiveBelow: 0.12,      // weight under this AND older than archiveAfterDays → archived
  archiveAfterDays: 30,
  contextGapMs: 180_000,   // reply pair if consecutive messages are within 3 min
  entityWindowDays: 30,    // only link entity mentions that are this close in time
  entityMinDf: 2,
  entityMaxDf: 12,         // more frequent than this = too generic to associate on
  entityLinksPerEvent: 6,
  chunk: 500,              // rows per write transaction (keeps the bridge's 3 s busy_timeout safe)
});

const FILLER_RE = /^(?:哈|嗯|啊|哦|噢|喔|嘿|呃|唔|草|嗷|呜|欸|诶|哇|好|行|对|是|嘛|呢|吧|了|的|啦|ok|okk|6|笑死|收到|晚安|早安|早|在吗|在|好滴|好哒|谢谢|嘻|嘿嘿)+$/i;
// Standing instructions from the owner to Denia. Deliberately narrow: the owner's own plans
// ("下次我给你加个模块") and questions are not instructions.
const PROCEDURE_RES = [
  /(?<![还你])(?:记住|记得)(?!吗|嘛|么|了没|不)/,
  /(?:以后|下次|今后|往后|每次|下回)[^，。,.!！]{0,3}?(?:你|都|就|要|别|不要|不许|直接|记得|先|只)/,
  /(?:以后|下次|今后|往后|每次|下回)[^，。,.!！]{0,6}?(?:别|不要|不许|不准)/,
  /(?:别再|不要再|不许|不准|千万别|永远别|再也别|一定要)/,
];
const NOT_PROCEDURE_RE = /(?:吗|嘛|(?<![什怎那这多])么|呢$|[?？]|为什么|怎么|是不是|要不要|能不能|会不会|我[^，。]{0,3}(?:给你|帮你|会|再去|明天|一定要|不要再)|(?:以后|下次|下回)(?:给你|帮你|不(?!要|许|准))|咱们?[^，。]{0,3}(?:给你|会))/;
// Self-disclosed, durable facts about the speaker (no questions, no "我是说/我是想").
const SEMANTIC_RE = /(?:我叫|我的名字是|我(?:的)?生日(?:是|在)|我(?:今年)?\d{1,2}岁|我住在|我家在|我在.{1,6}(?:上学|上班|工作|读书)|我对.{1,8}过敏|我养了|我的工作是|我的专业是|我(?:最|特别|超|很|也)?(?:喜欢|讨厌|不喜欢|受不了)(?!你|她|他)|我是.{1,6}(?:厨|粉|党|学生|程序员))/;
const NOT_SEMANTIC_RE = /(?:主人|吗|嘛|(?<![什怎那这多])么|[?？]|我是说|我是想|我是为了|我的意思)/;
const ASCII_STOP = new Set(['http', 'https', 'www', 'com', 'cn', 'the', 'and', 'you', 'are', 'not', 'for', 'this', 'that', 'cq', 'image', 'face', 'file', 'url', 'jpg', 'png', 'gif', 'mp4', 'denia', 'qq', 'ok', 'okk', 'lol', 'emm', 'hhh', 'www']);

export function meaningfulLength(text) {
  return stripForMeaning(text).length;
}

export function isFiller(text) {
  const s = stripForMeaning(text);
  return s.length === 0 || (s.length <= 8 && FILLER_RE.test(s));
}

// Quoted or forwarded text is someone else's words inside this person's message.
const QUOTES_OTHERS_RE = /\[(?:引用|转发|合并转发|聊天记录)|^\s*(?:【转|>)|\[[^\]]{0,12}(?:卡片|分享|小程序)/;
// "「好友：…", "甲(222)：…", "好友说以后别…", but not "话说以后别…" or "温馨提醒：…". A bare "名字：…" is
// not here: owners address people that way too.
const RELAYS_OTHERS_RE = /^\s*(?:[「『“"【《](?!重要|注意|记住|提醒|规则|约定|要求|通知)[^」』”"】》：:]{1,20}[：:]|[^\s：:]{1,20}[（(]\d+[)）]\s*[：:]|(?!(?:话|就是|也就是|再|总的来|顺便|所以|温馨|特别|友情|郑重|重要|严肃|最后)(?:说|提醒|要求|表示))(?:[^，。！？!?：:\s你我咱]{1,10}\s?(?:说|提醒|要求|表示|转告)|群规则?)\s*[，,：:]?\s*[「“"]?(?:以后|今后|下次|每次|别|不许|不要|不准|禁止))/;

/** What a raw row reads like: 'procedure' | 'semantic' | null. Says nothing about whether it is true. Pure. */
export function classifyRow(row) {
  if (!row || isSelf(row) || isSummary(row) || (row.origin && row.origin !== 'message')) return null;
  // History backfill leaves a bare [引用消息] in front of the person's own words.
  const text = String(row.content ?? '').replace(/^\[引用消息\]\s*/, '');
  if (QUOTES_OTHERS_RE.test(text) || RELAYS_OTHERS_RE.test(text)) return null;
  const len = meaningfulLength(text);
  if (len < 6 || len > 200) return null;
  if (/[?？]\s*$/.test(text)) return null; // questions are not instructions or disclosures
  if (isOwnerSpeaking(row) && !NOT_PROCEDURE_RE.test(text) && PROCEDURE_RES.some((re) => re.test(text))) return 'procedure';
  if (len <= 60 && !NOT_SEMANTIC_RE.test(text) && SEMANTIC_RE.test(text)) return 'semantic';
  return null;
}

/** Base value of an event before ageing. Pure. */
export function baseWeight(row) {
  const text = String(row.content ?? '');
  if (isFiller(text)) return 0.1;
  const len = meaningfulLength(text);
  let w = len < 4 ? 0.25 : len < 8 ? 0.5 : len < 20 ? 0.8 : 1.0;
  if (row.event_kind === 'procedure') w += 0.4;
  else if (row.event_kind === 'semantic') w += 0.3;
  if (row.source === 'rotation-dhma') w = Math.min(w, 0.7); // small-model summaries are often noise
  if (row.scope === 'owner_private') w += 0.1;
  return Math.min(1.5, w);
}

export function computeWeight(row, nowMs, opts = CONSOLIDATION_DEFAULTS) {
  const base = baseWeight(row);
  const ageDays = Math.max(0, (nowMs - Number(row.ts_utc || 0)) / DAY_MS);
  const decay = Math.pow(0.5, ageDays / opts.halfLifeDays);
  const w = base * (opts.floorShare + (1 - opts.floorShare) * decay);
  return Math.round(w * 1000) / 1000;
}

/** Entities used for associative links: ASCII names, quoted terms, @mentions. Pure. */
export function extractEntities(text) {
  const s = String(text ?? '').replace(/\[CQ:[^\]]*\]/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  const out = new Set();
  for (const w of s.toLowerCase().match(/[a-z][a-z0-9_.-]{2,30}/g) || []) {
    const t = w.replace(/[.-]+$/, '');
    if (t.length >= 3 && !ASCII_STOP.has(t) && !/^(h+|w+|a+|e+m+)$/.test(t)) out.add(`w:${t}`);
  }
  for (const m of s.matchAll(/[「『“"《【]([^」』”"》】\n]{2,20})[」』”"》】]/g)) out.add(`q:${m[1].trim().toLowerCase()}`);
  for (const m of s.matchAll(/@([^\s@:：,，]{2,16})/g)) out.add(`@:${m[1].toLowerCase()}`);
  return Array.from(out);
}

function parseMeta(raw) {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// The standalone owner graph is rebuilt atomically inside the outer transaction.
function chunked(db, items, size, fn) {
  for (const item of items) fn(item);
}

/**
 * Run one consolidation pass on an open DHMAStore (or anything with `.db` = DatabaseSync).
 * dryRun: compute and report, write nothing.
 */
function runOwnerPass(store, { nowMs = Date.now(), dryRun = false, options = {} } = {}) {
  const opts = { ...CONSOLIDATION_DEFAULTS, ...options };
  const db = store.db;
  const started = Date.now();
  const stats = { nowMs, dryRun, scanned: 0, classified: { procedure: 0, semantic: 0 }, unconfirmed: 0, reweighted: 0, merged: 0, archived: 0, links: { context: 0, entity: 0 } };

  // Only plain episodic rows are touched; versioned / preference / disputed rows keep their state.
  const rows = db.prepare(`
    SELECT id, ts_utc, actor, scope, content, weight, status, source, event_kind, decision_key, meta_json,
           confidence, platform, speaker_id, speaker_role, origin
    FROM events
    WHERE scope = 'owner_private' AND status IN ('current', 'active', 'archived')
      AND decision_key IS NULL
      AND event_kind IN ('fact', 'semantic', 'procedure')
    ORDER BY scope, ts_utc, rowid
  `).all().filter((r) => !(typeof store.isHiddenRow === 'function' && store.isHiddenRow(r))); // M4: skip sealed/forgotten rows
  stats.scanned = rows.length;

  // 1 + 2: classify and weigh.
  const updates = [];
  for (const row of rows) {
    const confirmed = Boolean(parseMeta(row.meta_json).confirmed);
    // Tags given by earlier versions stay as they are: this pass must not rewrite old memories in bulk.
    // Rows with recorded provenance (role or origin) are held to the new rule.
    let kind = row.event_kind;
    if ((row.speaker_role || row.origin) && ((kind === 'semantic' && !confirmed) || (kind === 'procedure' && !isOwnerSpeaking(row)))) kind = 'fact';
    if (kind === 'fact') {
      const c = classifyRow(row);
      if (c === 'semantic' && !confirmed) stats.unconfirmed += 1;
      else if (c) { kind = c; stats.classified[c] += 1; }
    }
    let w = computeWeight({ ...row, event_kind: kind }, nowMs, opts);
    // Stored as less certain than ordinary chat: a nightly pass may lower its weight, not raise it.
    if (!confirmed && Number(row.confidence) < DEFAULT_CONFIDENCE) w = Math.min(w, Number(row.weight));
    if (kind !== row.event_kind || Math.abs(w - Number(row.weight)) > 0.0005) {
      updates.push({ id: row.id, kind, w });
      row.event_kind = kind;
      row.weight = w;
    }
  }
  stats.reweighted = updates.length;
  if (!dryRun) {
    const st = db.prepare("UPDATE events SET event_kind = ?, weight = ? WHERE id = ? AND status IN ('current', 'active', 'archived')");
    chunked(db, updates, opts.chunk, (u) => st.run(u.kind, u.w, u.id));
  }

  // 3: near-duplicate merge (same scope + actor + normalised text, meaningful text only).
  const merges = [];
  const firstByKey = new Map();
  for (const row of rows) {
    if (row.status !== 'current' && row.status !== 'active') continue;
    const norm = stripForMeaning(row.content);
    if (norm.length < 6 || parseMeta(row.meta_json).confirmed) continue; // a confirmation is not merged away
    const key = `${row.scope}\u0001${subjectKey(row)}\u0001${norm}`;
    const canon = firstByKey.get(key);
    if (!canon) { firstByKey.set(key, row); continue; }
    merges.push({ row, canon });
    row.status = 'merged';
  }
  stats.merged = merges.length;
  if (!dryRun) {
    const st = db.prepare("UPDATE events SET status = 'merged', meta_json = ? WHERE id = ? AND status IN ('current', 'active')");
    const move = db.prepare('UPDATE event_messages SET event_id = ? WHERE event_id = ?'); // evidence follows the kept row
    const seen = db.prepare('UPDATE events SET last_seen_at = MAX(last_seen_at, ?) WHERE id = ?');
    chunked(db, merges, opts.chunk, ({ row, canon }) => {
      const meta = parseMeta(row.meta_json);
      meta.mergedInto = canon.id;
      meta.mergedAt = nowMs;
      if (st.run(JSON.stringify(meta), row.id).changes > 0) move.run(canon.id, row.id);
      seen.run(Number(row.ts_utc), canon.id);
    });
  }

  // 4: archive near-worthless old rows (reversible: set status back to 'current').
  const archives = rows.filter((r) => (r.status === 'current' || r.status === 'active')
    && r.event_kind === 'fact'
    && Number(r.weight) < opts.archiveBelow
    && (nowMs - Number(r.ts_utc)) > opts.archiveAfterDays * DAY_MS);
  stats.archived = archives.length;
  if (!dryRun) {
    const st = db.prepare("UPDATE events SET status = 'archived', meta_json = ? WHERE id = ? AND status IN ('current', 'active')");
    chunked(db, archives, opts.chunk, (r) => {
      const meta = parseMeta(r.meta_json);
      meta.archivedAt = nowMs;
      st.run(JSON.stringify(meta), r.id);
      r.status = 'archived';
    });
  }

  // 5: rebuild links from live rows.
  const live = rows.filter((r) => r.status === 'current' || r.status === 'active');
  const linkRows = [];
  // 5a context: consecutive messages in one scope, different speakers, close in time.
  // In groups only pairs that involve Denia (her exchanges), since unrelated chatter interleaves.
  for (let i = 1; i < live.length; i++) {
    const a = live[i - 1];
    const b = live[i];
    if (a.scope !== b.scope || subjectKey(a) === subjectKey(b)) continue;
    if (Number(b.ts_utc) - Number(a.ts_utc) > opts.contextGapMs) continue;
    if (a.scope.startsWith('group:') && !isSelf(a) && !isSelf(b)) continue;
    linkRows.push([a.id, b.id, 'context', 1.0]);
  }
  stats.links.context = linkRows.length;
  // 5b entity: rare shared entities within a scope and time window.
  const byScopeEntity = new Map();
  for (const r of live) {
    for (const ent of extractEntities(r.content)) {
      const k = `${r.scope}\u0001${ent}`;
      let arr = byScopeEntity.get(k);
      if (!arr) { arr = []; byScopeEntity.set(k, arr); }
      arr.push(r);
    }
  }
  const perEvent = new Map();
  const bump = (id) => { const n = (perEvent.get(id) || 0) + 1; perEvent.set(id, n); return n; };
  const windowMs = opts.entityWindowDays * DAY_MS;
  for (const arr of byScopeEntity.values()) {
    if (arr.length < opts.entityMinDf || arr.length > opts.entityMaxDf) continue;
    const strength = Math.round((1 / Math.log2(arr.length + 1)) * 1000) / 1000;
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const a = arr[i];
        const b = arr[j];
        if (Math.abs(Number(b.ts_utc) - Number(a.ts_utc)) > windowMs) continue;
        if ((perEvent.get(a.id) || 0) >= opts.entityLinksPerEvent || (perEvent.get(b.id) || 0) >= opts.entityLinksPerEvent) continue;
        bump(a.id); bump(b.id);
        linkRows.push([a.id, b.id, 'entity', strength]);
        stats.links.entity += 1;
      }
    }
  }
  if (!dryRun) {
    db.exec(`DELETE FROM links WHERE kind IN ('context','entity')
      AND src IN (SELECT id FROM events WHERE scope='owner_private')
      AND dst IN (SELECT id FROM events WHERE scope='owner_private')`);
    const st = db.prepare('INSERT OR REPLACE INTO links (src, dst, kind, strength, created_at) VALUES (?, ?, ?, ?, ?)');
    chunked(db, linkRows, opts.chunk * 4, (l) => st.run(l[0], l[1], l[2], l[3], nowMs));
  }

  stats.ms = Date.now() - started;
  if (!dryRun) {
    db.prepare('INSERT OR REPLACE INTO dhma_kv (k, v) VALUES (?, ?)').run('ownerConsolidation', JSON.stringify(stats));
  }
  return stats;
}

export function consolidateOwner(store, options) {
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const stats = runOwnerPass(store, options);
    store.db.exec('COMMIT');
    return stats;
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
