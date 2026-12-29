import {lifeData} from '../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_LIFESIM_DB_PATH = lifeData('life.sqlite');

function ensureColumn(db, tableName, columnName, definitionSql) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const exists = cols.some((c) => c.name === columnName);
  if (!exists) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definitionSql};`);
  }
}

/**
 * Open the LifeSim SQLite database with WAL mode and strict file permissions.
 * Uses Node 22 built-in node:sqlite to avoid native addon build overhead on ARM64.
 */
export function openLifeSimDb(dbPath = DEFAULT_LIFESIM_DB_PATH) {
  const isMemory = dbPath === ':memory:';
  if (!isMemory) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS api_usage (
      sku TEXT NOT NULL,
      period_type TEXT NOT NULL,
      period_key TEXT NOT NULL,
      request_count INTEGER NOT NULL DEFAULT 0,
      blocked_count INTEGER NOT NULL DEFAULT 0,
      last_request_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (sku, period_type, period_key)
    );

    CREATE TABLE IF NOT EXISTS api_request_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT NOT NULL,
      billable INTEGER NOT NULL DEFAULT 1,
      allowed INTEGER NOT NULL DEFAULT 1,
      reason TEXT NOT NULL DEFAULT 'ok',
      requested_at_ms INTEGER NOT NULL,
      local_date TEXT NOT NULL,
      local_month TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_api_request_log_time
      ON api_request_log (requested_at_ms);

    CREATE INDEX IF NOT EXISTS idx_api_request_log_sku_date
      ON api_request_log (sku, local_date);

    CREATE TABLE IF NOT EXISTS life_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      home_id TEXT NOT NULL,
      timezone TEXT NOT NULL,
      current_zone TEXT NOT NULL,
      position_uncertain INTEGER NOT NULL DEFAULT 0,
      current_activity TEXT NOT NULL,
      activity_status TEXT NOT NULL,
      activity_started_at TEXT NOT NULL,
      activity_planned_end_at TEXT NOT NULL,
      outfit TEXT NOT NULL,
      has_prepared_meal INTEGER NOT NULL DEFAULT 0,
      hunger REAL NOT NULL,
      energy REAL NOT NULL,
      sleepiness REAL NOT NULL,
      hygiene REAL NOT NULL,
      social REAL NOT NULL,
      awake_since TEXT NOT NULL,
      last_sleep_ended_at TEXT,
      last_reconciled_at TEXT NOT NULL,
      last_event_id TEXT,
      active_outing_json TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS home_config (
      version INTEGER PRIMARY KEY,
      home_id TEXT NOT NULL,
      config_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS room_objects (
      object_id TEXT PRIMARY KEY,
      zone_id TEXT NOT NULL,
      category TEXT NOT NULL,
      label TEXT NOT NULL,
      position TEXT NOT NULL DEFAULT 'default',
      visual_asset TEXT DEFAULT NULL,
      acquisition_source TEXT NOT NULL DEFAULT 'initial',
      virtual_cost INTEGER NOT NULL DEFAULT 0,
      is_high_cabinet INTEGER NOT NULL DEFAULT 0,
      removed INTEGER NOT NULL DEFAULT 0,
      config_version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS inventory (
      item_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      simulated INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS activities (
      activity_id TEXT PRIMARY KEY,
      definition_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS activity_history (
      history_id TEXT PRIMARY KEY,
      activity_id TEXT NOT NULL,
      zone_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      duration_minutes REAL NOT NULL,
      completion_status TEXT NOT NULL,
      needs_after_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_activity_history_started
      ON activity_history (started_at);

    CREATE TABLE IF NOT EXISTS life_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      zone_id TEXT,
      activity_id TEXT,
      payload_json TEXT NOT NULL,
      shareable INTEGER NOT NULL DEFAULT 0,
      occurred_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_life_events_occurred
      ON life_events (occurred_at);

    CREATE TABLE IF NOT EXISTS habit_profiles (
      profile_key TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      data_json TEXT NOT NULL,
      sample_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS emotion_effects (
      effect_id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'lifesim',
      event_type TEXT NOT NULL,
      trigger_text TEXT NOT NULL,
      proposed_feeling TEXT NOT NULL,
      proposed_aftertaste TEXT NOT NULL DEFAULT '',
      proposed_trend TEXT NOT NULL DEFAULT 'neutral',
      status TEXT NOT NULL DEFAULT 'queued',
      created_at TEXT NOT NULL,
      delivered_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_emotion_effects_created
      ON emotion_effects (created_at);

    CREATE INDEX IF NOT EXISTS idx_emotion_effects_type_created
      ON emotion_effects (event_type, created_at);

    CREATE TABLE IF NOT EXISTS world_cache (
      cache_key TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      stale_until TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS outing_sessions (
      outing_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      origin_area_label TEXT NOT NULL,
      destination_place_id TEXT NOT NULL,
      destination_name TEXT NOT NULL,
      destination_category TEXT NOT NULL,
      destination_address TEXT NOT NULL DEFAULT '',
      destination_lat REAL NOT NULL,
      destination_lng REAL NOT NULL,
      outbound_distance_m INTEGER NOT NULL DEFAULT 0,
      outbound_duration_sec INTEGER NOT NULL DEFAULT 0,
      return_distance_m INTEGER NOT NULL DEFAULT 0,
      return_duration_sec INTEGER NOT NULL DEFAULT 0,
      stay_duration_min INTEGER NOT NULL DEFAULT 30,
      weather_snapshot_json TEXT,
      street_view_refs_json TEXT NOT NULL DEFAULT '[]',
      fact_sources_json TEXT NOT NULL DEFAULT '[]',
      started_at TEXT NOT NULL,
      arrived_at TEXT,
      return_started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS route_progress (
      outing_id TEXT NOT NULL,
      leg TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      instruction TEXT NOT NULL DEFAULT '',
      distance_m INTEGER NOT NULL DEFAULT 0,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      cumulative_duration_sec INTEGER NOT NULL DEFAULT 0,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      is_meaningful_waypoint INTEGER NOT NULL DEFAULT 0,
      reached_at TEXT,
      PRIMARY KEY (outing_id, leg, step_index)
    );

    CREATE INDEX IF NOT EXISTS idx_route_progress_outing
      ON route_progress (outing_id, leg, step_index);

    CREATE TABLE IF NOT EXISTS virtual_wallet (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      balance INTEGER NOT NULL DEFAULT 100,
      currency TEXT NOT NULL DEFAULT 'virtual_credits',
      simulated INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS virtual_transactions (
      tx_id TEXT PRIMARY KEY,
      tx_type TEXT NOT NULL,
      item_id TEXT,
      item_name TEXT,
      category TEXT,
      quantity INTEGER NOT NULL DEFAULT 0,
      unit_price INTEGER NOT NULL DEFAULT 0,
      total_cost INTEGER NOT NULL DEFAULT 0,
      balance_after INTEGER NOT NULL,
      simulated INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_virtual_tx_created
      ON virtual_transactions (created_at);

    CREATE TABLE IF NOT EXISTS daily_summaries (
      summary_date TEXT PRIMARY KEY,
      summary_json TEXT NOT NULL,
      event_count INTEGER NOT NULL DEFAULT 0,
      meaningful_count INTEGER NOT NULL DEFAULT 0,
      generated_by TEXT NOT NULL DEFAULT 'rules',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS share_queue (
      share_id TEXT PRIMARY KEY,
      event_id TEXT,
      channel TEXT NOT NULL DEFAULT 'qq',
      event_type TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'optional',
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      dispatched_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_share_queue_status_created
      ON share_queue (status, created_at);

    CREATE TABLE IF NOT EXISTS autonomous_decisions (
      decision_id TEXT PRIMARY KEY,
      window_id TEXT NOT NULL UNIQUE,
      model_id TEXT NOT NULL,
      trigger_kind TEXT NOT NULL,
      action TEXT NOT NULL,
      created_at TEXT NOT NULL,
      outcome TEXT NOT NULL,
      outing_id TEXT
    );

    CREATE TABLE IF NOT EXISTS photo_archive (
      photo_id TEXT PRIMARY KEY,
      activity_id TEXT,
      outing_id TEXT,
      location_id TEXT NOT NULL,
      location_category TEXT NOT NULL,
      location_scope TEXT NOT NULL,
      area_label TEXT NOT NULL,
      rendering_mode TEXT NOT NULL,
      accuracy TEXT NOT NULL,
      weather_snapshot_json TEXT,
      reference_metadata_json TEXT,
      scene_context_json TEXT,
      scene_hash TEXT NOT NULL,
      character_ref_version TEXT,
      outfit_ref_version TEXT,
      generation_model TEXT,
      image_path TEXT,
      status TEXT NOT NULL,
      is_generated INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_photo_archive_date
      ON photo_archive (created_at);

    CREATE INDEX IF NOT EXISTS idx_photo_archive_category
      ON photo_archive (location_category, created_at);
  `);

  ensureColumn(db, 'room_objects', 'visual_asset', 'TEXT DEFAULT NULL');
  ensureColumn(db, 'room_objects', 'acquisition_source', "TEXT NOT NULL DEFAULT 'initial'");
  ensureColumn(db, 'room_objects', 'virtual_cost', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'room_objects', 'is_high_cabinet', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'room_objects', 'removed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'share_queue', 'expires_at', 'TEXT');
  ensureColumn(db, 'share_queue', 'attempted_at', 'TEXT');
  ensureColumn(db, 'share_queue', 'attempt_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'share_queue', 'transport_message_id', 'TEXT');

  if (!isMemory && fs.existsSync(dbPath)) {
    fs.chmodSync(dbPath, 0o600);
  }
  return db;
}
