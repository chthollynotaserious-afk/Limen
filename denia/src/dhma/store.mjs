import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  HANDOFF_SOURCE, ROTATION_SOURCE, displayName, isOwnOrDerived, isOwnerSpeaking, isSelf, isNearly, isSummary,
  normalizeOrigin, normalizeRole, realMessageId, repeatsSentence, stripForMeaning, subjectKey, timeNote,
} from './provenance.mjs';
import { MAYBE_CORRECTS, sameStatement, statementKey, takesBack } from './same-fact.mjs';
import { createHiddenChecker } from '../recall/sealed.mjs'; // M4: exclude sealed/forgotten messages from DHMA reads

export { HANDOFF_SOURCE, ROTATION_ACTOR, ROTATION_SOURCE } from './provenance.mjs';

const VALID_PREF_SCOPES = new Set(['turn', 'project', 'long']);
const PREF_SCOPE_RANK = Object.freeze({ turn: 3, project: 2, long: 1 });
const DEFAULT_TURN_TTL_MS = 6 * 3600 * 1000;
// Phase 2: 'semantic' = knowledge/facts about people, 'procedure' = standing instructions / lessons.
const ALLOWED_KINDS = new Set(['fact', 'preference', 'semantic', 'procedure']);
const KIND_BOOST = Object.freeze({ procedure: 0.6, semantic: 0.4 });
const LIVE_STATUSES = "('current', 'active')";
const OLD_ROW_WINDOW_MS = 5 * 60_000;
// ranking: 'balanced'
export const BALANCED = Object.freeze({
  relevantPool: 60, // best matches
  recentPool: 30, // plus the newest matches
  commonShare: 0.02, // a word in more than this share of all memories says nothing about the topic
  minInfo: 0.6, // least matched information, as a share of ln(number of memories)
  topTerms: 4, // matching this many of the query's most telling words counts as a full match
  relevance: 6, // against at most 0.5 each for weight, confidence and recency
  recency: 0.5,
});
const TERM_CACHE_MS = 3600_000;
const TERM_CACHE_MIN = 500; // rarer words are counted again each time: cheap, and a new memory is found at once
const RELATED = 0.5; // share of an older sentence's word pairs from which a later one may be correcting it
const REWORDED = 0.6; // word pairs in common from which two sentences may give one thing two values
// "说错了，是周五": names nothing it corrects, so it is found by standing right after it.
const RETRACT_RE = /^(?:啊|哦|噢|呃|抱歉|等等|[，,\s])*(?:不对|我?(?:说|记|搞|弄|打)错|更正)/;
const RETRACT_MS = 180_000;

/**
 * Tokenize mixed Chinese/English text into space-separated bigrams & words
 * so SQLite FTS5 matches Chinese substrings reliably without external extensions.
 */
export function tokenizeForFts(text) {
  const s = String(text ?? '').toLowerCase().trim();
  if (!s) return '';
  const tokens = new Set();
  const asciiWords = s.match(/[a-z0-9_]{2,}/g) || [];
  for (const w of asciiWords) tokens.add(w);
  const hanRuns = s.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of hanRuns) {
    if (run.length === 1) {
      tokens.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        tokens.add(run.slice(i, i + 2));
      }
    }
  }
  return Array.from(tokens).join(' ');
}

function hashContent(text) {
  return createHash('sha256').update(String(text ?? '').trim()).digest('hex').slice(0, 24);
}

function makeId(ts, contentHash, nonce = '') {
  const suffix = nonce ? `_${String(nonce).slice(0, 6)}` : '';
  return `ev_${ts}_${contentHash.slice(0, 10)}${suffix}`;
}

