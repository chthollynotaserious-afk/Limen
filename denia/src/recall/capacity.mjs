// M4b: layered capacity accounting and nightly maintenance.
// The four layers are:
//   recallable  - things she can bring up on her own (events, facts, own experiences)
//   raw         - original messages still retrievable outside the sealed zone
//   index       - search index entries (tokens / directory rows)
//   sealed      - sealed/forgotten original messages plus compact impressions
// Counters live in SQLite and are updated incrementally by triggers / ingest
// hooks. usage() only reads the counters, never rescans the history file.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSealed, readSealedSnapshot } from './sealed.mjs';
import { isProtectedEvent } from './fade.mjs';
import { createOpenItems } from './open-items.mjs';
import { createMessageHistory } from '../message-history.js';

export const MB = 1024 * 1024;
export const GB = 1024 * MB;
export const CAPACITY_DEFAULTS = Object.freeze({
  recallable: 128 * MB,
  raw: Math.round(5.4 * GB),
  index: Math.round(6.5 * GB),
  sealed: 4 * GB,
  impressions: 256 * MB,
  total: 16 * GB,
  dailyNewBytes: 15 * 1024,
  rawTriggerRatio: 0.8,
  rawTargetRatio: 0.75,
});

const TOTALS_TABLE = 'capacity_totals';
const META_RAW_BYTES = 'capacity_raw_total_bytes';
const META_SEALED_BYTES = 'capacity_sealed_bytes';
const META_IMPRESSION_BYTES = 'capacity_impression_bytes';
const META_FULL = 'capacity_full';
const META_FULL_REASON = 'capacity_full_reason';
const META_PENDING_SEAL = 'capacity_pending_seal';
const META_INITIALIZED = 'capacity_initialized';
const META_LAST_MAINTENANCE = 'capacity_last_maintenance';

const HISTORY_READERS = new Map();
function historyReaderFor(file) {
  if (!file) return null;
  let reader = HISTORY_READERS.get(file);
  if (reader) return reader;
  try {
    reader = createMessageHistory({ file, log: () => {} });
    HISTORY_READERS.set(file, reader);
    if (HISTORY_READERS.size > 8) {
      const first = HISTORY_READERS.keys().next().value;
      if (first !== undefined && first !== file) HISTORY_READERS.delete(first);
    }
    return reader;
  } catch {
    return null;
  }
}

function safeLog(log, line) {
  try {
    if (typeof log === 'function') log(line);
  } catch {}
}

function readMetaRaw(db, key) {
  try {
    return db.prepare('SELECT value FROM meta WHERE key = ?').get(String(key))?.value ?? null;
  } catch {
    return null;
  }
}

function writeMetaRaw(db, key, value) {
  try {
    db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(String(key), String(value));
    return true;
  } catch {
    return false;
  }
}

function hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => String(row.name) === column);
  } catch {
    return false;
  }
}

