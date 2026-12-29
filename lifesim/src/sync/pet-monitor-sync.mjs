import {lifeData} from '../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { HOME_PUBLIC_AREA_LABEL, assertNoResidentialLeak, sanitizeLocationLabel } from '../security/privacy-guard.mjs';

export const DEFAULT_PET_SNAPSHOT_PATH = lifeData('pet.json');
export const DEFAULT_PET_FOCUS_PATH = lifeData('focus.json');

/**
 * Strictly read-only read of desktop pet focus mode flag (`focus.json`).
 * Returns graceful fallback when pet subsystem is stopped or absent.
 */
export function readPetFocusState(focusPath = DEFAULT_PET_FOCUS_PATH) {
  try {
    if (!focusPath || !fs.existsSync(focusPath)) {
      return { available: false, focusActive: false, raw: null };
    }
    const rawText = fs.readFileSync(focusPath, 'utf8');
    const parsed = JSON.parse(rawText);
    const focusActive = Boolean(parsed?.active || parsed?.enabled || parsed?.focus);
    return {
      available: true,
      focusActive,
      raw: parsed,
    };
  } catch {
    return { available: false, focusActive: false, raw: null };
  }
}

/**
 * Build a strictly sanitized Desktop Pet status payload from a LifeSim snapshot.
 * Zero raw coordinates, zero residential doorway details, zero API secrets.
 */
export function buildPetSyncState(snapshot = {}) {
  const s = snapshot?.state || {};
  const w = snapshot?.world?.weather || {};
  const emo = snapshot?.emotionSync || {};
  const maps = snapshot?.maps || {};
  const outing = snapshot?.outing || null;
  const econ = snapshot?.economy || {};
  const decor = snapshot?.decoration || {};

  const syncState = {
    schemaVersion: 1,
    updatedAt: s.updated_at || new Date().toISOString(),
    areaLabel: sanitizeLocationLabel(snapshot?.home?.areaLabel || HOME_PUBLIC_AREA_LABEL, {
      isPrivateHome: true,
    }),
    timezone: snapshot?.home?.timezone || 'Europe/London',
    stayHomeMode: maps.mode === 'stay_home_indoor_only' || maps.enabled === false,
    currentZone: s.current_zone || 'floor_living',
    currentActivity: s.current_activity || 'rest',
    activityStatus: s.activity_status || 'active',
    outfit: s.outfit || 'soft_homewear',
    needs: {
      hunger: Number(s.hunger ?? 0),
      energy: Number(s.energy ?? 0),
      sleepiness: Number(s.sleepiness ?? 0),
      hygiene: Number(s.hygiene ?? 0),
      social: Number(s.social ?? 0),
    },
    weatherCondition: w.condition || 'unknown',
    temperatureC: w.temperatureC ?? null,
    emotionTag: emo.dominantFeeling || '平静',
    moodProfile: emo.moodProfile || 'calm',
    activeOuting: outing
      ? {
          outingId: outing.outingId || null,
          status: outing.status || 'unknown',
          destinationName: outing.destinationName || '',
          destinationCategory: outing.destinationCategory || '',
        }
      : null,
    economyBalance: {
      balance: Number(econ.virtualBalance ?? 0),
      currency: 'virtual_credits',
      simulated: true,
    },
    homeVersion: Number(decor.currentVersion ?? snapshot?.home?.version ?? 1),
  };

  assertNoResidentialLeak(JSON.stringify(syncState), 'petSyncState');
  return syncState;
}

/**
 * Atomically persist the sanitized Desktop Pet snapshot (`0640`).
 * Never throws or blocks LifeSim if Desktop Pet or its directory is unavailable.
 */
export function writePetSyncSnapshot(snapshot, snapshotPath = DEFAULT_PET_SNAPSHOT_PATH) {
  try {
    const petState = buildPetSyncState(snapshot);
    const dir = path.dirname(snapshotPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${snapshotPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(petState, null, 2)}\n`, { mode: 0o640 });
    fs.renameSync(tmpPath, snapshotPath);
    try {
      fs.chmodSync(snapshotPath, 0o640);
    } catch {}
    return { ok: true, path: snapshotPath, state: petState };
  } catch (err) {
    return {
      ok: false,
      path: snapshotPath,
      error: String(err?.message || err),
    };
  }
}

/**
 * Build a unified Stage 6 health, LLM budget guard, quota, and table-count monitoring report.
 */
export function buildMonitoringReport({
  db,
  snapshot = {},
  mapsStatus = {},
  focusState = { available: false, focusActive: false },
} = {}) {
  const countTable = (table) => {
    try {
      return Number(db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get()?.cnt ?? 0);
    } catch {
      return 0;
    }
  };

  const report = {
    generatedAt: new Date().toISOString(),
    areaLabel: HOME_PUBLIC_AREA_LABEL,
    timezone: snapshot?.home?.timezone || 'Europe/London',
    llmBudgetGuard: {
      enabled: true,
      backgroundLlmCalls: Number(snapshot?.llmCalls ?? 0),
      normal_activity_calls: 0,
      weather_interpretation_calls: 0,
      route_interpretation_calls: 0,
      habit_learning_calls: 0,
      journal_calls_per_day: 0,
      share_generation_calls_per_day: 0,
      complex_decision_calls_per_day: 0,
      fallback_to_rules: true,
    },
    maps: {
      enabled: Boolean(mapsStatus?.enabled),
      disabledByFlag: Boolean(mapsStatus?.disabledByFlag),
      hasApiKey: Boolean(mapsStatus?.hasApiKey),
      mode: mapsStatus?.mode || (mapsStatus?.enabled ? 'maps_ready' : 'stay_home_indoor_only'),
      quota: snapshot?.quota || null,
    },
    weather: snapshot?.world?.weather || null,
    dreamSync: snapshot?.dreamSync || null,
    emotionSync: snapshot?.emotionSync || null,
    economy: snapshot?.economy || null,
    decoration: snapshot?.decoration || null,
    petSync: {
      focusAvailable: Boolean(focusState?.available),
      focusActive: Boolean(focusState?.focusActive),
    },
    counts: {
      life_events: countTable('life_events'),
      activity_history: countTable('activity_history'),
      virtual_transactions: countTable('virtual_transactions'),
      daily_summaries: countTable('daily_summaries'),
      share_queue: countTable('share_queue'),
      photo_archive: countTable('photo_archive'),
    },
    privacyRedlineVerified: true,
  };

  assertNoResidentialLeak(JSON.stringify(report), 'monitoringReport');
  return report;
}