function parseMeta(raw) {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeDecisionValue(decisionValue, fallbackContent) {
  const v = decisionValue !== null && decisionValue !== undefined ? String(decisionValue) : String(fallbackContent ?? '');
  return v.trim();
}

function extractRowDecisionValue(row) {
  const meta = parseMeta(row?.meta_json);
  if (meta.decisionValue !== undefined && meta.decisionValue !== null) {
    return String(meta.decisionValue).trim();
  }
  return String(row?.content ?? '').trim();
}

export class DHMAStore {
  /**
   * @param {string} dbPath ':memory:' or filesystem path to SQLite DB
   */
  constructor(dbPath = ':memory:', options = {}) {
    if (dbPath && typeof dbPath === 'object') {
      options = dbPath;
      dbPath = options.dbPath || options.path || ':memory:';
    }
    this._dbPath = dbPath;
    this.options = options && typeof options === 'object' ? options : {};
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    }
    // M4: default sealed list resolves from the DB directory/stateDir; empty list = no change.
    this._m4Hidden = createHiddenChecker({
      ...this.options,
      dbPath: dbPath === ':memory:' ? '' : dbPath,
      store: this,
    });
    this._initSchema();
    this.tune = BALANCED;
  }

  _m4KeyForScope(scope) {
    const s = String(scope ?? '').trim();
    if (s === 'owner_private') {
      const q = String(this.options?.ownerQQ ?? '').trim();
      return q ? `private:${q}` : 'owner_private';
    }
    return s;
  }

  isHiddenRow(row) {
    if (!row || typeof row !== 'object') return false;
    try { this._m4Hidden.refresh(); } catch {}
    if (!this._m4Hidden.unreadable() && !this._m4Hidden.hasEntries()) return false;
    const key = this._m4KeyForScope(row.scope);
    const at = Number(row.ts_utc) || 0;
    const text = String(row.content ?? '');
    let msgIds = [];
    try {
      msgIds = this.db.prepare('SELECT message_id AS messageId FROM event_messages WHERE event_id = ?').all(row.id)
        .map((r) => String(r.messageId ?? '')).filter(Boolean);
    } catch {}
    if (msgIds.length) {
      for (const mid of msgIds) {
        if (this._m4Hidden({ key, messageId: mid, at, text })) return true;
      }
      return false;
    }
    return this._m4Hidden({ key, at, text });
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        ts_utc INTEGER NOT NULL,
        actor TEXT NOT NULL,
        scope TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        emotion_tag TEXT NOT NULL DEFAULT '',
        confidence REAL NOT NULL DEFAULT 0.8,
        status TEXT NOT NULL DEFAULT 'current',
        source TEXT NOT NULL DEFAULT 'chat',
        last_mentioned_at INTEGER NOT NULL DEFAULT 0,
        mention_count INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}',
        superseded_by TEXT,
        superseded_at INTEGER,
        last_seen_at INTEGER NOT NULL DEFAULT 0,
        decision_key TEXT,
        pref_scope TEXT,
        scope_id TEXT,
        expires_at INTEGER,
        event_kind TEXT NOT NULL DEFAULT 'fact'
      );
    `);

    // Idempotent migrations for existing SQLite databases created before versioning.
    const cols = new Set(this.db.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
    const addCol = (name, ddl) => {
      if (cols.has(name)) return;
      try {
        this.db.exec(`ALTER TABLE events ADD COLUMN ${name} ${ddl};`);
      } catch (err) {
        // The bridge and the nightly script may open an old database at the same moment.
        if (!/duplicate column/i.test(String(err?.message))) throw err;
      }
      cols.add(name);
    };
    // Note: events.id is TEXT, so superseded_by must be TEXT (not INTEGER).
    addCol('superseded_by', 'TEXT');
    addCol('superseded_at', 'INTEGER');
    addCol('last_seen_at', 'INTEGER NOT NULL DEFAULT 0');
    addCol('decision_key', 'TEXT');
    addCol('pref_scope', 'TEXT');
    addCol('scope_id', 'TEXT');
    addCol('expires_at', 'INTEGER');
    addCol('event_kind', "TEXT NOT NULL DEFAULT 'fact'");
    // Provenance (see provenance.mjs). NULL = unknown; old rows are never back-filled.
    addCol('platform', 'TEXT');
    addCol('speaker_id', 'TEXT');
    addCol('speaker_role', 'TEXT');
    addCol('origin', 'TEXT');

    // One-time migration: normalize legacy 'active' / NULL rows to 'current'.
    this.db.exec(`
      UPDATE events SET status = 'current' WHERE status IS NULL OR status = 'active';
      UPDATE events SET last_seen_at = ts_utc WHERE last_seen_at = 0;
      CREATE INDEX IF NOT EXISTS idx_events_scope_status_ts ON events(scope, status, ts_utc DESC);
      CREATE INDEX IF NOT EXISTS idx_events_hash ON events(scope, content_hash);
      CREATE INDEX IF NOT EXISTS idx_events_dkey ON events(decision_key, status);
      CREATE INDEX IF NOT EXISTS idx_events_scope_dkey ON events(scope, decision_key, status);
      CREATE INDEX IF NOT EXISTS idx_events_pref ON events(pref_scope, scope_id, status);
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        event_id UNINDEXED,
        tokens
      );
      -- Phase 2 associative layer: rebuilt nightly by consolidate.mjs, never authoritative.
      CREATE TABLE IF NOT EXISTS links (
        src TEXT NOT NULL,
        dst TEXT NOT NULL,
        kind TEXT NOT NULL,
        strength REAL NOT NULL DEFAULT 1.0,
        created_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (src, dst, kind)
      );
      CREATE INDEX IF NOT EXISTS idx_links_src ON links(src, kind);
      CREATE INDEX IF NOT EXISTS idx_links_dst ON links(dst, kind);
      -- One row per platform message behind an event. A repeated statement adds a row here, not a
      -- second copy of the text. event_id NULL = the memory was deleted: replays must not bring it back.
      CREATE TABLE IF NOT EXISTS event_messages (
        scope TEXT NOT NULL,
        message_id TEXT NOT NULL,
        event_id TEXT,
        ts_utc INTEGER NOT NULL,
        PRIMARY KEY (scope, message_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_event_messages_event ON event_messages(event_id);
      CREATE TABLE IF NOT EXISTS dhma_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
  }

  /** Neighbours of an event over links of one kind (both directions). */
  linkedEvents(id, kind, { limit = 8 } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 8));
    const rows = this.db.prepare(`
      SELECT e.*, l.strength AS link_strength
      FROM links l
      JOIN events e ON e.id = CASE WHEN l.src = ? THEN l.dst ELSE l.src END
      WHERE (l.src = ? OR l.dst = ?) AND l.kind = ?
      ORDER BY l.strength DESC, e.ts_utc DESC
    `).all(id, id, id, kind);
    return rows.filter((row) => !this.isHiddenRow(row)).slice(0, cap);
  }

  /**
   * Insert a new memory event, with optional decision-key versioning and preference scoping.
   */
  addEvent({
    id = null,
    tsUtc = Date.now(),
    actor = 'unknown',
    scope,
    content,
    weight = 1.0,
    emotionTag = '',
    confidence = 0.8,
    status = 'current',
    source = 'chat',
    meta = {},
    decisionKey = null,
    decisionValue = null,
    prefScope = null,
    scopeId = null,
    expiresAt = null,
    eventKind = null,
    // Provenance, filled in by the host from trusted fields (never from the text or the nickname).
    platform = null,
    messageId = null,
    speakerId = null,
    speakerRole = null,
    origin = null,
    derivedFrom = null, // { conversation, messageIds } for summaries
  }) {
    if (!scope || !String(content ?? '').trim()) {
      throw new Error('DHMA addEvent requires non-empty scope and content');
    }
    const ts = Number(tsUtc) || Date.now();
    const cleanContent = this._withoutWithheldLines(String(content).trim(), { actor, scope, source, origin, derivedFrom });
    const cHash = hashContent(cleanContent);
    const normalizedStatus = status === 'active' ? 'current' : String(status || 'current');

    // Section 5: Preferences MUST carry a valid pref_scope ('turn' | 'project' | 'long');
    // otherwise degrade to a normal unversioned event.
    const rawKind = eventKind ? String(eventKind).trim().toLowerCase() : (prefScope !== null && prefScope !== undefined ? 'preference' : 'fact');
    const isPref = rawKind === 'preference';
    const cleanPrefScope = prefScope !== null && prefScope !== undefined ? String(prefScope).trim().toLowerCase() : null;
    const validPrefScope = cleanPrefScope && VALID_PREF_SCOPES.has(cleanPrefScope) ? cleanPrefScope : null;

    let dKey = decisionKey !== null && decisionKey !== undefined && String(decisionKey).trim()
      ? String(decisionKey).trim()
      : null;
    let finalPrefScope = validPrefScope;
    let finalScopeId = scopeId !== null && scopeId !== undefined && String(scopeId).trim() ? String(scopeId).trim() : null;
    let finalExpiresAt = Number.isFinite(Number(expiresAt)) && Number(expiresAt) > 0 ? Math.round(Number(expiresAt)) : null;
    let finalKind = isPref ? 'preference' : (ALLOWED_KINDS.has(rawKind) ? rawKind : 'fact');

    const role = normalizeRole(speakerRole);
    const identity = {
      actor: String(actor), scope: String(scope), source: String(source), platform: platform ? String(platform) : null,
      speaker_id: speakerId !== null && speakerId !== undefined && String(speakerId).trim() ? String(speakerId).trim() : null,
      speaker_role: role, origin: normalizeOrigin(origin),
    };
    const summary = isSummary(identity);
    const msgId = realMessageId(messageId);

    const dropPreference = () => {
      dKey = null;
      finalPrefScope = null;
      finalScopeId = null;
      finalExpiresAt = null;
    };
    // Unscoped preferences must NOT enter versioned preference tracking.
    if (isPref && !validPrefScope) dropPreference();
    // Preferences and standing instructions are the owner's to give. With a recorded role other than
    // owner the sentence is still kept, as that person's plain statement.
    const ownerGiven = role === 'owner' && (identity.origin === null || identity.origin === 'message');
    if (role !== null && !ownerGiven && (isPref || finalPrefScope || finalKind === 'procedure')) {
      dropPreference();
      finalKind = 'fact';
    }
    // 'semantic' = confirmed fact about a person; only confirmById() leads there.
    if (role !== null && finalKind === 'semantic') finalKind = 'fact';
    if (finalPrefScope === 'turn' && !finalExpiresAt) {
      finalExpiresAt = ts + DEFAULT_TURN_TTL_MS;
    }

    const metaObj = meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...meta } : {};
    let dVal = dKey ? normalizeDecisionValue(decisionValue, cleanContent) : null;
    if (derivedFrom && typeof derivedFrom === 'object') {
      metaObj.derivedFrom = {
        conversation: derivedFrom.conversation ? String(derivedFrom.conversation) : null,
        messageIds: (Array.isArray(derivedFrom.messageIds) ? derivedFrom.messageIds : []).map(realMessageId).filter(Boolean).slice(0, 64),
      };
    }
    // ts_utc is when it happened. Written noticeably later (backfill, nightly summary): keep that time apart.
    const now = Date.now();
    if ((role !== null || identity.origin !== null) && now - ts > OLD_ROW_WINDOW_MS) metaObj.recordedAt = now;

    const insertNewRow = (rowStatus = normalizedStatus) => {
      // Random, not a counter: after a restart two people can say the same thing in the same second.
      const evId = id || makeId(ts, cHash, randomBytes(3).toString('hex'));
      if (dKey && dVal !== null) metaObj.decisionValue = dVal;
      const ftsTokens = tokenizeForFts(`${actor} ${cleanContent} ${dKey || ''}`);
      this.db.prepare(`
        INSERT INTO events (
          id, ts_utc, actor, scope, content, content_hash, weight, emotion_tag,
          confidence, status, source, last_seen_at, meta_json,
          decision_key, pref_scope, scope_id, expires_at, event_kind,
          platform, speaker_id, speaker_role, origin
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        evId,
        ts,
        String(actor),
        String(scope),
        cleanContent,
        cHash,
        Number(weight),
        String(emotionTag || ''),
        Number(confidence),
        rowStatus,
        String(source),
        ts,
        JSON.stringify(metaObj),
        dKey,
        finalPrefScope,
        finalScopeId,
        finalExpiresAt,
        finalKind,
        identity.platform,
        identity.speaker_id,
        role,
        identity.origin,
      );
      this.db.prepare('INSERT INTO events_fts (event_id, tokens) VALUES (?, ?)').run(evId, ftsTokens);
      return evId;
    };

    const sameSubject = (row) => subjectKey(row) === subjectKey(identity);
    // Denia repeating a sentence is not a second source for it.
    const blocksMe = (row) => (summary || !isSummary(row))
      && (!row.speaker_id || !identity.speaker_id || sameSubject(row) || isSelf(identity));
    // Row from before ids were recorded that is plainly this message arriving again in a history backfill.
    const sameOldRow = (row) => (source === 'backfill' || source === 'history') && !row.speaker_role && !row.origin && role !== null
      && row.actor === identity.actor && Math.abs(Number(row.ts_utc) - ts) <= OLD_ROW_WINDOW_MS;
    const touch = (rowId) => this.db.prepare('UPDATE events SET last_seen_at = MAX(last_seen_at, ?) WHERE id = ?').run(ts, rowId);

    const writeEvent = () => {
      // Message level: one platform message counts once, whatever text a replay carries.
      if (msgId) {
        const seen = this.db.prepare('SELECT event_id FROM event_messages WHERE scope = ? AND message_id = ?').get(String(scope), msgId);
        if (seen) {
          return seen.event_id
            ? { inserted: false, duplicateMessage: true, duplicateOf: seen.event_id, id: seen.event_id }
            : { inserted: false, forgotten: true, id: null };
        }
      }
      if (summary) {
        const wrong = this._withheldSentences(identity.scope, metaObj.derivedFrom).find((row) => repeatsSentence(cleanContent, row));
        if (wrong) return { inserted: false, disputed: true, id: wrong.id };
        // The caller takes deleted messages out before summarising; if one is still named here, it did not.
        const from = metaObj.derivedFrom;
        const gone = this.db.prepare('SELECT 1 FROM event_messages WHERE scope = ? AND message_id = ? AND event_id IS NULL');
        if (from?.messageIds.some((m) => gone.get(from.conversation || identity.scope, m))) return { inserted: false, forgotten: true, id: null };
      }

      if (dKey && role !== null && role !== 'owner') {
        // Someone else's statement does not replace what the owner decided.
        const held = this.now(dKey, { scope: String(scope) });
        if (held && (held.speaker_role === 'owner' || isOwnerSpeaking(held))) { dropPreference(); dVal = null; }
      }

      // The owner deciding on a key someone else used first takes it over, whatever its kind or time.
      let takeOver = false;
      if (dKey && ownerGiven) {
        const held = this.now(dKey, { scope: String(scope) });
        takeOver = Boolean(held) && held.speaker_role !== 'owner' && !isOwnerSpeaking(held);
        if (takeOver && held.decisionValue === dVal) {
          const wrong = this.db.prepare("SELECT * FROM events WHERE scope = ? AND decision_key = ? AND status = 'disputed'").all(String(scope), dKey)
            .find((row) => sameSubject(row) && extractRowDecisionValue(row) === dVal);
          if (wrong) return { inserted: false, disputed: true, id: wrong.id, versionAction: 'disputed_kept' };
          this.db.prepare('UPDATE events SET decision_key = NULL WHERE id = ?').run(held.id); // stays as that person's statement
        }
      }

      if (dKey && role !== null) {
        // Same value from someone else: their own statement, not a refresh of the first person's.
        const held = this.now(dKey, { scope: String(scope) });
        if (held && !sameSubject(held) && held.decisionValue === dVal) { dropPreference(); dVal = null; }
      }

      if (dKey) {
        const existing = this.db.prepare(`
          SELECT * FROM events
          WHERE scope = ? AND decision_key = ? AND status IN ('current', 'active')
          ORDER BY ts_utc DESC, rowid DESC
          LIMIT 1
        `).get(String(scope), dKey);

        if (existing) {
          const existingVal = extractRowDecisionValue(existing);
          // Same key + same value -> do not insert; refresh last_seen_at only.
          if (existingVal === dVal) {
            touch(existing.id);
            return { inserted: false, unchanged: true, id: existing.id, versionAction: 'refreshed' };
          }
          // Section 5: Fact beats preference when both share a decision_key.
          if (!takeOver && (existing.event_kind || 'fact') === 'fact' && finalKind === 'preference') {
            touch(existing.id);
            return { inserted: false, shadowedByFact: true, id: existing.id, versionAction: 'fact_kept' };
          }
          // Different value -> insert new current row and supersede the old row.
          if (!takeOver && ts < Number(existing.ts_utc)) {
            // Arrived late: keep it as history, the newer decision stands.
            const lateId = insertNewRow('superseded');
            this.db.prepare('UPDATE events SET superseded_by = ?, superseded_at = ? WHERE id = ?').run(existing.id, Number(existing.ts_utc), lateId);
            return { inserted: true, id: lateId, supersededId: null, versionAction: 'late_history' };
          }
          const newId = insertNewRow('current');
          this.db.prepare(`
            UPDATE events
            SET status = 'superseded',
                superseded_by = ?,
                superseded_at = ?
            WHERE id = ?
          `).run(newId, ts, existing.id);
          return { inserted: true, id: newId, supersededId: existing.id, versionAction: 'superseded' };
        }

        // The last value of this key was marked wrong: writing the same value again must not revive it.
        const last = this.db.prepare(`
          SELECT * FROM events WHERE scope = ? AND decision_key = ?
          ORDER BY ts_utc DESC, rowid DESC LIMIT 1
        `).get(String(scope), dKey);
        if (last?.status === 'disputed' && extractRowDecisionValue(last) === dVal && blocksMe(last)) {
          return { inserted: false, disputed: true, id: last.id, versionAction: 'disputed_kept' };
        }
        const newId = insertNewRow('current');
        return { inserted: true, id: newId, supersededId: null, versionAction: 'created' };
      }

      // Statement level: the same person repeating the same sentence in the same scope is one memory.
      const existing = this.db
        .prepare("SELECT id, ts_utc, actor, scope, source, origin, platform, speaker_id, speaker_role FROM events WHERE scope = ? AND content_hash = ? AND status IN ('current', 'active')")
        .all(String(scope), cHash).find((row) => sameSubject(row) || sameOldRow(row));
      if (existing) {
        touch(existing.id);
        // Not linked to the message id: who wrote the old row stays unknown.
        return { inserted: false, duplicateOf: existing.id, id: existing.id, ...(sameSubject(existing) ? {} : { unlinked: true }) };
      }
      // Marked wrong once: the sentence stays out until that row is confirmed or deleted. Another
      // person known by id may still say it for themselves; without ids the block covers everyone.
      const norm = stripForMeaning(cleanContent);
      const disputed = this.db
        .prepare("SELECT id, actor, scope, source, origin, content, content_hash, meta_json, platform, speaker_id, speaker_role FROM events WHERE scope = ? AND status = 'disputed'")
        .all(String(scope))
        .filter((row) => parseMeta(row.meta_json).disputeReason !== 'repeats_deleted')
        .find((row) => (row.content_hash === cHash || (norm.length >= 4 && stripForMeaning(row.content) === norm))
          && blocksMe(row));
      if (disputed) return { inserted: false, disputed: true, id: disputed.id };

      const evId = insertNewRow(normalizedStatus);
      return { inserted: true, id: evId };
    };

    // One writer owns the dedupe lookup, event row, FTS row and version transition.
    return this._tx(() => {
      const receipt = writeEvent();
      if (msgId && receipt.id && !receipt.duplicateMessage && !receipt.unlinked) {
        this.db.prepare('INSERT INTO event_messages (scope, message_id, event_id, ts_utc) VALUES (?, ?, ?, ?)')
          .run(String(scope), msgId, receipt.id, ts);
      }
      return receipt;
    });
  }

  /** All or nothing; nests inside a caller's transaction. */
  _tx(fn) {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT dhma_write' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec(nested ? 'RELEASE dhma_write' : 'COMMIT');
      return result;
    } catch (error) {
      // Some I/O failures already rolled back SQLite's transaction.
      if (this.db.isTransaction) {
        try { this.db.exec(nested ? 'ROLLBACK TO dhma_write; RELEASE dhma_write' : 'ROLLBACK'); } catch {}
      }
      throw error;
    }
  }

  /** Was the memory of this message marked wrong or deleted? Its text must not be summarised again. */
  isWithheld(scope, messageId) {
    const row = this.db.prepare(`
      SELECT m.event_id, e.status FROM event_messages m LEFT JOIN events e ON e.id = m.event_id WHERE m.scope = ? AND m.message_id = ?
    `).get(String(scope ?? ''), String(messageId ?? ''));
    return Boolean(row) && (row.event_id === null || row.status === 'disputed');
  }

  _withheldSentences(scope, derivedFrom) {
    const st = this.db.prepare("SELECT * FROM events WHERE scope = ? AND status = 'disputed'");
    return [...new Set([String(scope), derivedFrom?.conversation].filter(Boolean))].flatMap((sc) => {
      const found = st.all(sc).filter((row) => parseMeta(row.meta_json).disputeReason !== 'repeats_deleted');
      const people = found.length > 0 ? this._people(sc) : [];
      return found.map((row) => this._withNames(row, people));
    });
  }

  _people(scope) {
    return this.db.prepare('SELECT DISTINCT speaker_id, actor FROM events WHERE scope = ? AND speaker_id IS NOT NULL').all(scope);
  }

  /** The row plus every name its speaker, and everyone else in the scope, has been written under. */
  _withNames(row, people = this._people(row.scope)) {
    const names = new Set([row.actor, ...people.filter((p) => row.speaker_id && p.speaker_id === row.speaker_id).map((p) => p.actor)]);
    if (row.speaker_role === 'owner' || isOwnerSpeaking(row)) names.add('主人');
    if (isSelf(row)) names.add('Denia');
    const others = ['主人', 'Denia', ...people.map((p) => p.actor)].filter((n) => !names.has(n));
    return { ...row, names: isSummary(row) ? [] : [...names], others: isSummary(row) ? [] : others };
  }

  /** A digest of many lines loses only the lines that repeat something marked wrong. */
  _withoutWithheldLines(content, row) {
    if (!content.includes('\n') || !isSummary(row)) return content;
    const wrong = this._withheldSentences(row.scope, row.derivedFrom);
    if (wrong.length === 0) return content;
    return content.split('\n').filter((line) => !wrong.some((w) => repeatsSentence(line, w))).join('\n') || content;
  }

  /** Live summaries that repeat this row's sentence, in its scope or copied elsewhere from it. */
  _summariesRepeating(from) {
    const row = this._withNames(from);
    return this.db.prepare(`
      SELECT * FROM events WHERE scope IN (?, 'owner_private') AND source IN (?, ?) AND status NOT IN ('disputed', 'superseded')
    `).all(row.scope, ROTATION_SOURCE, HANDOFF_SOURCE).filter((s) => s.id !== row.id && isSummary(s)
      && (s.scope === row.scope || parseMeta(s.meta_json).derivedFrom?.conversation === row.scope)
      && String(s.content).split('\n').some((line) => repeatsSentence(line, row)));
  }

  /**
   * Other copies of the same sentence in the same scope: by the same person (punctuation, merged rows),
   * by Denia repeating it, or in a row from before ids were recorded under the same name.
   */
  _sameSentence(row) {
    const norm = stripForMeaning(row.content);
    if (norm.length < 4 || isSummary(row)) return [];
    const same = (r) => subjectKey(r) === subjectKey(row)
      || (norm.length >= 6 && (isSelf(r) || (!r.speaker_role && !r.origin && r.actor === row.actor)));
    return this.db.prepare("SELECT * FROM events WHERE scope = ? AND decision_key IS NULL AND status IN ('current', 'active', 'merged', 'archived')").all(row.scope)
      .filter((r) => r.id !== row.id && !isSummary(r) && same(r) && stripForMeaning(r.content) === norm);
  }

  _setContent(r, content, meta) {
    this.db.prepare('UPDATE events SET content = ?, content_hash = ?, meta_json = ? WHERE id = ?').run(content, hashContent(content), JSON.stringify(meta), r.id);
    this.db.prepare('UPDATE events_fts SET tokens = ? WHERE event_id = ?').run(tokenizeForFts(`${r.actor} ${content} ${r.decision_key || ''}`), r.id);
  }

  /** Take the lines that repeat `row` out of a multi-line digest. False when it has no other lines. */
  _cutLines(digest, from, { keepForRestore }) {
    const row = this._withNames(from);
    const lines = String(digest.content).split('\n');
    const kept = lines.filter((line) => !repeatsSentence(line, row));
    if (lines.length < 2 || kept.length === 0 || kept.length === lines.length) return false;
    const meta = parseMeta(digest.meta_json);
    if (keepForRestore) meta.withheldLines = [...(meta.withheldLines || []), { via: row.id, lines: lines.filter((line) => repeatsSentence(line, row)) }];
    this._setContent(digest, kept.join('\n'), meta);
    return true;
  }

  _markDisputed(r, reason, via = null) {
    const meta = parseMeta(r.meta_json);
    if (r.status !== 'disputed') meta.beforeDispute = { status: r.status, confidence: r.confidence, weight: r.weight };
    delete meta.confirmed;
    meta.disputeReason = reason;
    if (via) meta.disputedVia = via;
    meta.disputedAt = Date.now();
    this.db.prepare(`
      UPDATE events
      SET status = 'disputed',
          confidence = MIN(confidence, 0.2),
          weight = MIN(weight, 0.1),
          meta_json = ?
      WHERE id = ?
    `).run(JSON.stringify(meta), r.id);
  }

  /** Platform messages behind an event, oldest first. */
  messagesOf(id) {
    const rows = this.db.prepare('SELECT message_id AS messageId, ts_utc AS tsUtc FROM event_messages WHERE event_id = ? ORDER BY ts_utc, message_id').all(id);
    if (!rows.length) return rows;
    let eventRow = null;
    try { eventRow = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id); } catch {}
    if (eventRow && this.isHiddenRow(eventRow)) return [];
    return rows.filter((r) => !this._m4Hidden({
      key: this._m4KeyForScope(eventRow?.scope),
      messageId: String(r.messageId ?? ''),
      at: Number(r.tsUtc) || Number(eventRow?.ts_utc) || 0,
      text: String(eventRow?.content ?? ''),
    }));
  }

  /**
   * Explicit confirmation: the only way a statement becomes a confirmed fact, and the way back from
   * 'disputed'. Only the owner, or the person who said it, can confirm, and with a message of its own:
   * saying the sentence again, recalling it or summarising it is not confirmation.
   */
  confirmById(id, { speakerId = null, speakerRole = null, messageId = null, tsUtc = Date.now() } = {}) {
    const no = (reason) => ({ ok: false, updated: 0, reason });
    return this._tx(() => {
      const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id);
      if (!row) return no('not_found');
      if (!['current', 'active', 'disputed'].includes(row.status)) return no('not_live');
      const by = String(speakerId ?? '').trim();
      const msgId = realMessageId(messageId);
      if (!by || !msgId) return no('evidence_missing');
      const bySpeaker = speakerRole === 'other' && !isSummary(row) && row.speaker_id === by;
      if (speakerRole !== 'owner' && !bySpeaker) return no('not_allowed');
      if (this.messagesOf(id).some((m) => m.messageId === msgId)) return no('same_message');
      if (row.decision_key && row.status === 'disputed' && this.now(row.decision_key, { scope: row.scope })) return no('newer_value_exists');
      const restore = (r, extra, fallback) => {
        const meta = parseMeta(r.meta_json);
        const before = meta.beforeDispute;
        for (const k of ['beforeDispute', 'disputeReason', 'disputedAt', 'disputedVia']) delete meta[k];
        this.db.prepare('UPDATE events SET status = ?, confidence = ?, weight = ?, meta_json = ? WHERE id = ?')
          .run(fallback || before?.status || 'current', Number(before?.confidence ?? r.confidence), Number(before?.weight ?? r.weight), JSON.stringify({ ...meta, ...extra }), r.id);
      };
      restore(row, { confirmed: { by, role: speakerRole, messageId: msgId, at: Number(tsUtc) } }, 'current');
      // What was withheld only because of this row comes back with it.
      const others = this.db.prepare("SELECT * FROM events WHERE scope IN (?, 'owner_private') AND status = 'disputed'").all(row.scope);
      for (const r of others) if (parseMeta(r.meta_json).disputedVia === id) restore(r, {});
      const cut = this.db.prepare("SELECT * FROM events WHERE scope IN (?, 'owner_private') AND meta_json LIKE '%withheldLines%'").all(row.scope);
      for (const r of cut) {
        const meta = parseMeta(r.meta_json);
        const back = meta.withheldLines.filter((w) => w.via === id).flatMap((w) => w.lines);
        meta.withheldLines = meta.withheldLines.filter((w) => w.via !== id);
        if (back.length > 0) this._setContent(r, [r.content, ...back].join('\n'), meta);
      }
      return { ok: true, updated: 1, id };
    });
  }

  /**
   * Return the current valid event for a decision_key (scoped when scope is supplied).
   */
  now(decisionKey, { scope = null } = {}) {
    const dKey = String(decisionKey ?? '').trim();
    if (!dKey) return null;
    const row = scope
      ? this.db.prepare(`
          SELECT * FROM events
          WHERE scope = ? AND decision_key = ? AND status IN ('current', 'active')
          ORDER BY ts_utc DESC, rowid DESC
          LIMIT 1
        `).get(String(scope), dKey)
      : this.db.prepare(`
          SELECT * FROM events
          WHERE decision_key = ? AND status IN ('current', 'active')
          ORDER BY ts_utc DESC, rowid DESC
          LIMIT 1
        `).get(dKey);
    if (!row) return null;
    if (this.isHiddenRow(row)) return null;
    return {
      ...row,
      decisionValue: extractRowDecisionValue(row),
    };
  }

  /**
   * Walk backward along the superseded_by chain up to maxHops (default 5),
   * returning old->new transitions with timestamps and original snippets.
   */
  why(decisionKey, { scope = null, maxHops = 5 } = {}) {
    const dKey = String(decisionKey ?? '').trim();
    if (!dKey) return [];
    const cap = Math.max(1, Math.min(20, Math.floor(Number(maxHops) || 5)));

    let cursor = scope
      ? this.db.prepare(`
          SELECT * FROM events
          WHERE scope = ? AND decision_key = ?
          ORDER BY (status IN ('current', 'active')) DESC, ts_utc DESC, rowid DESC
          LIMIT 1
        `).get(String(scope), dKey)
      : this.db.prepare(`
          SELECT * FROM events
          WHERE decision_key = ?
          ORDER BY (status IN ('current', 'active')) DESC, ts_utc DESC, rowid DESC
          LIMIT 1
        `).get(dKey);

    if (!cursor) return [];
    const chain = [];
    const visited = new Set();
    let prevStmt = scope
      ? this.db.prepare('SELECT * FROM events WHERE scope = ? AND superseded_by = ? ORDER BY ts_utc DESC, rowid DESC LIMIT 1')
      : this.db.prepare('SELECT * FROM events WHERE superseded_by = ? ORDER BY ts_utc DESC, rowid DESC LIMIT 1');

    for (let hop = 0; hop <= cap && cursor; hop++) {
      if (visited.has(cursor.id)) break;
      visited.add(cursor.id);
      if (this.isHiddenRow(cursor)) break;
      chain.push({
        id: cursor.id,
        scope: cursor.scope,
        actor: cursor.actor,
        tsUtc: cursor.ts_utc,
        lastSeenAt: cursor.last_seen_at || cursor.ts_utc,
        status: cursor.status,
        supersededBy: cursor.superseded_by || null,
        supersededAt: cursor.superseded_at || null,
        decisionKey: cursor.decision_key,
        decisionValue: extractRowDecisionValue(cursor),
        snippet: String(cursor.content ?? '').slice(0, 120),
      });
      if (chain.length > cap) break;
      cursor = scope ? prevStmt.get(String(scope), cursor.id) : prevStmt.get(cursor.id);
    }
    return chain.reverse(); // chronological old -> current
  }

  /**
   * Expire turn-scoped preferences when a conversation/session ends.
   */
  expireTurnScope(scope, scopeId, nowMs = Date.now()) {
    if (!scope || !scopeId) return { updated: 0 };
    const res = this.db.prepare(`
      UPDATE events
      SET expires_at = MIN(COALESCE(expires_at, ?), ?)
      WHERE scope = ? AND pref_scope = 'turn' AND scope_id = ? AND status IN ('current', 'active')
    `).run(nowMs, nowMs, String(scope), String(scopeId));
    return { updated: Number(res?.changes || 0) };
  }

  /**
   * Instant negative-feedback downranking when user says "you remembered wrong".
   */
  disputeById(id, reason = 'user_corrected') {
    return this._tx(() => {
      const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id);
      if (!row) return { ok: false, updated: 0 };
      // Copies and summaries of the sentence go with it, otherwise it would come back through them.
      const summaries = this._summariesRepeating(row);
      const copies = this._sameSentence(row);
      this._markDisputed(row, reason);
      for (const r of copies) this._markDisputed(r, 'repeats_disputed', id);
      for (const r of summaries) if (!this._cutLines(r, row, { keepForRestore: true })) this._markDisputed(r, 'repeats_disputed', id);
      return { ok: true, updated: 1, id, summaries: summaries.map((r) => r.id) };
    });
  }

  /**
   * Hard delete for explicit user deletion requests (never replaced by decay).
   */
  deleteById(id) {
    return this._tx(() => {
      const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id);
      if (!row) return { ok: true, deleted: 0, summaries: [] };
      const linked = this.db.prepare("SELECT * FROM events WHERE scope IN (?, 'owner_private') AND (meta_json LIKE '%disputedVia%' OR meta_json LIKE '%withheldLines%')").all(row.scope);
      for (const r of linked) {
        const meta = parseMeta(r.meta_json);
        if (!meta.withheldLines?.some((w) => w.via === id)) continue;
        this._setContent(r, r.content, { ...meta, withheldLines: meta.withheldLines.filter((w) => w.via !== id) });
      }
      const marked = linked.filter((r) => r.status === 'disputed' && parseMeta(r.meta_json).disputedVia === id);
      const summaries = [...this._summariesRepeating(row), ...marked.filter(isSummary)];
      const copies = [...this._sameSentence(row), ...marked.filter((r) => !isSummary(r))];
      // Deleted outright: only what is this sentence and nothing else. A digest loses those lines; a longer
      // summary, or a row that may be a namesake's from before ids were recorded, is withheld instead.
      const named = this._withNames(row);
      const gone = [row];
      for (const r of copies) {
        if (row.speaker_id && !r.speaker_id) this._markDisputed(r, 'repeats_deleted', id);
        else gone.push(r);
      }
      for (const r of summaries) {
        if (this._cutLines(r, row, { keepForRestore: false })) continue;
        if (isNearly(r.content, named)) gone.push(r);
        else this._markDisputed(r, 'repeats_deleted', id);
      }
      for (const r of gone) {
        this.db.prepare('UPDATE event_messages SET event_id = NULL WHERE event_id = ?').run(r.id);
        this.db.prepare('DELETE FROM events WHERE id = ?').run(r.id);
        this.db.prepare('DELETE FROM events_fts WHERE event_id = ?').run(r.id);
        this.db.prepare('DELETE FROM links WHERE src = ? OR dst = ?').run(r.id, r.id);
      }
      return { ok: true, deleted: gone.length, summaries: summaries.map((r) => r.id) };
    });
  }

  /**
   * Inverse document frequency per word, over all memories. The word list lives in temp: nothing is written to the
   * database. Only counts of frequent words are kept: those are slow to read and one more memory does not change them.
   */
  _idf(tokens) {
    if (!this._terms || Date.now() - this._terms.at > TERM_CACHE_MS) {
      this.db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS temp.dhma_terms USING fts5vocab(main, events_fts, row)');
      this._terms = { at: Date.now(), counted: Number(this.db.prepare('SELECT COUNT(*) AS n FROM events').get().n), last: this._lastRow(), df: new Map() };
    }
    const { counted, last, df } = this._terms;
    const total = Math.max(1, counted + this._lastRow() - last);
    const st = this.db.prepare('SELECT doc FROM temp.dhma_terms WHERE term = ?');
    const info = new Map(tokens.map((t) => {
      const n = df.get(t) ?? Number(st.get(t)?.doc || 0);
      if (n >= TERM_CACHE_MIN) df.set(t, n);
      return [t, { seen: n > 0, common: n > Math.max(20, total * this.tune.commonShare), idf: Math.log(1 + (Math.max(total, n) - n + 0.5) / (n + 0.5)) }];
    }));
    return { info, total };
  }

  _lastRow() {
    return Number(this.db.prepare('SELECT MAX(rowid) AS n FROM events').get().n || 0);
  }

  _match(tokens, { scope, scopeClause, statusFilter, nowMs, cooldownMs, minWeight, liveWindowMs }, order, limit) {
    // CROSS JOIN: start from the matches, not from every row of the scope.
    return this.db.prepare(`
      SELECT e.* FROM events_fts f CROSS JOIN events e ON e.id = f.event_id
      WHERE events_fts MATCH ? AND ${scopeClause} AND ${statusFilter}
        AND (e.status = 'superseded' OR (e.weight >= ? AND e.ts_utc <= ? AND (e.last_mentioned_at = 0 OR e.last_mentioned_at <= ?)))
      ORDER BY ${order} LIMIT ${limit}
    `).all(tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR '), String(scope),
      Number(minWeight) || 0, liveWindowMs > 0 ? nowMs - liveWindowMs : Number.MAX_SAFE_INTEGER, nowMs - cooldownMs);
  }

  /**
   * Which rows are considered and how well a row matches (0-1).
   * 'legacy': the first 60 matches in storage order, that is the oldest ones, by share of matched words.
   * 'balanced': the 60 best matches and the 30 newest, by how much information the matched words carry;
   * words that occur everywhere are ignored, and a query made only of those recalls nothing.
   */
  _pool(ranking, qTokens, where) {
    if (ranking !== 'balanced') {
      const rows = this.db.prepare(`
        SELECT e.*
        FROM events_fts f
        JOIN events e ON e.id = f.event_id
        WHERE events_fts MATCH ?
          AND ${where.scopeClause}
          AND ${where.statusFilter}
        ${ranking === 'ranked' ? 'ORDER BY bm25(events_fts), f.rowid DESC' : ''}
        LIMIT 60
      `).all(qTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR '), String(where.scope));
      return { rows, match: (hits) => hits.length / Math.max(1, qTokens.length), settle: false };
    }
    const { info, total } = this._idf(qTokens);
    // Words nobody ever used are mostly bigrams across a word boundary: they cannot match and do not count.
    const telling = qTokens.filter((t) => info.get(t).seen && !info.get(t).common);
    if (telling.length === 0) return { rows: [], match: () => 0, settle: true };
    const byId = new Map();
    for (const [order, limit] of [['bm25(events_fts)', this.tune.relevantPool], ['f.rowid DESC', this.tune.recentPool]]) {
      if (limit > 0) for (const row of this._match(telling, where, order, limit)) byId.set(row.id, row);
    }
    const value = (t) => (telling.includes(t) ? info.get(t).idf : 0);
    const full = telling.map(value).sort((a, b) => b - a).slice(0, this.tune.topTerms).reduce((a, v) => a + v, 0);
    const least = this.tune.minInfo * Math.log(Math.max(2, total));
    const match = (hits) => {
      const got = hits.reduce((a, t) => a + value(t), 0);
      return got < least ? -1 : Math.min(1, got / full);
    };
    return { rows: [...byId.values()], match, settle: true };
  }

  /**
   * What is shown when several memories are about one thing. No row is changed.
   * - The same statement said again: only the latest. Denia repeating someone gives way to that person.
   * - A later sentence that takes an older one back, by the same person, or by the owner towards Denia or in the
   *   owner's own words: the older one is not shown.
   * - Anything less clear: both stay, and the older one is marked as older.
   */
  _settle(scored) {
    const said = (r) => !r.conflictNote && !r.decision_key;
    const asks = (r) => /[?？]\s*$/.test(r.content);
    const byOwner = (r) => r.speaker_role === 'owner' || isOwnerSpeaking(r);
    // Everything about one row once: the pairs below are many.
    const facts = scored.filter(said).map((row) => ({
      row, words: new Set(tokenizeForFts(stripForMeaning(row.content)).split(' ').filter(Boolean)), key: statementKey(row.content),
      who: subjectKey(row), asks: asks(row), self: isSelf(row), derived: isOwnOrDerived(row), owner: byOwner(row), maybe: MAYBE_CORRECTS.test(row.content),
    }));
    const gone = new Set();
    const older = new Set();
    for (const a of facts) {
      const r = a.row;
      for (const b of facts) {
        const o = b.row;
        if (a === b || gone.has(o.id) || a.asks !== b.asks) continue;
        const samePerson = a.who === b.who;
        const later = o.ts_utc > r.ts_utc || (o.ts_utc === r.ts_utc && o.id > r.id);
        const mayCorrect = later && !b.derived && !b.asks && (samePerson || b.owner);
        let hide = a.key === b.key && ((samePerson && later) || (a.self && !b.derived))
          && sameStatement(r.content, o.content, { turned: !samePerson });
        let shared = 0;
        if (!hide && mayCorrect) {
          for (const t of a.words) if (b.words.has(t)) shared += 1;
          hide = shared > 0 && b.maybe && takesBack(r.content, o.content, { turned: !samePerson });
        }
        if (hide) {
          gone.add(r.id);
          o.score = Math.max(o.score, r.score);
          break;
        }
        if (shared >= 2 && ((b.maybe && shared / a.words.size >= RELATED) || shared / (a.words.size + b.words.size - shared) >= REWORDED)) {
          older.add(r.id);
          o.score = Math.max(o.score, r.score - 0.01); // side by side, so that neither is read alone
        }
      }
    }
    // "说错了，是周五" names nothing it corrects. It is shown with what was said just before, which stays.
    const next = this.db.prepare(`
      SELECT * FROM events WHERE scope = ? AND status = 'current' AND ts_utc > ? AND ts_utc <= ? ORDER BY ts_utc LIMIT 20
    `);
    const left = scored.filter((r) => !gone.has(r.id)).sort((a, b) => b.score - a.score);
    for (const r of left.slice(0, 8)) {
      if (!said(r)) continue;
      const fix = next.all(r.scope, r.ts_utc, r.ts_utc + RETRACT_MS).find((o) => !this.isHiddenRow(o) && RETRACT_RE.test(o.content) && !asks(o)
        && (subjectKey(o) === subjectKey(r) || (isSelf(r) && byOwner(o))));
      if (fix && fix.content !== r.content) r.conflictNote = `（随后更正：${String(fix.content).slice(0, 40)}）`;
      else if (older.has(r.id)) r.conflictNote = '（较早的一条）';
    }
    return left;
  }

  /**
   * Retrieve relevant current events with hard scope isolation, session dedup,
   * anti-nagging cooldown, preference layering (turn > project > long),
   * superseded conflict fallback, and strict char/count budget.
   */
  retrieve(query, {
    scope,
    allowGlobal = false,
    nowMs = Date.now(),
    limit = 3,
    maxChars = 400,
    cooldownMs = 6 * 3600 * 1000,
    excludeIds = [],
    minOverlap = 1,
    versioningShadow = false,
    currentScopeId = null,
    currentProjectId = null,
    // Phase 2 (off unless the caller opts in; with all three at defaults behaviour is unchanged).
    associative = false,
    minWeight = 0,
    hopDecay = 0.6,
    maxHops = 2,
    // Max share (0-1) of the injected text that may be the owner's own words (null = no cap).
    ownerShareCap = null,
    ranking = 'legacy', // or 'balanced', see _pool()
    liveWindowMs = 0, // memories this fresh are still in the conversation itself; > 0 also skips the query's own sentence
    lineMax = 50, // measured: 50 keeps the average block at the legacy size (141.6 vs 141.6 chars, 300 real queries)
  } = {}) {
    if (!scope || !String(query ?? '').trim()) {
      return { events: [], promptBlock: '', totalChars: 0 };
    }
    const qTokens = tokenizeForFts(query).split(/\s+/).filter(Boolean);
    if (qTokens.length === 0) {
      return { events: [], promptBlock: '', totalChars: 0 };
    }
    const excludeSet = new Set((excludeIds || []).map(String));
    const scopeClause = allowGlobal ? "(e.scope = ? OR e.scope = 'global')" : 'e.scope = ?';

    // When versioningShadow is true, preserve legacy V11 retrieval identically (0 change to injection).
    const statusFilter = versioningShadow
      ? "e.status IN ('current', 'active')"
      : "e.status IN ('current', 'active', 'superseded')";

    const queryHash = hashContent(query);
    // What was just said is in front of the model already; giving it back as a memory is an echo.
    const isLive = (row) => liveWindowMs > 0 && (row.content_hash === queryHash || nowMs - row.ts_utc < liveWindowMs);
    const pool = this._pool(ranking, qTokens, { scope, scopeClause, statusFilter, nowMs, cooldownMs, minWeight, liveWindowMs });

    const relevance = pool.settle ? this.tune.relevance : 2;
    const qSet = new Set(qTokens);
    const scoredById = new Map();

    const isExpiredTurn = (row) => {
      if (row.pref_scope !== 'turn') return false;
      if (row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) > 0 && nowMs >= Number(row.expires_at)) {
        return true;
      }
      if (currentScopeId && row.scope_id && String(row.scope_id) !== String(currentScopeId)) {
        return true;
      }
      return false;
    };

    const isOutOfProjectScope = (row) => {
      if (row.pref_scope !== 'project' || !currentProjectId || !row.scope_id) return false;
      return String(row.scope_id) !== String(currentProjectId);
    };

    for (const row of pool.rows) {
      if (this.isHiddenRow(row)) continue; // M4: sealed/forgotten rows never enter retrieval
      const evTokens = tokenizeForFts(`${row.actor} ${row.content} ${row.decision_key || ''}`).split(/\s+/).filter(Boolean);
      const hits = evTokens.filter((t) => qSet.has(t));
      const overlap = hits.length;
      const match = pool.match(hits);
      if (overlap < minOverlap || match < 0) continue;

      if (!versioningShadow && row.status === 'superseded') {
        // Conflict fallback: never speak superseded value as current; resolve current row for the same (scope, decision_key).
        if (!row.decision_key) continue;
        const cur = this.now(row.decision_key, { scope: row.scope });
        if (!cur || excludeSet.has(cur.id)) continue;
        if (isExpiredTurn(cur) || isOutOfProjectScope(cur)) continue;
        const ageDays = Math.max(0, (nowMs - cur.ts_utc) / (24 * 3600 * 1000));
        const recency = 1 / (1 + ageDays / 14);
        const score = match * relevance + Number(cur.weight) * 0.5 + Number(cur.confidence) * 0.5 + recency * 0.5 + 0.25;
        const tier = PREF_SCOPE_RANK[cur.pref_scope] || 0;
        const existing = scoredById.get(cur.id);
        const curVal = cur.decisionValue ?? extractRowDecisionValue(cur);
        const note = `（原记录 #${row.id} 已改为 ${curVal}，事件 #${cur.id}）`;
        if (!existing || score > existing.score) {
          scoredById.set(cur.id, {
            ...cur,
            score,
            overlap,
            tier,
            supersededFromId: row.id,
            conflictNote: note,
          });
        }
        continue;
      }

      if (excludeSet.has(row.id) || isLive(row)) continue;
      if (row.last_mentioned_at > 0 && (nowMs - row.last_mentioned_at) < cooldownMs) continue;
      if (!versioningShadow && (isExpiredTurn(row) || isOutOfProjectScope(row))) continue;
      if (Number(row.weight) < minWeight) continue;

      const ageDays = Math.max(0, (nowMs - row.ts_utc) / (24 * 3600 * 1000));
      // An import or summary date is not an event date, so it does not make a memory recent.
      const recency = pool.settle && timeNote(row) ? 0 : 1 / (1 + ageDays / 14);
      const kindBoost = associative ? (KIND_BOOST[row.event_kind] || 0) : 0;
      const score = match * relevance + Number(row.weight) * 0.5 + Number(row.confidence) * 0.5 + recency * (pool.settle ? this.tune.recency : 0.5) + kindBoost;
      const tier = versioningShadow ? 0 : (PREF_SCOPE_RANK[row.pref_scope] || 0);
      const existing = scoredById.get(row.id);
      if (!existing) {
        scoredById.set(row.id, { ...row, score, overlap, tier, conflictNote: '' });
      }
    }

    // Phase 2 multi-hop: walk 'entity' links from the strongest direct hits, same scope only,
    // each hop scaled by hopDecay so an associated memory never outranks an equally good direct one.
    const eligibleNeighbour = (row) => {
      if (!row) return false;
      if (row.scope !== String(scope) && !(allowGlobal && row.scope === 'global')) return false;
      if (!['current', 'active'].includes(row.status)) return false;
      if (excludeSet.has(row.id) || isLive(row)) return false;
      if (row.last_mentioned_at > 0 && (nowMs - row.last_mentioned_at) < cooldownMs) return false;
      if (Number(row.weight) < minWeight) return false;
      if (row.pref_scope === 'turn' || row.pref_scope === 'project') return false;
      if (this.isHiddenRow(row)) return false;
      return true;
    };
    if (associative && scoredById.size > 0) {
      const hops = Math.max(0, Math.min(3, Math.floor(Number(maxHops) || 0)));
      let frontier = Array.from(scoredById.values()).sort((a, b) => b.score - a.score).slice(0, 5);
      for (let hop = 1; hop <= hops && frontier.length > 0; hop++) {
        const next = [];
        for (const parent of frontier) {
          for (const nb of this.linkedEvents(parent.id, 'entity', { limit: 8 })) {
            if (!eligibleNeighbour(nb)) continue;
            const score = parent.score * hopDecay * Math.min(1, Number(nb.link_strength) || 1);
            const prev = scoredById.get(nb.id);
            if (prev && prev.score >= score) continue;
            const item = { ...nb, score, overlap: 0, tier: 0, conflictNote: '', via: parent.id, hop };
            delete item.link_strength;
            scoredById.set(nb.id, item);
            next.push(item);
          }
        }
        frontier = next.sort((a, b) => b.score - a.score).slice(0, 5);
      }
    }

    const scoredBase = Array.from(scoredById.values()).filter((r) => !this.isHiddenRow(r));
    const scored = pool.settle ? this._settle(scoredBase) : scoredBase;
    scored.sort((a, b) => (b.tier - a.tier) || (b.score - a.score));

    const plainHeader = '【背景备忘（仅当话题自然相关或对方问起时参考，不必硬提）】\n';
    const header = '【背景备忘（相关才参考，不必硬提；你自己说过的和摘要只是当时的说法，不算证据）】\n'; // the longer one: budget
    const ownerCap = (ownerShareCap !== null && ownerShareCap !== undefined
      && Number.isFinite(Number(ownerShareCap)) && Number(ownerShareCap) > 0 && Number(ownerShareCap) < 1)
      ? Number(ownerShareCap) : null;
    // A takeover digest counts as owner text here, as before: it is the owner's own conversation.
    const isOwnerRow = (r) => isOwnerSpeaking(r) || (r.scope === 'owner_private' && r.source === HANDOFF_SOURCE);
    // One memory = one line, so its text cannot open a line under someone else's name.
    const oneLine = (s) => String(s ?? '').replace(/\s*[\r\n\u0085\u2028\u2029]+\s*/g, ' / ').replace(/→/g, '->');
    const picked = [];
    const lines = [];
    const shownIds = new Set();
    let usedChars = header.length;

    const clip = (s, n) => {
      const t = oneLine(s)
        .replace(/https?:\/\/\S+/g, '[链接]')
        .replace(/\[CQ:[^\]]*\]/g, '')
        .trim();
      return t.length > n ? `${t.slice(0, n - 1)}…` : t;
    };
    // An old line says which day it is from; without it "tonight" or "just now" reads as today.
    const dayOf = (ms) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/London' });
    const today = dayOf(nowMs);
    const datedNote = (r) => {
      const day = dayOf(r.ts_utc);
      const note = timeNote(r);
      if (note) return ` (${day.slice(0, 4) === today.slice(0, 4) ? day.slice(5) : day}${note})`;
      return day === today ? '' : ` (${day.slice(0, 4) === today.slice(0, 4) ? day.slice(5) : day})`;
    };
    const plainLine = (item) => {
      // Associative mode trims long single memories (links, multi-line notices) so pairing stays
      // inside the same average budget as the legacy block.
      const base = `- ${displayName(item)}: ${associative ? clip(item.content, lineMax) : oneLine(item.content)}${datedNote(item)}`;
      return item.conflictNote ? `${base}${oneLine(item.conflictNote)}` : base;
    };
    // Phase 2 episode view: show a hit together with the message it answered / that answered it,
    // so a bare "好啊" becomes a whole exchange. Falls back to the plain line when over budget.
    const pairedLine = (item) => {
      if (!associative || item.conflictNote) return null;
      // Only short hits need their partner to make sense; long ones stand alone.
      if (String(item.content ?? '').trim().length > 24) return null;
      const nbs = this.linkedEvents(item.id, 'context', { limit: 4 })
        .filter((r) => !shownIds.has(r.id) && r.scope === item.scope && !excludeSet.has(r.id) && !isLive(r) && ['current', 'active'].includes(r.status) && !this.isHiddenRow(r));
      if (nbs.length === 0) return null;
      const pick = isSelf(item)
        ? nbs.filter((r) => r.ts_utc <= item.ts_utc).sort((a, b) => b.ts_utc - a.ts_utc)[0]
        : nbs.filter((r) => r.ts_utc >= item.ts_utc).sort((a, b) => a.ts_utc - b.ts_utc)[0];
      if (!pick) return null;
      const [first, second] = pick.ts_utc <= item.ts_utc ? [pick, item] : [item, pick];
      // The partner is context only, so it gets the smaller share of the budget.
      const firstMax = first.id === item.id ? 60 : 30;
      const secondMax = second.id === item.id ? 60 : 30;
      const a = clip(first.content, firstMax);
      const b = clip(second.content, secondMax);
      return {
        line: `- ${displayName(first)}: ${a} → ${displayName(second)}: ${b}${datedNote(second)}`,
        partnerId: pick.id,
        derived: isOwnOrDerived(first) || isOwnOrDerived(second),
        chars: a.length + b.length,
        ownerChars: (isOwnerRow(first) ? a.length : 0) + (isOwnerRow(second) ? b.length : 0),
      };
    };
    // Owner share accounting (counts only the message text that is shown, not labels).
    const plainCharsOf = (item) => (associative ? clip(item.content, lineMax) : String(item.content ?? '')).length + String(item.conflictNote || '').length;
    const unitOfPlain = (item, line) => ({
      item, line, ids: [item.id], derived: isOwnOrDerived(item), chars: plainCharsOf(item), ownerChars: isOwnerRow(item) ? plainCharsOf(item) : 0,
    });
    const unitOfPair = (item, p) => ({
      item, line: p.line, ids: [item.id, p.partnerId], chars: p.chars, ownerChars: p.ownerChars, derived: p.derived,
    });
    const units = [];

    for (const item of scored) {
      if (picked.length >= limit) break;
      if (shownIds.has(item.id)) continue;
      const paired = pairedLine(item);
      if (paired && usedChars + paired.line.length + 2 <= maxChars) {
        picked.push(item);
        lines.push(paired.line);
        units.push(unitOfPair(item, paired));
        shownIds.add(item.id);
        shownIds.add(paired.partnerId);
        usedChars += paired.line.length + 1;
        continue;
      }
      let line = plainLine(item);
      if (usedChars + line.length + 2 <= maxChars) {
        picked.push(item);
        lines.push(line);
        units.push(unitOfPlain(item, line));
        shownIds.add(item.id);
        usedChars += line.length + 1;
      } else if (!versioningShadow && picked.length === 0) {
        // Keep the highest-priority item by truncating the tail rather than dropping the head.
        const avail = maxChars - header.length - 3;
        if (avail >= 16) {
          line = `${line.slice(0, avail - 1)}…`;
          picked.push(item);
          lines.push(line);
          units.push(unitOfPlain(item, line));
          usedChars += line.length + 1;
        }
        break;
      }
    }

    // The owner's own words may make up at most `ownerShareCap` of what is injected.
    // Drop the lowest-ranked owner-bearing entries until the cap holds, then refill the freed
    // slots with entries that add no (or little) owner text. Strict: a block that is all owner
    // text ends up empty rather than over the cap.
    let ownerCapped = 0;
    if (ownerCap !== null && units.length > 0) {
      const sums = () => units.reduce((a, u) => ({ o: a.o + u.ownerChars, t: a.t + u.chars }), { o: 0, t: 0 });
      const over = () => { const s = sums(); return s.t > 0 && s.o / s.t > ownerCap + 1e-9; };
      while (units.length > 0 && over()) {
        let worst = -1;
        for (let i = 0; i < units.length; i++) {
          if (units[i].ownerChars > 0 && (worst < 0 || units[i].item.score < units[worst].item.score)) worst = i;
        }
        if (worst < 0) break;
        const [gone] = units.splice(worst, 1);
        for (const id of gone.ids) shownIds.delete(id);
        ownerCapped += 1;
      }
      if (ownerCapped > 0) {
        const budgetUsed = () => header.length + units.reduce((a, u) => a + u.line.length + 1, 0);
        const inUnits = () => new Set(units.flatMap((u) => u.ids));
        for (const item of scored) {
          if (units.length >= limit) break;
          if (inUnits().has(item.id) || isOwnerRow(item)) continue;
          for (const make of [() => { const p = pairedLine(item); return p ? unitOfPair(item, p) : null; }, () => unitOfPlain(item, plainLine(item))]) {
            const u = make();
            if (!u || budgetUsed() + u.line.length + 2 > maxChars) continue;
            const s = sums();
            if ((s.o + u.ownerChars) / Math.max(1, s.t + u.chars) > ownerCap + 1e-9) continue;
            units.push(u);
            for (const id of u.ids) shownIds.add(id);
            break;
          }
        }
      }
      picked.length = 0;
      lines.length = 0;
      for (const u of units) { picked.push(u.item); lines.push(u.line); }
    }

    const promptBlock = picked.length > 0
      ? `${units.some((u) => u.derived) ? header : plainHeader}${lines.join('\n')}\n\n`
      : '';

    return {
      events: picked,
      promptBlock,
      totalChars: promptBlock.length,
    };
  }

  markMentioned(ids = [], nowMs = Date.now()) {
    const stmt = this.db.prepare('UPDATE events SET last_mentioned_at = ?, mention_count = mention_count + 1 WHERE id = ?');
    for (const id of ids) stmt.run(nowMs, id);
  }

  close() {
    this.db.close();
  }
}