function ensureColumn(db, table, column, definition) {
  if (!hasColumn(db, table, column)) {
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`); } catch {}
  }
}

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(String(name)));
  } catch {
    return false;
  }
}

function textBytesSql(expr) {
  return `COALESCE(length(CAST(${expr} AS BLOB)), 0)`;
}

function rawPrefixBytes(historyFile, offset) {
  const limit = Math.max(0, Number(offset) || 0);
  if (!historyFile || limit <= 0) return 0;
  let fd = -1;
  try {
    if (!fs.existsSync(historyFile)) return 0;
    const size = fs.statSync(historyFile).size;
    const want = Math.min(limit, size);
    if (want <= 0) return 0;
    const buf = Buffer.allocUnsafe(want);
    fd = fs.openSync(historyFile, 'r');
    let got = 0;
    while (got < want) {
      const n = fs.readSync(fd, buf, got, want - got, got);
      if (n <= 0) break;
      got += n;
    }
    if (got <= 0) return 0;
    const text = buf.subarray(0, got).toString('utf8');
    let total = 0;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed);
        const raw = String(rec?.text ?? rec?.plain ?? rec?.content ?? '').trim();
        if (raw) total += Buffer.byteLength(raw, 'utf8');
      } catch {}
    }
    return total;
  } catch {
    return 0;
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch {} }
  }
}

const TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS cap_profile_ai AFTER INSERT ON profile_facts BEGIN
  UPDATE ${TOTALS_TABLE} SET bytes = bytes + CASE
    WHEN NEW.superseded_at IS NULL
    THEN ${textBytesSql('NEW.gist')} + ${textBytesSql('NEW.details_json')} ELSE 0 END
  WHERE name = 'recallable';
END;
CREATE TRIGGER IF NOT EXISTS cap_profile_au AFTER UPDATE ON profile_facts BEGIN
  UPDATE ${TOTALS_TABLE} SET bytes = MAX(0, bytes
    - CASE WHEN OLD.superseded_at IS NULL
      THEN ${textBytesSql('OLD.gist')} + ${textBytesSql('OLD.details_json')} ELSE 0 END
    + CASE WHEN NEW.superseded_at IS NULL
      THEN ${textBytesSql('NEW.gist')} + ${textBytesSql('NEW.details_json')} ELSE 0 END)
  WHERE name = 'recallable';
END;
CREATE TRIGGER IF NOT EXISTS cap_profile_ad AFTER DELETE ON profile_facts BEGIN
  UPDATE ${TOTALS_TABLE} SET bytes = MAX(0, bytes
    - CASE WHEN OLD.superseded_at IS NULL
      THEN ${textBytesSql('OLD.gist')} + ${textBytesSql('OLD.details_json')} ELSE 0 END)
  WHERE name = 'recallable';
END;
CREATE TRIGGER IF NOT EXISTS cap_self_ai AFTER INSERT ON self_experiences BEGIN
  UPDATE ${TOTALS_TABLE} SET bytes = bytes + CASE
    WHEN COALESCE(NEW.reminder_only,0) = 0 THEN ${textBytesSql('NEW.gist')} ELSE 0 END
  WHERE name = 'recallable';
END;
CREATE TRIGGER IF NOT EXISTS cap_self_au AFTER UPDATE ON self_experiences BEGIN
  UPDATE ${TOTALS_TABLE} SET bytes = MAX(0, bytes
    - CASE WHEN COALESCE(OLD.reminder_only,0) = 0 THEN ${textBytesSql('OLD.gist')} ELSE 0 END
    + CASE WHEN COALESCE(NEW.reminder_only,0) = 0 THEN ${textBytesSql('NEW.gist')} ELSE 0 END)
  WHERE name = 'recallable';
END;
CREATE TRIGGER IF NOT EXISTS cap_self_ad AFTER DELETE ON self_experiences BEGIN
  UPDATE ${TOTALS_TABLE} SET bytes = MAX(0, bytes
    - CASE WHEN COALESCE(OLD.reminder_only,0) = 0 THEN ${textBytesSql('OLD.gist')} ELSE 0 END)
  WHERE name = 'recallable';
END;
`;

export function ensureCapacitySchema(db, opts = {}) {
  if (!db || typeof db.exec !== 'function') return false;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${TOTALS_TABLE} (
        name TEXT PRIMARY KEY,
        bytes INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
    `);
    const insert = db.prepare(`INSERT OR IGNORE INTO ${TOTALS_TABLE}(name, bytes) VALUES (?, 0)`);
    for (const name of ['recallable', 'raw', 'index']) insert.run(name);
    ensureColumn(db, 'events', 'reminder_only', 'INTEGER NOT NULL DEFAULT 0');
    if (tableExists(db, 'self_experiences')) {
      ensureColumn(db, 'self_experiences', 'reminder_only', 'INTEGER NOT NULL DEFAULT 0');
    }
    if (tableExists(db, 'profile_facts') && tableExists(db, 'self_experiences') && tableExists(db, 'events')) {
      if (String(readMetaRaw(db, META_INITIALIZED) ?? '') !== '1') {
        let recallable = 0;
        try {
          recallable += Number(db.prepare(
            `SELECT COALESCE(SUM(${textBytesSql('gist')}), 0) AS b FROM events
              WHERE status IN ('active','current','corrected') AND COALESCE(reminder_only,0) = 0`
          ).get()?.b) || 0;
          recallable += Number(db.prepare(
            `SELECT COALESCE(SUM(${textBytesSql('gist')} + ${textBytesSql('details_json')}), 0) AS b
               FROM profile_facts WHERE superseded_at IS NULL`
          ).get()?.b) || 0;
          recallable += Number(db.prepare(
            `SELECT COALESCE(SUM(${textBytesSql('gist')}), 0) AS b FROM self_experiences
              WHERE COALESCE(reminder_only,0) = 0`
          ).get()?.b) || 0;
        } catch {}
        let index = 0;
        try {
          index += Number(db.prepare(
            `SELECT COALESCE(SUM(${textBytesSql('token')} + ${textBytesSql('event_id')} + ${textBytesSql('conversation_key')}), 0) AS b
               FROM event_tokens`
          ).get()?.b) || 0;
          index += Number(db.prepare(
            `SELECT COALESCE(SUM(${textBytesSql('token')}), 0) AS b FROM token_df`
          ).get()?.b) || 0;
        } catch {}
        let raw = 0;
        try {
          const rawOffset = Number(readMetaRaw(db, 'raw_offset')) || 0;
          const historyFile = String(opts.historyFile || opts.history || '');
          raw = rawPrefixBytes(historyFile, rawOffset);
        } catch {}
        const set = db.prepare(`INSERT OR REPLACE INTO ${TOTALS_TABLE}(name, bytes) VALUES (?, ?)`);
        set.run('recallable', Math.max(0, recallable));
        set.run('index', Math.max(0, index));
        set.run('raw', Math.max(0, raw));
        writeMetaRaw(db, META_INITIALIZED, '1');
      }
      // Index and event totals are updated in batches by store hooks; drop
      // per-row triggers from earlier candidate databases.
      db.exec(`DROP TRIGGER IF EXISTS cap_tokens_ai; DROP TRIGGER IF EXISTS cap_tokens_ad;
        DROP TRIGGER IF EXISTS cap_df_ai; DROP TRIGGER IF EXISTS cap_df_ad;
        DROP TRIGGER IF EXISTS cap_events_ai; DROP TRIGGER IF EXISTS cap_events_au;
        DROP TRIGGER IF EXISTS cap_events_ad;`);
      db.exec(TRIGGERS_SQL);
    }
    return true;
  } catch {
    return false;
  }
}

export function resetCapacityIndex(db) {
  try {
    db.prepare(`UPDATE ${TOTALS_TABLE} SET bytes = 0 WHERE name = 'index'`).run();
  } catch {}
}

export function addCapacityIndexBytes(db, bytes) {
  const delta = Math.max(0, Math.round(Number(bytes) || 0));
  if (!delta) return;
  try {
    db.prepare(`UPDATE ${TOTALS_TABLE} SET bytes = bytes + ? WHERE name = 'index'`).run(delta);
  } catch {}
}

export function addCapacityBytes(db, name, delta) {
  const d = Math.round(Number(delta) || 0);
  if (!d) return;
  try {
    db.prepare(`UPDATE ${TOTALS_TABLE} SET bytes = MAX(0, bytes + ?) WHERE name = ?`).run(d, String(name));
  } catch {}
}

export function eventContribution(row) {
  if (!row) return 0;
  const status = String(row.status || 'active');
  if (!['active', 'current', 'corrected'].includes(status)) return 0;
  if (Number(row.reminder_only) > 0) return 0;
  return Buffer.byteLength(String(row.gist ?? ''), 'utf8');
}

export function setEventStatusWithCapacity(db, eventId, newStatus, { replacedBy = null } = {}) {
  if (!db) return 0;
  try {
    const id = String(eventId);
    const row = db.prepare('SELECT id, status, gist, reminder_only FROM events WHERE id = ?').get(id);
    if (!row) return 0;
    const oldBytes = eventContribution(row);
    const newBytes = eventContribution({ ...row, status: String(newStatus) });
    let changes = 0;
    if (replacedBy != null) {
      changes = Number(db.prepare("UPDATE events SET status = ?, replaced_by = ? WHERE id = ?").run(String(newStatus), String(replacedBy), id)?.changes) || 0;
    } else {
      changes = Number(db.prepare('UPDATE events SET status = ? WHERE id = ?').run(String(newStatus), id)?.changes) || 0;
    }
    if (oldBytes !== newBytes) addCapacityBytes(db, 'recallable', newBytes - oldBytes);
    return changes;
  } catch {
    return 0;
  }
}

export function resetCapacityTotalsForReset(db) {
  try {
    db.prepare(`UPDATE ${TOTALS_TABLE} SET bytes = 0 WHERE name IN ('recallable','index','raw')`).run();
    writeMetaRaw(db, META_RAW_BYTES, '0');
  } catch {}
}

export function resetCapacityRaw(db) {
  try {
    db.prepare(`UPDATE ${TOTALS_TABLE} SET bytes = 0 WHERE name = 'raw'`).run();
    writeMetaRaw(db, META_RAW_BYTES, '0');
  } catch {}
}

export function addCapacityRawBytes(db, bytes) {
  const delta = Math.max(0, Math.round(Number(bytes) || 0));
  if (!delta) return;
  try {
    db.prepare(`UPDATE ${TOTALS_TABLE} SET bytes = bytes + ? WHERE name = 'raw'`).run(delta);
    const current = Number(db.prepare(`SELECT bytes FROM ${TOTALS_TABLE} WHERE name = 'raw'`).get()?.bytes) || 0;
    writeMetaRaw(db, META_RAW_BYTES, String(current));
  } catch {}
}

function parseBytesOption(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  if (typeof value === 'string') {
    const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*(b|kb|mb|gb|kib|mib|gib)?\s*$/i.exec(value);
    if (!m) return null;
    const n = Number(m[1]);
    const unit = String(m[2] || 'b').toLowerCase();
    const mul = unit === 'kb' ? 1000 : unit === 'mb' ? 1000 * 1000 : unit === 'gb' ? 1000 * 1000 * 1000
      : unit === 'kib' ? 1024 : unit === 'mib' ? MB : unit === 'gib' ? GB : 1;
    return Math.floor(n * mul);
  }
  return null;
}

function normalizeCapacityOptions(opts = {}) {
  const parts = [
    opts.caps, opts.cap, opts.capacities, opts.limits, opts.capacity, opts.budget,
    opts.thresholds?.caps, opts.capacity?.caps, opts.options?.caps,
  ].filter((x) => x && typeof x === 'object');
  const pick = (...names) => {
    for (const part of parts) {
      for (const key of names) {
        const value = parseBytesOption(part?.[key]);
        if (value != null) return value;
      }
    }
    for (const key of names) {
      const value = parseBytesOption(opts?.[key]);
      if (value != null) return value;
    }
    return null;
  };
  const caps = {
    recallable: pick('recallable', 'recallableBytes', 'remembered', 'recallableCap', 'maxRecallableBytes') ?? CAPACITY_DEFAULTS.recallable,
    raw: pick('raw', 'retrievable', 'original', 'rawBytes', 'rawCap', 'retrievableBytes', 'maxRawBytes', 'maxRetrievableBytes') ?? CAPACITY_DEFAULTS.raw,
    index: pick('index', 'catalog', 'searchIndex', 'indexBytes', 'indexCap', 'directory', 'catalogBytes', 'maxIndexBytes') ?? CAPACITY_DEFAULTS.index,
    sealed: pick('sealed', 'sealedZone', 'forgotten', 'sealedBytes', 'sealedCap', 'forgottenBytes', 'maxSealedBytes') ?? CAPACITY_DEFAULTS.sealed,
    impressions: pick('impressions', 'impression', 'impressionsBytes', 'impressionBytes', 'impressionCap', 'maxImpressionBytes') ?? CAPACITY_DEFAULTS.impressions,
    total: pick('total', 'totalBytes', 'totalCap', 'maxTotalBytes') ?? CAPACITY_DEFAULTS.total,
  };
  const numberOption = (...names) => {
    for (const key of names) {
      const value = parseBytesOption(opts?.[key]);
      if (value != null) return value;
      const nested = opts?.thresholds?.[key];
      const n = parseBytesOption(nested);
      if (n != null) return n;
    }
    return null;
  };
  const dailyNewBytes = numberOption('dailyNewBytes', 'dailyNewLimitBytes', 'dailyNewLimit', 'dailyBytes', 'dailyLimit', 'dailyAddBytes', 'dailyNewCapBytes', 'newPerDayBytes')
    ?? CAPACITY_DEFAULTS.dailyNewBytes;
  const ratioOption = (fallback, ...names) => {
    for (const key of names) {
      const raw = opts?.[key] ?? opts?.thresholds?.[key];
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n > 1 ? n / 100 : n;
    }
    return fallback;
  };
  const rawTriggerRatio = ratioOption(CAPACITY_DEFAULTS.rawTriggerRatio, 'rawTriggerRatio', 'rawHighRatio', 'rawTrigger');
  const rawTargetRatio = ratioOption(CAPACITY_DEFAULTS.rawTargetRatio, 'rawTargetRatio', 'rawLowRatio', 'rawTarget');
  return {
    caps,
    dailyNewBytes: Math.max(0, Math.floor(dailyNewBytes)),
    rawTriggerRatio,
    rawTargetRatio: Math.min(rawTriggerRatio, rawTargetRatio),
  };
}

function layerOf(used, cap) {
  const u = Math.max(0, Math.round(used));
  const c = Math.max(0, Math.round(cap));
  return {
    used: u,
    cap: c,
    usedBytes: u,
    capBytes: c,
    limit: c,
    percent: c > 0 ? u / c : (u > 0 ? 1 : 0),
    full: u >= c,
  };
}

function parseJsonArray(value) {
  try {
    const arr = JSON.parse(String(value ?? '[]'));
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

function addDays(ms, days) {
  return Number(ms) + days * 24 * 60 * 60 * 1000;
}

function localDateParts(ms, timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: String(timeZone || 'Europe/London'),
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    const parts = {};
    for (const p of fmt.formatToParts(new Date(Number(ms)))) if (p.type !== 'literal') parts[p.type] = Number(p.value);
    return parts;
  } catch {
    const d = new Date(Number(ms));
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds() };
  }
}

function localMidnight(ms, timeZone, dayOffset = 0) {
  const p = localDateParts(ms, timeZone);
  const targetUtc = Date.UTC(p.year, p.month - 1, p.day + dayOffset, 0, 0, 0);
  let guess = targetUtc;
  for (let i = 0; i < 3; i += 1) {
    const local = localDateParts(guess, timeZone);
    const localAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
    const diff = localAsUtc - guess;
    guess = targetUtc - diff;
  }
  return guess;
}

function eventFromRow(row) {
  return {
    id: String(row.id),
    conversation_key: String(row.conversation_key || row.key || ''),
    first_at: Number(row.first_at) || 0,
    last_at: Number(row.last_at) || 0,
    gist: String(row.gist ?? row.summary ?? ''),
    summary: String(row.gist ?? row.summary ?? ''),
    kind: String(row.kind || 'event'),
    status: String(row.status || 'active'),
    speaker: String(row.speaker || 'unknown'),
    speaker_id: String(row.speaker_id || ''),
    pinned: Number(row.pinned) || 0,
    origin: String(row.origin || 'message'),
    open_candidate: Number(row.open_candidate) || 0,
    summary_message_id: row.summary_message_id != null ? String(row.summary_message_id) : '',
    reminder_only: Number(row.reminder_only) || 0,
  };
}

function mentionsForEvent(db, eventId) {
  try {
    return db.prepare(
      'SELECT message_id, conversation_key, at, speaker, local_date FROM mentions WHERE event_id = ? ORDER BY at ASC, message_id ASC'
    ).all(String(eventId));
  } catch {
    return [];
  }
}

function activeFactSourceIds(db) {
  const out = new Set();
  try {
    const rows = db.prepare('SELECT source_ids_json FROM profile_facts WHERE superseded_at IS NULL').all();
    for (const row of rows) {
      for (const id of parseJsonArray(row.source_ids_json)) if (id) out.add(String(id));
    }
  } catch {}
  return out;
}

function eventProtected(db, event, ctx, cache = {}) {
  const markInfo = ctx.markInfo || { eventIds: new Set(), messageIds: new Set() };
  const sids = ctx.sourceIds || new Set();
  const needsMentions = (markInfo.messageIds.size > 0) || (sids.size > 0) || (Number(event.open_candidate) === 1);
  const mentions = cache.mentions || (needsMentions ? mentionsForEvent(db, event.id) : []);
  if (markInfo.eventIds.has(String(event.id))) return true;
  if (event.summary_message_id && markInfo.messageIds.has(`${event.conversation_key}\u0000${String(event.summary_message_id)}`)) return true;
  if (needsMentions && mentions.some((m) => markInfo.messageIds.has(`${event.conversation_key}\u0000${String(m.message_id || '')}`))) return true;
  try {
    // Marks were preloaded into markInfo, so avoid a per-event SQL lookup.
    if (isProtectedEvent(event, { mentions, store: null, now: ctx.now })) return true;
  } catch {}
  if (sids.size) {
    if (event.summary_message_id && sids.has(String(event.summary_message_id))) return true;
    if (event.id && sids.has(String(event.id))) return true;
    if (mentions.some((m) => sids.has(String(m.message_id || '')))) return true;
  }
  if (Number(event.open_candidate) === 1) {
    const key = String(event.conversation_key || '');
    if (!ctx.openItemsByKey.has(key)) {
      let ids = new Set();
      try {
        const oi = createOpenItems({
          store: ctx.storeLike,
          dbPath: ctx.dbPath,
          stateDir: ctx.stateDir,
          historyFile: ctx.historyFile,
          ownerQQ: ctx.ownerQQ,
          timeZone: ctx.timeZone,
          log: () => {},
        });
        const list = typeof oi.unfinishedSourceIds === 'function' ? oi.unfinishedSourceIds({ key, now: ctx.now }) : [];
        ids = new Set((list || []).map(String));
      } catch {}
      ctx.openItemsByKey.set(key, ids);
    }
    const unfinished = ctx.openItemsByKey.get(key) || new Set();
    if (event.summary_message_id && unfinished.has(String(event.summary_message_id))) return true;
    if (mentions.some((m) => unfinished.has(String(m.message_id || '')))) return true;
  }
  return false;
}

function eventRawBytes(db, event, historyFile) {
  const mentions = mentionsForEvent(db, event.id);
  const ids = [...new Set(mentions.map((m) => String(m.message_id || '')).filter(Boolean))];
  if (!ids.length) {
    const sid = String(event.summary_message_id || '');
    if (sid) ids.push(sid);
  }
  if (!ids.length) return Buffer.byteLength(String(event.gist || ''), 'utf8');
  const reader = historyFile ? historyReaderFor(historyFile) : null;
  const texts = new Map();
  if (reader && typeof reader.lookupByMessageIds === 'function') {
    try {
      const rows = reader.lookupByMessageIds(ids, { conversationKey: event.conversation_key });
      for (const rec of rows || []) {
        const mid = String(rec?.messageId ?? rec?.message_id ?? '').trim();
        if (mid) texts.set(mid, String(rec?.text ?? '').trim());
      }
    } catch {}
  }
  let total = 0;
  for (const id of ids) {
    const text = texts.has(id) ? texts.get(id) : String(event.gist || '');
    total += Buffer.byteLength(String(text || ''), 'utf8');
  }
  return total;
}

function measureImpressionBytes(imp) {
  if (Number(imp?.bytes) > 0) return Number(imp.bytes);
  try { return Buffer.byteLength(JSON.stringify(imp), 'utf8'); } catch { return 0; }
}

export function createCapacity(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const timeZone = typeof opts.timeZone === 'string' && opts.timeZone.trim()
    ? opts.timeZone.trim()
    : (opts.store?.options?.timeZone || 'Europe/London');
  const ownerQQ = String(opts.ownerQQ ?? opts.store?.options?.ownerQQ ?? '').trim();
  const historyFile = String(
    opts.historyFile || opts.history || opts.store?.options?.historyFile || opts.store?.dbPath && path.join(path.dirname(opts.store.dbPath), 'message-history.jsonl') || ''
  );
  const stateDir = String(opts.stateDir || opts.store?.options?.stateDir || '');
  const dbPath = String(opts.dbPath || opts.store?.dbPath || '');
  const config = normalizeCapacityOptions(opts);

  let ownedDb = null;
  const openDb = () => {
    if (opts.store?.db) return opts.store.db;
    if (opts.db && typeof opts.db.prepare === 'function') return opts.db;
    if (dbPath && dbPath !== ':memory:' && fs.existsSync(dbPath)) {
      if (!ownedDb) {
        try {
          ownedDb = new DatabaseSync(path.resolve(dbPath));
          ownedDb.exec('PRAGMA busy_timeout = 5000');
        } catch { ownedDb = null; }
      }
      return ownedDb;
    }
    return null;
  };
  const storeLike = () => {
    const db = openDb();
    if (opts.store?.db) return opts.store;
    if (!db) return opts.store || null;
    return {
      db,
      dbPath,
      options: {
        timeZone,
        historyFile,
        ownerQQ,
        stateDir,
      },
    };
  };

  function readTotals(db) {
    const totals = { recallable: 0, raw: 0, index: 0 };
    if (!db) return totals;
    try {
      const rows = db.prepare(`SELECT name, bytes FROM ${TOTALS_TABLE}`).all();
      for (const row of rows) {
        if (row.name in totals) totals[row.name] = Math.max(0, Number(row.bytes) || 0);
      }
      if (!Number.isFinite(totals.raw)) totals.raw = 0;
    } catch {}
    // Raw total is also mirrored in meta for older/migrated stores.
    if (totals.raw === 0) {
      const metaRaw = Number(readMetaRaw(db, META_RAW_BYTES));
      if (Number.isFinite(metaRaw) && metaRaw > 0) totals.raw = metaRaw;
    }
    return totals;
  }

  function readSealedUsage(db) {
    let sealedRaw = Number(readMetaRawSafe(db, META_SEALED_BYTES));
    let impressions = Number(readMetaRawSafe(db, META_IMPRESSION_BYTES));
    if (Number.isFinite(sealedRaw) && Number.isFinite(impressions)) {
      return { sealedRaw: Math.max(0, sealedRaw), impressions: Math.max(0, impressions) };
    }
    // Fallback for stores whose sealed list predates the mirrored counters.
    try {
      const snap = readSealedSnapshot({
        ...opts,
        store: opts.store,
        dbPath,
        stateDir,
        historyFile,
        ownerQQ,
        timeZone,
      });
      let raw = 0;
      let imp = 0;
      const state = snap?.state || {};
      for (const entry of [...(state.sealed || []), ...(state.forgotten || [])]) {
        raw += Math.max(0, Number(entry?.bytes) || 0);
      }
      for (const item of state.impressions || []) imp += measureImpressionBytes(item);
      return { sealedRaw: raw, impressions: imp };
    } catch {
      return { sealedRaw: 0, impressions: 0 };
    }
  }

  function readMetaRawSafe(db, key) {
    if (!db) return null;
    const value = readMetaRaw(db, key);
    if (value === null || value === undefined || value === '') return 0;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function usage() {
    const db = openDb();
    const totals = readTotals(db);
    const sealedPart = readSealedUsage(db);
    const recallable = totals.recallable;
    const raw = Math.max(0, totals.raw - sealedPart.sealedRaw);
    const index = totals.index;
    const impressions = sealedPart.impressions;
    const sealed = sealedPart.sealedRaw + impressions;
    const total = recallable + raw + index + sealed;
    const caps = { ...config.caps };
    const layers = {
      recallable: layerOf(recallable, caps.recallable),
      raw: layerOf(raw, caps.raw),
      index: layerOf(index, caps.index),
      sealed: layerOf(sealed, caps.sealed),
      impressions: layerOf(impressions, caps.impressions),
      total: layerOf(total, caps.total),
    };
    layers.rawRetrievable = layers.raw;
    layers.retrievable = layers.raw;
    layers.recall = layers.recallable;
    layers.forgotten = layers.sealed;
    layers.impression = layers.impressions;
    layers.sealed.raw = layerOf(sealedPart.sealedRaw, caps.sealed);
    layers.sealed.impressions = layers.impressions;
    const over = [];
    for (const name of ['recallable', 'raw', 'index', 'sealed', 'impressions', 'total']) {
      if (layers[name].used > layers[name].cap) over.push(name);
    }
    const flag = String(readMetaRaw(db, META_FULL) ?? '') === '1';
    const flagReason = String(readMetaRaw(db, META_FULL_REASON) ?? '');
    const reasons = [];
    if (flag && flagReason) reasons.push(flagReason);
    for (const name of over) if (!reasons.includes(name)) reasons.push(name);
    const full = flag || over.length > 0;
    const result = {
      ok: true,
      full,
      fullReason: reasons[0] || '',
      fullReasons: reasons,
      caps,
      limits: caps,
      thresholds: {
        rawTriggerRatio: config.rawTriggerRatio,
        rawTargetRatio: config.rawTargetRatio,
        dailyNewBytes: config.dailyNewBytes,
      },
      layers,
      recallable: layers.recallable,
      raw: layers.raw,
      retrievable: layers.raw,
      index: layers.index,
      sealed: layers.sealed,
      impressions: layers.impressions,
      total: layers.total,
      totalUsed: layers.total.used,
      totalCap: layers.total.cap,
      rawUsed: layers.raw.used,
      rawCap: layers.raw.cap,
      sealedRaw: layerOf(sealedPart.sealedRaw, caps.sealed),
      lastMaintenance: Number(readMetaRaw(db, META_LAST_MAINTENANCE)) || 0,
    };
    return result;
  }

  function getSealedInstance() {
    const store = storeLike();
    const instance = createSealed({
      ...opts,
      store,
      dbPath,
      stateDir,
      historyFile,
      ownerQQ,
      timeZone,
      log,
    });
    return { instance, store };
  }

  function buildCtx(now) {
    const store = storeLike();
    const db = store?.db;
    const markInfo = { eventIds: new Set(), messageIds: new Set() };
    try {
      const rows = db.prepare(
        "SELECT kind, event_id, conversation_key, message_id FROM marks WHERE kind IN ('remember','dislike','boundary','health')"
      ).all();
      for (const row of rows) {
        if (row.event_id) markInfo.eventIds.add(String(row.event_id));
        if (row.conversation_key && row.message_id) {
          markInfo.messageIds.add(`${String(row.conversation_key)}\u0000${String(row.message_id)}`);
        }
      }
    } catch {}
    return {
      db,
      storeLike: store,
      dbPath,
      stateDir,
      historyFile,
      ownerQQ,
      timeZone,
      now,
      markInfo,
      sourceIds: activeFactSourceIds(db),
      openItemsByKey: new Map(),
    };
  }

  function withSavepoint(db, fn) {
    if (!db) return fn();
    let opened = false;
    try {
      db.exec('SAVEPOINT capacity_tx');
      opened = true;
    } catch { opened = false; }
    try {
      const result = fn();
      if (opened) {
        try { db.exec('RELEASE capacity_tx'); } catch {}
      }
      return result;
    } catch {
      if (opened) {
        try { db.exec('ROLLBACK TO capacity_tx'); } catch {}
        try { db.exec('RELEASE capacity_tx'); } catch {}
      }
      return null;
    }
  }

  function applyDemotions(db, eventPairs, selfPairs) {
    if (!db || (!eventPairs.length && !selfPairs.length)) return 0;
    let count = 0;
    let eventBytes = 0;
    for (const pair of eventPairs) eventBytes += Math.max(0, Number(pair[1]) || 0);
    withSavepoint(db, () => {
      const evStmt = db.prepare('UPDATE events SET reminder_only = 1 WHERE id = ? AND COALESCE(reminder_only,0) = 0');
      for (const [id] of eventPairs) count += Number(evStmt.run(String(id))?.changes) || 0;
      const selfStmt = db.prepare('UPDATE self_experiences SET reminder_only = 1 WHERE conversation_key = ? AND exp_id = ? AND COALESCE(reminder_only,0) = 0');
      for (const [key, id] of selfPairs) count += Number(selfStmt.run(String(key), String(id))?.changes) || 0;
      if (eventBytes) addCapacityBytes(db, 'recallable', -eventBytes);
      return count;
    });
    return count;
  }

  function rowsToEvents(db, sql, binds) {
    try {
      return db.prepare(sql).all(...binds).map(eventFromRow);
    } catch {
      return [];
    }
  }

  function setFull(db, reasons) {
    const unique = [...new Set((reasons || []).filter(Boolean))];
    const primary = unique[0] || '';
    writeMetaRaw(db, META_FULL, unique.length ? '1' : '0');
    writeMetaRaw(db, META_FULL_REASON, primary);
    return unique;
  }

  function compactImpressions(ctx, sealedInfo) {
    const { instance } = sealedInfo;
    if (!instance || typeof instance.readImpressions !== 'function') return { merged: 0, removed: 0 };
    const snapshot = instance.readImpressions();
    if (!snapshot?.ok) return { merged: 0, removed: 0 };
    let list = snapshot.impressions.map((imp) => ({ ...imp }));
    if (!list.length) return { merged: 0, removed: 0 };
    let initialBytes = list.reduce((sum, imp) => sum + measureImpressionBytes(imp), 0);
    if (initialBytes <= config.caps.impressions) return { merged: 0, removed: 0 };
    let changed = false;
    // Merge impressions that describe the same topic in the same calendar month
    // inside the same conversation. The month is the seal month (when the
    // impression entered the forgotten zone), falling back to its own date.
    const monthKeyOf = (imp) => {
      const stamp = Number(imp.sealedAt) || Number(imp.at) || 0;
      const d = new Date(stamp);
      if (!Number.isFinite(d.getTime())) return String(imp.season || '');
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    };
    const groupKeyOf = (imp) => {
      const ym = monthKeyOf(imp);
      const topic = String(imp.topic || imp.short || '').trim();
      if (!ym || !topic) return '';
      return `${ym}\u0000${String(imp.key || '')}\u0000${topic}`;
    };
    const groups = new Map();
    for (const imp of list) {
      const key = groupKeyOf(imp);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(imp);
    }
    let merged = 0;
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      group.sort((a, b) => (Number(b.sealedAt) || Number(b.at) || 0) - (Number(a.sealedAt) || Number(a.at) || 0)
        || String(b.id).localeCompare(String(a.id)));
      const base = group[0];
      const ids = new Set(Array.isArray(base.messageIds) ? base.messageIds.map(String) : []);
      for (const other of group.slice(1)) {
        for (const id of other.messageIds || []) ids.add(String(id));
      }
      base.messageIds = [...ids].slice(0, 64);
      const { bytes: _oldBytes, ...rest } = base;
      base.bytes = Buffer.byteLength(JSON.stringify(rest), 'utf8');
      merged += group.length - 1;
      changed = true;
    }
    if (merged) {
      // Rebuild deterministically from grouped output and ungrouped items.
      const next = [];
      const seenGroups = new Set();
      for (const imp of list) {
        const key = groupKeyOf(imp);
        if (!key) { next.push(imp); continue; }
        if (seenGroups.has(key)) continue;
        seenGroups.add(key);
        const group = groups.get(key) || [imp];
        next.push(group[0]);
      }
      list = next;
    }
    let totalBytes = list.reduce((sum, imp) => sum + measureImpressionBytes(imp), 0);
    let removed = 0;
    if (totalBytes > config.caps.impressions) {
      list.sort((a, b) => (Number(a.sealedAt) || Number(a.at) || 0) - (Number(b.sealedAt) || Number(b.at) || 0)
        || (Number(a.at) || 0) - (Number(b.at) || 0)
        || String(a.id).localeCompare(String(b.id)));
      while (list.length && totalBytes > config.caps.impressions) {
        const gone = list.shift();
        totalBytes -= measureImpressionBytes(gone);
        removed += 1;
        changed = true;
      }
    }
    if (changed) {
      // Recompute byte counts for any modified item, then persist via sealed backup flow.
      for (const imp of list) {
        if (!(Number(imp.bytes) > 0)) imp.bytes = measureImpressionBytes(imp);
      }
      const updated = instance.updateImpressions(list);
      if (!updated?.ok) safeLog(log, '[memory-capacity] full: impression-update-failed');
      else safeLog(log, `[memory-capacity] impressions merged=${merged} removed=${removed} bytes=${totalBytes}`);
    }
    return { merged, removed };
  }

  function maintainRecallable(ctx, reasons) {
    const db = ctx.db;
    if (!db) return;
    let totals = readTotals(db);
    const cap = config.caps.recallable;
    const dayStart = localMidnight(ctx.now, timeZone, 0);
    const dayEnd = localMidnight(ctx.now, timeZone, 1);

    // Gather today's additions and total protected/unprotected rows only when needed.
    const needsCapScan = totals.recallable > cap;
    let protectedBytesTotal = 0;
    let rowsCache = null;
    const loadAllRecallable = () => {
      if (rowsCache) return rowsCache;
      const events = rowsToEvents(db,
        `SELECT * FROM events WHERE status IN ('active','current','corrected') AND COALESCE(reminder_only,0) = 0
          ORDER BY last_at ASC, id ASC`, []);
      const selfRows = [];
      try {
        for (const row of db.prepare(
          'SELECT conversation_key, exp_id, gist, at FROM self_experiences WHERE COALESCE(reminder_only,0) = 0 ORDER BY at ASC, exp_id ASC'
        ).all()) {
          selfRows.push({
            type: 'self',
            key: String(row.conversation_key),
            id: String(row.exp_id),
            gist: String(row.gist || ''),
            at: Number(row.at) || 0,
            bytes: Buffer.byteLength(String(row.gist || ''), 'utf8'),
          });
        }
      } catch {}
      let factsBytes = 0;
      try {
        factsBytes = Number(db.prepare(
          `SELECT COALESCE(SUM(${textBytesSql('gist')} + ${textBytesSql('details_json')}), 0) AS b
             FROM profile_facts WHERE superseded_at IS NULL`
        ).get()?.b) || 0;
      } catch {}
      rowsCache = { events, selfRows, factsBytes };
      return rowsCache;
    };

    if (needsCapScan) {
      const all = loadAllRecallable();
      let prot = all.factsBytes;
      for (const ev of all.events) {
        if (eventProtected(db, ev, ctx)) prot += Buffer.byteLength(String(ev.gist || ''), 'utf8');
      }
      protectedBytesTotal = prot;
      if (protectedBytesTotal > cap) {
        reasons.push('protected');
        safeLog(log, `[memory-capacity] full: layer=recallable reason=protected protected=${protectedBytesTotal} cap=${cap}`);
        return;
      }
    }

    // Daily addition quota: keep protected first, then keep newer/used ones.
    if (config.dailyNewBytes >= 0) {
      const todayEvents = rowsToEvents(db,
        `SELECT * FROM events WHERE first_at >= ? AND first_at < ?
            AND status IN ('active','current','corrected') AND COALESCE(reminder_only,0) = 0
          ORDER BY last_at ASC, id ASC`, [dayStart, dayEnd]);
      const todaySelf = [];
      try {
        for (const row of db.prepare(
          `SELECT conversation_key, exp_id, gist, at FROM self_experiences
            WHERE at >= ? AND at < ? AND COALESCE(reminder_only,0) = 0
            ORDER BY at ASC, exp_id ASC`
        ).all(dayStart, dayEnd)) {
          todaySelf.push({
            type: 'self', key: String(row.conversation_key), id: String(row.exp_id),
            gist: String(row.gist || ''), at: Number(row.at) || 0,
            bytes: Buffer.byteLength(String(row.gist || ''), 'utf8'),
          });
        }
      } catch {}
      let todayFactsBytes = 0;
      try {
        todayFactsBytes = Number(db.prepare(
          `SELECT COALESCE(SUM(${textBytesSql('gist')} + ${textBytesSql('details_json')}), 0) AS b
             FROM profile_facts WHERE superseded_at IS NULL AND from_at >= ? AND from_at < ?`
        ).get(dayStart, dayEnd)?.b) || 0;
      } catch {}
      let newTotal = todayFactsBytes;
      const movable = [];
      for (const ev of todayEvents) {
        const b = Buffer.byteLength(String(ev.gist || ''), 'utf8');
        newTotal += b;
        if (!eventProtected(db, ev, ctx)) {
          movable.push({ type: 'event', id: ev.id, bytes: b, at: Number(ev.last_at) || Number(ev.first_at) || 0 });
        }
      }
      for (const s of todaySelf) {
        newTotal += s.bytes;
        movable.push({ type: 'self', key: s.key, id: s.id, bytes: s.bytes, at: s.at });
      }
      if (newTotal > config.dailyNewBytes) {
        movable.sort((a, b) => (a.at - b.at) || String(a.id).localeCompare(String(b.id)));
        const demoteEvents = [];
        const demoteSelfs = [];
        for (const item of movable) {
          if (newTotal <= config.dailyNewBytes) break;
          if (item.type === 'event') demoteEvents.push([item.id, item.bytes]);
          else demoteSelfs.push([item.key, item.id]);
          newTotal -= item.bytes;
        }
        const demoted = applyDemotions(db, demoteEvents, demoteSelfs);
        if (demoted) safeLog(log, `[memory-capacity] daily demoted=${demoted} remaining=${newTotal}`);
      }
    }

    totals = readTotals(db);
    if (totals.recallable <= cap) return;
    const all = loadAllRecallable();
    let remaining = totals.recallable;
    const demoteEvents = [];
    const demoteSelfs = [];
    for (const ev of all.events) {
      if (remaining <= cap) break;
      if (eventProtected(db, ev, ctx)) continue;
      const b = Buffer.byteLength(String(ev.gist || ''), 'utf8');
      demoteEvents.push([ev.id, b]);
      remaining -= b;
    }
    for (const s of all.selfRows) {
      if (remaining <= cap) break;
      demoteSelfs.push([s.key, s.id]);
      remaining -= s.bytes;
    }
    const demoted = applyDemotions(db, demoteEvents, demoteSelfs);
    if (demoted) safeLog(log, `[memory-capacity] recallable demoted=${demoted} used=${remaining} cap=${cap}`);
    if (remaining > cap) {
      reasons.push('protected');
      safeLog(log, `[memory-capacity] full: layer=recallable reason=protected remaining=${remaining} cap=${cap}`);
    }
  }

  function maintainRaw(ctx, reasons, sealedInfo) {
    const db = ctx.db;
    const { instance } = sealedInfo;
    if (!db || !instance) return;
    const cap = config.caps.raw;
    const trigger = cap * config.rawTriggerRatio;
    const target = cap * config.rawTargetRatio;
    const usageNow = () => {
      const totals = readTotals(db);
      const sealedPart = readSealedUsage(db);
      return {
        raw: Math.max(0, totals.raw - sealedPart.sealedRaw),
        sealed: sealedPart.sealedRaw + sealedPart.impressions,
        total: totals.recallable + Math.max(0, totals.raw - sealedPart.sealedRaw) + totals.index + sealedPart.sealedRaw + sealedPart.impressions,
        sealedRaw: sealedPart.sealedRaw,
        impressions: sealedPart.impressions,
      };
    };
    let state = usageNow();
    if (state.raw <= trigger) return;
    if (state.sealed >= config.caps.sealed) {
      reasons.push('sealed');
      safeLog(log, `[memory-capacity] full: layer=sealed used=${state.sealed} cap=${config.caps.sealed}`);
      return;
    }
    if (state.total >= config.caps.total) {
      reasons.push('total');
      safeLog(log, `[memory-capacity] full: layer=total used=${state.total} cap=${config.caps.total}`);
      return;
    }
    if (state.raw > cap) {
      // If protected memories themselves exceed the raw cap, stop before
      // moving any ordinary item so protected material is never used to
      // make room for the rest.
      let protectedRaw = 0;
      try {
        const allRows = db.prepare(
          "SELECT * FROM events WHERE status IN ('active','current','corrected') ORDER BY last_at ASC, id ASC"
        ).all().map(eventFromRow);
        for (const ev of allRows) {
          if (!eventProtected(db, ev, ctx)) continue;
          protectedRaw += eventRawBytes(db, ev, historyFile);
          if (protectedRaw > cap) break;
        }
      } catch {}
      if (protectedRaw > cap) {
        reasons.push('protected');
        safeLog(log, `[memory-capacity] full: layer=raw reason=protected protected=${protectedRaw} cap=${cap}`);
        return;
      }
    }
    let sealedMoved = 0;
    let skippedProtected = 0;
    let cursorLastAt = -1;
    let cursorId = '';
    let guard = 0;
    while (state.raw > target && guard < 100000) {
      guard += 1;
      if (state.sealed >= config.caps.sealed) {
        reasons.push('sealed');
        safeLog(log, `[memory-capacity] full: layer=sealed used=${state.sealed} cap=${config.caps.sealed}`);
        break;
      }
      if (state.total >= config.caps.total) {
        reasons.push('total');
        safeLog(log, `[memory-capacity] full: layer=total used=${state.total} cap=${config.caps.total}`);
        break;
      }
      let rows = [];
      try {
        rows = db.prepare(
          `SELECT * FROM events
            WHERE status IN ('active','current','corrected')
              AND (last_at > ? OR (last_at = ? AND id > ?))
            ORDER BY last_at ASC, id ASC LIMIT 200`
        ).all(cursorLastAt, cursorLastAt, cursorId).map(eventFromRow);
      } catch {
        rows = [];
      }
      if (!rows.length) break;
      let movedThisBatch = 0;
      for (const ev of rows) {
        cursorLastAt = Number(ev.last_at) || 0;
        cursorId = ev.id;
        if (state.raw <= target) break;
        if (eventProtected(db, ev, ctx)) { skippedProtected += 1; continue; }
        const mentions = mentionsForEvent(db, ev.id);
        const messageId = String(ev.summary_message_id || mentions[0]?.message_id || '').trim();
        if (!messageId) continue;
        const estBytes = eventRawBytes(db, ev, historyFile);
        if (state.sealed + estBytes > config.caps.sealed) {
          reasons.push('sealed');
          safeLog(log, `[memory-capacity] full: layer=sealed needed=${estBytes} used=${state.sealed} cap=${config.caps.sealed}`);
          break;
        }
        if (state.total >= config.caps.total) {
          reasons.push('total');
          safeLog(log, `[memory-capacity] full: layer=total used=${state.total} cap=${config.caps.total}`);
          break;
        }
        const pending = JSON.stringify({ eventId: ev.id, key: ev.conversation_key, messageId });
        writeMetaRaw(db, META_PENDING_SEAL, pending);
        let result;
        try {
          result = instance.seal({
            key: ev.conversation_key,
            messageId,
            store: ctx.storeLike,
            historyFile,
            ownerQQ,
            now: ctx.now,
          });
        } catch {
          result = { ok: false, error: 'exception' };
        }
        if (!result?.ok) {
          writeMetaRaw(db, META_PENDING_SEAL, '');
          if (result?.error === 'protected') { skippedProtected += 1; continue; }
          reasons.push('sealed');
          safeLog(log, `[memory-capacity] full: layer=sealed seal-failed=${result?.error || 'unknown'}`);
          break;
        }
        setEventStatusWithCapacity(db, ev.id, 'sealed');
        writeMetaRaw(db, META_PENDING_SEAL, '');
        sealedMoved += 1;
        movedThisBatch += 1;
        state = usageNow();
        if (state.sealed >= config.caps.sealed) {
          reasons.push('sealed');
          safeLog(log, `[memory-capacity] full: layer=sealed used=${state.sealed} cap=${config.caps.sealed}`);
          break;
        }
      }
      if (!movedThisBatch && rows.length < 200) break;
      if (!movedThisBatch && reasons.length) break;
    }
    if (sealedMoved) safeLog(log, `[memory-capacity] sealed moved=${sealedMoved} raw=${state.raw} cap=${cap}`);
    if (state.raw > target && !reasons.length) {
      if (skippedProtected > 0) reasons.push('protected');
      else reasons.push('raw');
      safeLog(log, `[memory-capacity] full: layer=raw reason=${reasons[reasons.length - 1]} used=${state.raw} target=${target}`);
    }
  }

  function runNightly(args = {}) {
    const db = openDb();
    if (!db) return { ok: false, error: 'no-db' };
    const now = Number.isFinite(Number(args.now)) ? Number(args.now) : (Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now());
    const reasons = [];
    try {
      const sealedInfo = getSealedInstance();
      // Reconcile a seal that committed just before a previous process died.
      const pendingRaw = String(readMetaRaw(db, META_PENDING_SEAL) ?? '');
      if (pendingRaw) {
        try {
          const pending = JSON.parse(pendingRaw);
          const hidden = sealedInfo.instance.isHidden({ key: String(pending.key || ''), messageId: String(pending.messageId || '') });
          if (hidden && pending.eventId) {
            setEventStatusWithCapacity(db, pending.eventId, 'sealed');
          }
        } catch {}
        writeMetaRaw(db, META_PENDING_SEAL, '');
      }
      compactImpressions({ db, now }, sealedInfo);
      const ctx = buildCtx(now);
      maintainRecallable(ctx, reasons);
      if (!reasons.includes('protected')) maintainRaw(ctx, reasons, sealedInfo);
      // Final overflow check: never delete anything, just report full.
      const preUsage = usage();
      for (const name of ['recallable', 'raw', 'index', 'sealed', 'impressions', 'total']) {
        if (preUsage.layers[name] && preUsage.layers[name].used > preUsage.layers[name].cap) reasons.push(name);
      }
      setFull(db, reasons);
      writeMetaRaw(db, META_LAST_MAINTENANCE, String(now));
      const finalUsage = usage();
      const summary = {
        ok: true,
        now,
        full: finalUsage.full,
        fullReasons: finalUsage.fullReasons,
        usage: finalUsage,
      };
      return summary;
    } catch {
      safeLog(log, '[memory-capacity] full: maintenance-failed');
      try { setFull(db, ['error']); } catch {}
      return { ok: false, error: 'failed', usage: usage() };
    }
  }

  const instance = {
    usage,
    runNightly,
    nightly: runNightly,
    maintain: runNightly,
    enforce: runNightly,
    close() {
      if (ownedDb) { try { ownedDb.close(); } catch {} ownedDb = null; }
    },
  };
  if (opts.nightlyRun === true) {
    try {
      instance.__nightlyResult = runNightly({ now: opts.now });
    } catch {
      safeLog(log, '[memory-capacity] full: maintenance-failed');
    }
  }
  return instance;
}

export function usageFor(options = {}) {
  const instance = createCapacity(options);
  try {
    return instance.usage();
  } finally {
    try { instance.close(); } catch {}
  }
}

export const __test = {
  normalizeCapacityOptions,
  localMidnight,
  rawPrefixBytes,
  CAPACITY_DEFAULTS,
};

export default createCapacity;
