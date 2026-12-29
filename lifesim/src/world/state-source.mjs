import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const migration = 'world-state-001';
const stateTable = 'canonical_world_state';
const authorityVersion = 'world-authority-002';

function readLegacy(jsonPath) {
  const data = JSON.parse(readFileSync(jsonPath, 'utf8'));
  if (typeof data?.location?.city !== 'string' || !data.location.city.trim()) {
    throw new Error('LEGACY_LOCATION_INVALID');
  }
  if (!Number.isFinite(Date.parse(data.updatedAt))) throw new Error('LEGACY_TIMESTAMP_INVALID');
  return data;
}

function inspect(db, legacy) {
  const wallet = db.prepare('SELECT balance, currency, updated_at FROM virtual_wallet WHERE id = 1').get();
  const lastTransaction = db.prepare(`
    SELECT balance_after FROM virtual_transactions WHERE status = 'completed'
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get();
  const hasCanonicalTable = db.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?')
    .get('table', stateTable);
  const state = hasCanonicalTable
    ? db.prepare('SELECT * FROM canonical_world_state WHERE id = 1').get()
    : null;
  const activeWalk = db.prepare('SELECT active_outing_json FROM life_state WHERE id = 1').get();
  const blockers = [];
  if (!wallet || !Number.isFinite(wallet.balance)) blockers.push('WALLET_UNAVAILABLE');
  if (wallet && legacy.home?.balance !== wallet.balance) blockers.push('WALLET_BALANCE_DIFF');
  if (wallet && legacy.home?.currency !== wallet.currency) blockers.push('WALLET_CURRENCY_DIFF');
  if (wallet && lastTransaction && lastTransaction.balance_after !== wallet.balance) {
    blockers.push('WALLET_LEDGER_DIFF');
  }
  if (legacy.activeTrip != null || activeWalk?.active_outing_json != null) blockers.push('ACTIVE_OUTING');
  const sameSource = state && state.legacy_updated_at === legacy.updatedAt
    && state.location_json === JSON.stringify(legacy.location) && state.active_trip_json === null;
  if (state && !sameSource) blockers.push('CANONICAL_STATE_EXISTS');
  return { wallet, state, blockers };
}

function seedWorld(db,legacy,now,uncertain) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS canonical_world_state (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      location_json TEXT NOT NULL,
      active_trip_json TEXT,
      legacy_updated_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      event_revision INTEGER NOT NULL CHECK(event_revision > 0),
      position_uncertain INTEGER NOT NULL CHECK(position_uncertain IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS lifesim_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO canonical_world_state VALUES (1, ?, NULL, ?, ?, 1, ?)')
    .run(JSON.stringify(legacy.location), legacy.updatedAt, now, uncertain);
  db.prepare('INSERT INTO lifesim_migrations VALUES (?, ?)').run(migration, now);
}

// Only for a locally initialized home. Never reset a migrated location,
// an active journey, an inconsistent wallet, or an unknown position.
export function initializeHomeWorld(db,now) {
  return inWorldTransaction(db,true,()=>{
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(stateTable)) return false;
    const home=db.prepare('SELECT balance,currency FROM virtual_wallet WHERE id=1').get();
    const life=db.prepare('SELECT position_uncertain FROM life_state WHERE id=1').get();
    const fresh={location:{city:'London',atHomeBase:true},updatedAt:now,home};
    if (!life || life.position_uncertain || inspect(db,fresh).blockers.length) throw Error('WORLD_HOME_UNVERIFIED');
    seedWorld(db,fresh,now,0);
    return true;
  });
}

export function migrateLegacyJson({ jsonPath, dbPath, apply = false, now = new Date().toISOString() }) {
  const legacy = readLegacy(jsonPath);
  if (!statSync(dbPath).isFile()) throw new Error('EXISTING_DATABASE_REQUIRED');
  const db = new DatabaseSync(dbPath, { readOnly: !apply });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const { state, blockers } = inspect(db, legacy);
    const result = { migration, mode: apply ? 'apply' : 'dry-run', blockers, writes: 0, alreadyApplied: Boolean(state && !blockers.length) };
    if (apply && !blockers.length && !state) {
      seedWorld(db,legacy,now,1);
      result.writes = 1;
    }
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

export function writeShadowProjection({ jsonPath, dbPath, outputPath }) {
  const legacy = readLegacy(jsonPath);
  const outputDir = realpathSync(dirname(resolve(outputPath)));
  const output = join(outputDir, basename(outputPath));
  if (dirname(realpathSync(jsonPath)) === outputDir || realpathSync(dbPath) === output) {
    throw new Error('SHADOW_OUTPUT_MUST_BE_SEPARATE');
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const tmp = `${output}.${randomUUID()}.tmp`;
  try {
    db.exec('BEGIN');
    const { state, wallet, blockers } = inspect(db, legacy);
    db.exec('COMMIT');
    if (!state || blockers.length) return { written: false, blockers: state ? blockers : ['MIGRATION_REQUIRED', ...blockers] };
    const value = {
      location: JSON.parse(state.location_json),
      activeTrip: null,
      home: { balance: wallet.balance, currency: wallet.currency },
      sourceRevision: state.event_revision,
      positionUncertain: Boolean(state.position_uncertain),
      sourceUpdatedAt: state.legacy_updated_at,
      walletUpdatedAt: wallet.updated_at,
    };
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, output);
    return { written: true, revision: value.sourceRevision, blockers: [] };
  } finally {
    db.close();
    rmSync(tmp, { force: true });
  }
}

function inWorldTransaction(db, update, work) {
  db.exec(update ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function migrateWorldAuthority({ dbPath, apply = false }) {
  if (!statSync(dbPath).isFile()) throw new Error('EXISTING_DATABASE_REQUIRED');
  const db = new DatabaseSync(dbPath, { readOnly: !apply });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    return inWorldTransaction(db, apply, () => {
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name);
      if (!tables.includes('lifesim_migrations') || !tables.includes(stateTable)) {
        return { migration: authorityVersion, writes: 0, blockers: ['WORLD_STATE_001_REQUIRED'] };
      }
      const alreadyApplied = Boolean(db.prepare('SELECT 1 FROM lifesim_migrations WHERE version=?').get(authorityVersion));
      const hasSeed = db.prepare('SELECT 1 FROM canonical_world_state WHERE id=1').get();
      if (!hasSeed) return { migration: authorityVersion, writes: 0, blockers: ['CANONICAL_STATE_MISSING'] };
      if (!apply || alreadyApplied) return { migration: authorityVersion, writes: 0, alreadyApplied, blockers: [] };
      db.exec(`
        CREATE TRIGGER authority_local_update AFTER UPDATE OF current_zone, active_outing_json, position_uncertain ON life_state
        WHEN old.current_zone IS NOT new.current_zone OR old.active_outing_json IS NOT new.active_outing_json
          OR old.position_uncertain IS NOT new.position_uncertain
        BEGIN UPDATE canonical_world_state SET event_revision=event_revision+1 WHERE id=1; END;
        CREATE TRIGGER authority_local_insert AFTER INSERT ON life_state
        BEGIN UPDATE canonical_world_state SET event_revision=event_revision+1 WHERE id=1; END;
        CREATE TRIGGER authority_wallet_update AFTER UPDATE OF balance, currency ON virtual_wallet
        WHEN old.balance IS NOT new.balance OR old.currency IS NOT new.currency
        BEGIN UPDATE canonical_world_state SET event_revision=event_revision+1 WHERE id=1; END;
      `);
      db.prepare('INSERT INTO lifesim_migrations VALUES (?, ?)').run(authorityVersion, new Date().toISOString());
      return { migration: authorityVersion, writes: 1, alreadyApplied, blockers: [] };
    });
  } finally {
    db.close();
  }
}

export function verifyWorldAuthority(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return inWorldTransaction(db, false, () => {
      const blockers = [];
      const integrityOk = db.prepare('PRAGMA integrity_check').all().every(row => row.integrity_check === 'ok');
      if (!integrityOk) blockers.push('SQLITE_INTEGRITY_CHECK_FAILED');
      const triggers = db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='trigger' AND name IN ('authority_local_update','authority_local_insert','authority_wallet_update')").get().n;
      if (triggers !== 3) blockers.push('WORLD_AUTHORITY_TRIGGERS_MISSING');
      try {
        const snapshot = readWorldState(db);
        if (snapshot.activeTrip && snapshot.activeWalk) blockers.push('CONFLICTING_ACTIVE_OUTINGS');
        if (snapshot.wallet.balance == null || !snapshot.wallet.currency) blockers.push('WALLET_UNAVAILABLE');
        return { migration: authorityVersion, integrityOk, revision: snapshot.revision, positionUncertain: snapshot.positionUncertain, blockers };
      } catch {
        blockers.push('CANONICAL_STATE_UNAVAILABLE');
        return { migration: authorityVersion, integrityOk, blockers };
      }
    });
  } finally {
    db.close();
  }
}

// Regional position is authoritative here. Indoor and walking stages are derived from the existing life_state row.
export function readWorldState(db) {
  const migrated = db.prepare('SELECT 1 FROM lifesim_migrations WHERE version=?').get(authorityVersion);
  if (!migrated) throw new Error('WORLD_AUTHORITY_MIGRATION_REQUIRED');
  const row = db.prepare(`
    SELECT w.*, l.current_zone, l.position_uncertain AS local_uncertain,
      l.active_outing_json, v.balance, v.currency, v.updated_at AS wallet_updated_at
    FROM canonical_world_state w
    LEFT JOIN life_state l ON l.id=w.id
    LEFT JOIN virtual_wallet v ON v.id=w.id
    WHERE w.id=1
  `).get();
  if (!row) throw new Error('CANONICAL_STATE_MISSING');
  const regionalLocation = JSON.parse(row.location_json);
  const activeTrip = JSON.parse(row.active_trip_json);
  const activeWalk = JSON.parse(row.active_outing_json);
  const isLocal = !activeTrip && !row.position_uncertain && regionalLocation?.city === 'London'
    && regionalLocation.atHomeBase === true;
  const localPosition = !isLocal ? null : {
    zone: row.current_zone ?? null,
    status: activeWalk?.status ?? null,
    outingId: activeWalk?.outingId ?? null,
  };
  return {
    regionalLocation, activeTrip, activeWalk, localPosition,
    positionUncertain: Boolean(row.position_uncertain || (isLocal && row.local_uncertain)),
    revision: row.event_revision,
    updatedAt: row.updated_at,
    wallet: { balance: row.balance, currency: row.currency, updatedAt: row.wallet_updated_at },
  };
}

export function readWorldSnapshot(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return readWorldState(db);
  } finally {
    db.close();
  }
}

export function readCompletedOutingFacts(dbPath,{limit=8,completedAfter=null,oldestFirst=false}={}) {
  const max=Math.min(500,Math.max(1,Math.floor(Number(limit))||8));
  const after=completedAfter ? new Date(completedAfter).toISOString() : '';
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    return db.prepare(`
      SELECT o.outing_id, o.destination_name, o.destination_category, o.started_at, o.arrived_at,
        o.return_started_at, o.completed_at, f.event_id,
        json_extract(s.payload_json,'$.origin') AS origin,
        json_extract(s.payload_json,'$.decisionId') AS decision_id,
        (SELECT json_group_array(json_object(
          'eventId', ref.event_id, 'kind', 'historical_street_view_reference',
          'captureDate', json_extract(ref.payload_json,'$.captureDate')
        )) FROM life_events ref WHERE ref.event_type='street_view_inspected'
          AND json_extract(ref.payload_json,'$.outingId')=o.outing_id
          AND ref.occurred_at BETWEEN o.started_at AND o.completed_at) AS observations_json
      FROM outing_sessions o
      JOIN life_events f ON f.event_id='evt_outing_complete_' || o.outing_id AND f.event_type='outing_completed'
      JOIN life_events s ON s.event_id='evt_outing_start_' || o.outing_id AND s.event_type='outing_started'
      WHERE o.status='completed' AND o.arrived_at IS NOT NULL AND o.return_started_at IS NOT NULL
        AND o.completed_at >= o.return_started_at AND o.return_started_at >= o.arrived_at AND o.arrived_at >= o.started_at
        AND o.completed_at > ?
        AND NOT EXISTS (SELECT 1 FROM life_events x WHERE x.event_type='outing_cancelled'
          AND (json_extract(x.payload_json,'$.outingId')=o.outing_id OR x.event_id='evt_outing_cancel_'||o.outing_id))
      ORDER BY o.completed_at ${oldestFirst?'ASC':'DESC'},f.event_id LIMIT ?
    `).all(after,max).map(({ observations_json: observations, ...fact }) => ({
      ...fact, evidenceKind: 'simulated_activity', visibility: 'owner_only',
      observations: JSON.parse(observations), confirmedExpenditures: [],
    }));
  } finally {
    db.close();
  }
}

export function commitRegionalState(dbPath, { expectedRevision, regionalLocation, activeTrip, event, events = [], nowMs }) {
  if (!statSync(dbPath).isFile()) throw new Error('EXISTING_DATABASE_REQUIRED');
  const db = new DatabaseSync(dbPath);
  const recordedAt = new Date(nowMs).toISOString();
  try {
    db.exec('PRAGMA busy_timeout=5000');
    return inWorldTransaction(db, true, () => {
      const current = readWorldState(db);
      if (current.activeWalk) throw new Error('LOCAL_OUTING_ACTIVE');
      if (current.revision !== expectedRevision) throw new Error('WORLD_STATE_STALE');
      db.prepare(`
        UPDATE canonical_world_state SET location_json=?, active_trip_json=?, updated_at=?,
          position_uncertain=0, event_revision=event_revision+1 WHERE id=1
      `).run(JSON.stringify(regionalLocation), activeTrip ? JSON.stringify(activeTrip) : null, recordedAt);
      for (const item of event ? [...events, event] : events) {
        db.prepare(`
          INSERT INTO life_events (event_id,event_type,payload_json,occurred_at)
          VALUES (?,?,?,?)
        `).run(item.id, item.type, JSON.stringify({ ...item.payload, recordedAt }), item.occurredAt ?? recordedAt);
      }
      return readWorldState(db);
    });
  } finally {
    db.close();
  }
}

export function writeWorldProjection({ dbPath, outputPath }) {
  const output = join(realpathSync(dirname(resolve(outputPath))), basename(outputPath));
  const dbFile = realpathSync(dbPath);
  if (output === dbFile || [`${dbFile}-wal`, `${dbFile}-shm`, `${dbFile}-journal`].includes(output)) {
    throw new Error('INVALID_WORLD_PROJECTION_PATH');
  }
  const db = new DatabaseSync(dbFile);
  const temp = `${output}.${randomUUID()}.tmp`;
  try {
    db.exec('PRAGMA busy_timeout=5000');
    return inWorldTransaction(db, true, () => {
      const state = readWorldState(db);
      const doc = {
        kind: 'lifesim-world-projection-v1',
        sourceRevision: state.revision,
        updatedAt: state.updatedAt,
        positionUncertain: state.positionUncertain,
        location: state.regionalLocation,
        localPosition: state.localPosition,
        activeTrip: state.activeTrip,
        home: state.wallet,
      };
      writeFileSync(temp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      renameSync(temp, output);
      return { written: true, revision: state.revision };
    });
  } finally {
    db.close();
    rmSync(temp, { force: true });
  }
}
