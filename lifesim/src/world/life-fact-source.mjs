// Read-only export of completed LifeSim facts for long-term memory ingestion (Phase III §6).
//
// LifeSim stays the authority: this module never writes. It only returns activities that the
// SQLite event log proves were completed, with their stable event IDs so the memory side can
// deduplicate and resume. Unknown values stay null or empty; nothing is inferred or filled.
import { DatabaseSync } from 'node:sqlite';
import { readCompletedOutingFacts } from './state-source.mjs';

const MAX_LIMIT = 200;

function clampLimit(limit) {
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(Number(limit)) || 50));
}

function isoOrNull(value) {
  const t = Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function outingFact(row) {
  return {
    factId: row.event_id,
    factType: 'outing_completed',
    activityId: row.outing_id,
    // Simulated activity: the walk happened inside LifeSim, not in the physical world.
    evidenceKind: row.evidenceKind,
    visibility: row.visibility,
    origin: row.origin ?? null,
    decisionId: row.decision_id ?? null,
    destination: { name: row.destination_name || null, category: row.destination_category || null },
    timeline: {
      startedAt: isoOrNull(row.started_at),
      arrivedAt: isoOrNull(row.arrived_at),
      returnStartedAt: isoOrNull(row.return_started_at),
      completedAt: isoOrNull(row.completed_at),
    },
    occurredAt: isoOrNull(row.completed_at),
    // External observations are kept separate from the simulated event itself.
    observations: (Array.isArray(row.observations) ? row.observations : [])
      .filter(item => item && item.eventId)
      .map(item => ({ eventId: item.eventId, kind: item.kind, captureDate: item.captureDate ?? null })),
    // virtual_transactions carries no outing reference, so spend is unknown rather than zero.
    expenditures: { status: row.confirmedExpenditures?.length ? 'linked' : 'unknown', items: row.confirmedExpenditures ?? [] },
  };
}

function readCompletedIntercityFacts(dbPath, { after, limit, newest=false }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    return db.prepare(`
      SELECT c.event_id, c.occurred_at, c.payload_json,
        MAX(d.occurred_at) AS departed_at
      FROM life_events c
      JOIN life_events d ON d.event_type='intercity_departed'
        AND json_extract(d.payload_json,'$.tripId')=json_extract(c.payload_json,'$.tripId')
      WHERE c.event_type='intercity_completed' AND c.occurred_at > ?
        AND d.occurred_at <= c.occurred_at
        AND NOT EXISTS (SELECT 1 FROM life_events x WHERE x.event_type='intercity_cancelled'
          AND json_extract(x.payload_json,'$.tripId')=json_extract(c.payload_json,'$.tripId'))
      GROUP BY c.event_id
      ORDER BY c.occurred_at ${newest?'DESC':'ASC'},c.event_id LIMIT ?
    `).all(after, limit).map(row => {
      const payload = JSON.parse(row.payload_json);
      return {
        factId: row.event_id,
        factType: 'intercity_completed',
        activityId: String(payload.tripId ?? ''),
        evidenceKind: 'simulated_activity',
        visibility: 'owner_only',
        origin: payload.origin ?? null,
        decisionId: null,
        destination: { name: payload.toCity?.name ?? payload.toCity?.city ?? (typeof payload.toCity === 'string' ? payload.toCity : null), category: 'city' },
        timeline: { startedAt: isoOrNull(row.departed_at), completedAt: isoOrNull(row.occurred_at) },
        occurredAt: isoOrNull(row.occurred_at),
        observations: [],
        expenditures: { status: 'unknown', items: [] },
      };
    }).filter(fact => fact.activityId && fact.occurredAt && fact.timeline.startedAt);
  } finally {
    db.close();
  }
}

/**
 * Completed life facts newer than `after`, oldest first so a consumer can advance a cursor.
 * A timestamp cursor is exclusive. Keep stable fact IDs for deduplication.
 * Unfinished, cancelled, failed or time-inconsistent activities are never returned.
 */
/** Most recent completed facts, newest first (owner status line). */
export function readRecentLifeFacts(dbPath, { limit = 3 } = {}) {
  const max = Math.max(1, Math.min(20, Math.floor(Number(limit)) || 3));
  const outings = readCompletedOutingFacts(dbPath, { limit: max }).map(outingFact);
  const trips = readCompletedIntercityFacts(dbPath,{after:'',limit:max,newest:true});
  return [...outings, ...trips].filter(f=>f.occurredAt).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, max);
}

export function readLifeFactsForMemory(dbPath, { after = null, limit = 50 } = {}) {
  const max = clampLimit(limit);
  const since = after ? new Date(after).toISOString() : '';
  const outings = readCompletedOutingFacts(dbPath, { limit: max, completedAfter: since || null, oldestFirst: true }).map(outingFact);
  const trips = readCompletedIntercityFacts(dbPath, { after: since, limit: max });
  return [...outings, ...trips]
    .filter(fact => fact.factId && fact.occurredAt)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.factId.localeCompare(b.factId))
    .slice(0, max);
}
