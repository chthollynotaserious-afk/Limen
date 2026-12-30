import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import crypto from 'node:crypto';
import {
  DEFAULT_HOME_CONFIG_PATH,
  consumeInventoryItem,
  ensureHomeSeeded,
  getInventoryMap,
  getZone,
  loadHomeConfig,
} from '../indoor/home-manager.mjs';
import {
  ACTIVITY_CATALOG,
  computeDeterministicDurationMin,
  seedActivitiesCatalog,
  selectNextActivity,
  shouldInterruptForMoodShift,
  validateActivityTransition,
} from '../activities/activity-fsm.mjs';
import {
  DEFAULT_INITIAL_NEEDS,
  applyCompletionEffects,
  normalizeNeeds,
  shouldWakeNaturally,
  stepNeeds,
} from '../needs/needs-engine.mjs';
import {
  DEFAULT_CORE_STATE_DIR,
  DREAM_SLEEP_DURATION_MINUTES,
  evaluateDreamSleepWindow,
} from '../sleep-dream/dream-sleep-adapter.mjs';
import {
  NEUTRAL_BEHAVIOR_BIAS,
  evaluateCoreEmotion,
} from '../emotion-adapter/core-emotion-adapter.mjs';
import { createEmotionEffectQueue } from '../emotion-adapter/emotion-effect-queue.mjs';
import { createHabitEngine } from '../habit-engine/habit-engine.mjs';
import {
  DEFAULT_WORLD_CONFIG_PATH,
  createOpenMeteoProvider,
  loadWorldConfig,
} from '../providers/weather/open-meteo-provider.mjs';
import { buildWeatherContext } from '../world/world-context.mjs';
import {
  DEFAULT_QUOTA_CONFIG_PATH,
  createQuotaGuard,
} from '../providers/quota-guard.mjs';
import { createFreeLondonMapsProvider } from '../providers/free-london-maps-provider.mjs';
import { createOutingEngine } from '../outdoor/outing-engine.mjs';
import {
  DEFAULT_INITIAL_VIRTUAL_BALANCE,
  DEFAULT_SHOP_CATALOGUE_PATH,
  createVirtualEconomy,
} from '../economy/virtual-economy.mjs';
import { createDecorationEngine } from '../indoor/decoration-engine.mjs';
import { createSharingJournalEngine } from '../sharing/sharing-journal-engine.mjs';
import {
  DEFAULT_PET_FOCUS_PATH,
  DEFAULT_PET_SNAPSHOT_PATH,
  buildMonitoringReport,
  buildPetSyncState,
  readPetFocusState,
  writePetSyncSnapshot,
} from '../sync/pet-monitor-sync.mjs';
import { buildSceneContext } from '../selfie-bridge/scene-context-builder.mjs';
import { evaluatePhotographyDecision } from '../selfie-bridge/autonomous-photo-policy.mjs';
import {
  DEFAULT_IDENTITY_PROFILE_PATH,
  createSelfieBridge,
} from '../selfie-bridge/selfie-bridge.mjs';
import { computeElapsedMinutes, getLocalTimeInfo } from '../scheduler/clock.mjs';
import { HOME_PUBLIC_AREA_LABEL, sanitizeLocationLabel } from '../security/privacy-guard.mjs';
import { readWorldState } from '../world/state-source.mjs';

const MAX_SUBSTEP_MIN = 15;
const PROPOSAL_ELIGIBLE_ACTIVITIES = new Set(['sunbathe', 'cook', 'sleep', 'clean']);

export function createLifeSimController({
  db,
  homeConfig = null,
  homeConfigPath = DEFAULT_HOME_CONFIG_PATH,
  worldConfig = null,
  worldConfigPath = DEFAULT_WORLD_CONFIG_PATH,
  weatherProvider = null,
  weatherFetchFn = globalThis.fetch,
  quotaGuard = null,
  quotaConfig = null,
  quotaConfigPath = DEFAULT_QUOTA_CONFIG_PATH,
  mapsProvider = null,
  mapsFetchFn = globalThis.fetch,
  mapsApiKey = null,
  mapsEnvPath = undefined,
  mapsSleepFn = null,
  recoverTimedOutings = false,
  ownerLifecycleReportsEnabled = false,
  worldAuthorityEnabled = process.env.DENIA_LIFESIM_WORLD_AUTHORITY === '1',
  policyEnv = process.env,
  shopCatalogue = null,
  shopCataloguePath = DEFAULT_SHOP_CATALOGUE_PATH,
  initialVirtualBalance = DEFAULT_INITIAL_VIRTUAL_BALANCE,
  petFocusPath = DEFAULT_PET_FOCUS_PATH,
  petSnapshotPath = DEFAULT_PET_SNAPSHOT_PATH,
  identityProfilePath = DEFAULT_IDENTITY_PROFILE_PATH,
  selfieGeneratorFn = null,
  coreStateDir = DEFAULT_CORE_STATE_DIR,
  dreamReader = null,
  emotionReader = null,
  emotionSubmitter = null,
  enableHabits = true,
  now = Date.now,
  seed = 20261119,
} = {}) {
  if (!db) throw new Error('createLifeSimController requires an open SQLite db');
  const home = homeConfig || loadHomeConfig(homeConfigPath);
  const worldCfg = worldConfig || loadWorldConfig(worldConfigPath);
  const timeZone = home.timezone || 'Europe/London';
  const llmCalls = 0;

  const habitEngine = createHabitEngine({ db, timeZone });
  const emotionQueue = createEmotionEffectQueue({ db, submitter: emotionSubmitter, now });
  const weather = weatherProvider || createOpenMeteoProvider({
    db,
    worldConfig: worldCfg,
    worldConfigPath,
    fetchFn: weatherFetchFn,
    now,
  });
  const qGuard = quotaGuard || createQuotaGuard({
    db,
    config: quotaConfig,
    configPath: quotaConfigPath,
    timeZone,
    now,
  });
  const maps = mapsProvider || createFreeLondonMapsProvider({
    db,
    quotaGuard: qGuard,
    apiKey: mapsApiKey,
    ...(mapsEnvPath ? { envPath: mapsEnvPath } : {}),
    fetchFn: mapsFetchFn,
    now,
  });
  const outingEngine = createOutingEngine({
    db,
    mapsProvider: maps,
    worldConfig: worldCfg,
    now,
  });

  async function refreshWeather(opts = {}) {
    try {
      const snap = await weather.refreshIfNeeded(opts);
      if (snap?.source === 'live' && snap?.fetchedAt) {
        recordEventIfNew({
          eventId: `evt_weather_${snap.fetchedAt}`,
          eventType: 'weather_refreshed',
          payload: {
            provider: 'open-meteo',
            condition: snap.condition,
            temperatureC: snap.data?.current?.temperatureC ?? null,
          },
          occurredAt: snap.fetchedAt,
        });
      }
      return snap;
    } catch (err) {
      return {
        available: false,
        unknown: true,
        stale: false,
        source: 'unavailable',
        condition: 'unknown',
        error: String(err?.message || err),
      };
    }
  }

  function evaluateDream(nowMs) {
    if (typeof dreamReader === 'function') {
      return dreamReader(nowMs);
    }
    if (typeof coreStateDir === 'string' && coreStateDir.trim()) {
      return evaluateDreamSleepWindow({ stateDir: coreStateDir, nowMs });
    }
    return {
      available: false,
      activeWindow: null,
      earlyWakeAtMs: null,
      wokenEarly: false,
      cycleDate: null,
      source: null,
    };
  }

  function evaluateEmotion(nowMs) {
    if (typeof emotionReader === 'function') {
      return emotionReader(nowMs);
    }
    if (typeof coreStateDir === 'string' && coreStateDir.trim()) {
      return evaluateCoreEmotion({ stateDir: coreStateDir, nowMs });
    }
    return { available: false, vetoActive: false, ...NEUTRAL_BEHAVIOR_BIAS };
  }

  function hasDreamCycleStarted(cycleDate) {
    if (!cycleDate) return false;
    return Boolean(
      db.prepare('SELECT event_id FROM life_events WHERE event_id = ?').get(`evt_dream_sleep_start_${cycleDate}`),
    );
  }

  function recordEventIfNew({ eventId, eventType, zoneId = null, activityId = null, payload = {}, shareable = 0, occurredAt }) {
    const info = db
      .prepare(`
        INSERT OR IGNORE INTO life_events (event_id, event_type, zone_id, activity_id, payload_json, shareable, occurred_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(eventId, eventType, zoneId, activityId, JSON.stringify(payload), shareable ? 1 : 0, occurredAt);
    return Number(info?.changes ?? 0) > 0;
  }

  function appendHistory({ activityId, zoneId, startedAt, endedAt, durationMinutes, completionStatus, needsAfter, createdAt }) {
    const historyId = `hist_${activityId}_${Date.parse(startedAt)}_${Date.parse(endedAt)}`;
    db.prepare(`
      INSERT OR IGNORE INTO activity_history (history_id, activity_id, zone_id, started_at, ended_at, duration_minutes, completion_status, needs_after_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      historyId,
      activityId,
      zoneId,
      startedAt,
      endedAt,
      Math.round(durationMinutes * 100) / 100,
      completionStatus,
      JSON.stringify(needsAfter),
      createdAt,
    );
  }

  function persistState(s) {
    db.prepare(`
      UPDATE life_state SET
        home_id = ?,
        timezone = ?,
        current_zone = ?,
        position_uncertain = ?,
        current_activity = ?,
        activity_status = ?,
        activity_started_at = ?,
        activity_planned_end_at = ?,
        outfit = ?,
        has_prepared_meal = ?,
        hunger = ?,
        energy = ?,
        sleepiness = ?,
        hygiene = ?,
        social = ?,
        awake_since = ?,
        last_sleep_ended_at = ?,
        last_reconciled_at = ?,
        last_event_id = ?,
        active_outing_json = ?,
        updated_at = ?
      WHERE id = 1
    `).run(
      s.home_id,
      s.timezone,
      s.current_zone,
      s.position_uncertain ? 1 : 0,
      s.current_activity,
      s.activity_status,
      s.activity_started_at,
      s.activity_planned_end_at,
      s.outfit,
      s.has_prepared_meal ? 1 : 0,
      s.hunger,
      s.energy,
      s.sleepiness,
      s.hygiene,
      s.social,
      s.awake_since,
      s.last_sleep_ended_at,
      s.last_reconciled_at,
      s.last_event_id,
      s.active_outing_json,
      s.updated_at,
    );
  }

  function ensureInitialized(initNowMs = Number(now())) {
    const nowIso = new Date(initNowMs).toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      ensureHomeSeeded(db, home, nowIso);
      seedActivitiesCatalog(db, nowIso);

      const existing = db.prepare('SELECT * FROM life_state WHERE id = 1').get();
      if (!existing) {
        const def = ACTIVITY_CATALOG.rest;
        const durationMin = computeDeterministicDurationMin(def, seed);
        const plannedEndIso = new Date(initNowMs + durationMin * 60_000).toISOString();
        const initEventId = `evt_init_${initNowMs}`;
        db.prepare(`
          INSERT INTO life_state (
            id, home_id, timezone, current_zone, position_uncertain,
            current_activity, activity_status, activity_started_at, activity_planned_end_at,
            outfit, has_prepared_meal, hunger, energy, sleepiness, hygiene, social,
            awake_since, last_sleep_ended_at, last_reconciled_at, last_event_id,
            active_outing_json, updated_at
          ) VALUES (1, ?, ?, 'floor_living', 0, 'rest', 'active', ?, ?, 'soft_homewear', 0, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)
        `).run(
          home.homeId,
          timeZone,
          nowIso,
          plannedEndIso,
          DEFAULT_INITIAL_NEEDS.hunger,
          DEFAULT_INITIAL_NEEDS.energy,
          DEFAULT_INITIAL_NEEDS.sleepiness,
          DEFAULT_INITIAL_NEEDS.hygiene,
          DEFAULT_INITIAL_NEEDS.social,
          nowIso,
          nowIso,
          initEventId,
          nowIso,
        );
        recordEventIfNew({
          eventId: initEventId,
          eventType: 'lifesim_initialized',
          zoneId: 'floor_living',
          activityId: 'rest',
          payload: { areaLabel: HOME_PUBLIC_AREA_LABEL },
          occurredAt: nowIso,
        });
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  ensureInitialized();

  const economy = createVirtualEconomy({
    db,
    catalogue: shopCatalogue,
    cataloguePath: shopCataloguePath,
    initialBalance: initialVirtualBalance,
    now,
  });
  const decoration = createDecorationEngine({
    db,
    homeConfig: home,
    now,
  });
  const sharingJournal = createSharingJournalEngine({
    db,
    timeZone,
    now,
  });
  const selfieBridge = createSelfieBridge({
    db,
    identityProfilePath,
    selfieGeneratorFn,
    timeZone,
    now,
  });

  function finishActivityAndTransition(state, cursorMs, completionStatus = 'completed', stepCounter = 0) {
    const cursorIso = new Date(cursorMs).toISOString();
    const def = ACTIVITY_CATALOG[state.current_activity] || ACTIVITY_CATALOG.rest;
    const startedMs = Date.parse(state.activity_started_at);
    const totalDurationMin = Math.max(0, (cursorMs - startedMs) / 60_000);

    let needs = normalizeNeeds(state);
    let hasPreparedMeal = Boolean(state.has_prepared_meal);

    if (def.id === 'cook') {
      const consumed = consumeInventoryItem(db, 'basic_ingredients', 1, cursorIso);
      if (consumed.ok) {
        hasPreparedMeal = true;
      }
    } else if (def.id === 'eat') {
      if (hasPreparedMeal) {
        hasPreparedMeal = false;
        needs = applyCompletionEffects(needs, def.needDeltasOnComplete);
      } else {
        const snack = consumeInventoryItem(db, 'light_snacks', 1, cursorIso);
        if (snack.ok) {
          needs = applyCompletionEffects(needs, def.snackDeltasOnComplete);
        }
      }
    } else if (def.id === 'drink') {
      const drank = consumeInventoryItem(db, 'drinking_water_tea', 1, cursorIso);
      if (drank.ok) {
        needs = applyCompletionEffects(needs, def.needDeltasOnComplete);
      }
    } else {
      needs = applyCompletionEffects(needs, def.needDeltasOnComplete);
    }

    appendHistory({
      activityId: def.id,
      zoneId: state.current_zone,
      startedAt: state.activity_started_at,
      endedAt: cursorIso,
      durationMinutes: totalDurationMin,
      completionStatus,
      needsAfter: needs,
      createdAt: cursorIso,
    });

    const completeEventId = `evt_complete_${def.id}_${startedMs}`;
    recordEventIfNew({
      eventId: completeEventId,
      eventType: 'activity_completed',
      zoneId: state.current_zone,
      activityId: def.id,
      payload: { completionStatus },
      occurredAt: cursorIso,
    });

    if (enableHabits) {
      habitEngine.recordActivityCompleted({
        activityId: def.id,
        startedAtIso: state.activity_started_at,
        endedAtIso: cursorIso,
        durationMinutes: totalDurationMin,
        completionStatus,
      });
    }

    if (
      completionStatus === 'completed' &&
      def.emotionalProposal &&
      PROPOSAL_ELIGIBLE_ACTIVITIES.has(def.id)
    ) {
      emotionQueue.propose({
        effectId: `eff_${def.id}_${startedMs}`,
        eventType: `activity_${def.id}_completed`,
        triggerText: `在家里完成了${def.label}`,
        proposedFeeling: def.emotionalProposal.feeling,
        proposedTrend: def.emotionalProposal.trend || 'neutral',
      });
    }

    if (def.id === 'sleep') {
      state.last_sleep_ended_at = cursorIso;
      state.awake_since = cursorIso;
    }

    const inventory = getInventoryMap(db);
    const localTime = getLocalTimeInfo(cursorMs, timeZone);
    const emotionContext = evaluateEmotion(cursorMs);
    const weatherContext = buildWeatherContext(weather.getCachedWeather(cursorMs), localTime);
    const nextPick = selectNextActivity({
      state: { ...needs, hasPreparedMeal },
      homeConfig: home,
      inventory,
      localTime,
      prevActivityId: def.id,
      stepCounter,
      seed,
      emotionContext,
      habitEngine: enableHabits ? habitEngine : null,
      weatherContext,
    });
    const nextDef = ACTIVITY_CATALOG[nextPick.activityId] || ACTIVITY_CATALOG.rest;
    const fallbackDur = computeDeterministicDurationMin(
      nextDef,
      seed + stepCounter + localTime.hour + Math.floor(cursorMs / 60_000),
    );

    let nextDurMin = fallbackDur;
    if (nextDef.id !== 'sleep' && nextDef.id !== 'wake_up') {
      const scaled = Math.min(
        nextDef.maxDurationMin,
        Math.max(nextDef.minDurationMin, Math.round(fallbackDur * Number(emotionContext?.durationScale ?? 1.0))),
      );
      nextDurMin = enableHabits
        ? habitEngine.getPreferredDurationMin({
            activityId: nextDef.id,
            activityDef: nextDef,
            fallbackDurationMin: scaled,
          })
        : scaled;
    }

    const nextPlannedEndIso = new Date(cursorMs + nextDurMin * 60_000).toISOString();
    const startEventId = `evt_start_${nextDef.id}_${cursorMs}`;

    recordEventIfNew({
      eventId: startEventId,
      eventType: 'activity_started',
      zoneId: nextPick.zoneId,
      activityId: nextDef.id,
      payload: {},
      occurredAt: cursorIso,
    });

    state.current_zone = nextPick.zoneId;
    state.current_activity = nextDef.id;
    state.activity_status = 'active';
    state.activity_started_at = cursorIso;
    state.activity_planned_end_at = nextPlannedEndIso;
    state.has_prepared_meal = hasPreparedMeal ? 1 : 0;
    state.hunger = needs.hunger;
    state.energy = needs.energy;
    state.sleepiness = needs.sleepiness;
    state.hygiene = needs.hygiene;
    state.social = needs.social;
    state.last_event_id = startEventId;
    state.updated_at = cursorIso;
  }

  function applyDreamSyncAtBoundary(state, cursorMs, stepCounter) {
    const dream = evaluateDream(cursorMs);

    if (
      state.current_activity === 'sleep' &&
      dream.activeWindow &&
      dream.earlyWakeAtMs &&
      cursorMs >= dream.earlyWakeAtMs
    ) {
      finishActivityAndTransition(state, cursorMs, 'woken_by_owner_brief', stepCounter);
      return true;
    }

    if (
      dream.activeWindow &&
      !dream.wokenEarly &&
      state.current_activity !== 'sleep' &&
      !hasDreamCycleStarted(dream.activeWindow.cycleDate)
    ) {
      const curDef = ACTIVITY_CATALOG[state.current_activity] || ACTIVITY_CATALOG.rest;
      const plannedEndMs = Date.parse(state.activity_planned_end_at);
      const canInterrupt = curDef.interruptible !== false || (Number.isFinite(plannedEndMs) && cursorMs >= plannedEndMs);
      if (canInterrupt) {
        const cursorIso = new Date(cursorMs).toISOString();
        const prevElapsed = computeElapsedMinutes(state.activity_started_at, cursorMs);
        if (prevElapsed > 0) {
          appendHistory({
            activityId: state.current_activity,
            zoneId: state.current_zone,
            startedAt: state.activity_started_at,
            endedAt: cursorIso,
            durationMinutes: prevElapsed,
            completionStatus: 'interrupted_for_dream_sleep',
            needsAfter: normalizeNeeds(state),
            createdAt: cursorIso,
          });
        }

        const evtId = `evt_dream_sleep_start_${dream.activeWindow.cycleDate}`;
        recordEventIfNew({
          eventId: evtId,
          eventType: 'dream_sleep_started',
          zoneId: 'bed_area',
          activityId: 'sleep',
          payload: {
            cycleDate: dream.activeWindow.cycleDate,
            source: dream.activeWindow.source,
            trigger: dream.activeWindow.trigger,
            durationMinutes: DREAM_SLEEP_DURATION_MINUTES,
          },
          occurredAt: cursorIso,
        });

        state.current_zone = 'bed_area';
        state.position_uncertain = 0;
        state.current_activity = 'sleep';
        state.activity_status = 'active';
        state.activity_started_at = cursorIso;
        state.activity_planned_end_at = new Date(dream.activeWindow.endMs).toISOString();
        state.last_event_id = evtId;
        state.updated_at = cursorIso;
        return true;
      }
    }

    return false;
  }

  function walkingPolicy() {
    let config;
    try {
      config = parseEnv(readFileSync(mapsEnvPath ?? new URL('../../.env', import.meta.url), 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        return { blocked: { ok: false, code: 'OUTING_POLICY_UNAVAILABLE', error: 'Cannot read outing policy', hint: 'Check LifeSim configuration' } };
      }
    }
    const stayHomeFlags = [policyEnv.LIFESIM_STAY_HOME_MODE, config?.LIFESIM_STAY_HOME_MODE];
    if (stayHomeFlags.some(value => /^(true|1)$/i.test(value))) {
      return {
        disabledByFlag: true,
        blocked: { ok: false, code: 'MAPS_DISABLED_STAY_HOME', stayHomeMode: true, error: 'LifeSim is in stay-home mode', hint: 'Check LifeSim stay-home policy' },
      };
    }
    // Free walking may be enabled explicitly without Mapillary credentials.
    const walkingAllowed = stayHomeFlags.some(value => /^(false|0)$/i.test(value));
    const canPlan = (walkingAllowed ? maps.canPlanWalkingRoute : null) ?? maps.isConfigured;
    if (canPlan && !canPlan.call(maps)) {
      return {
        blocked: { ok: false, code: 'MAPS_DISABLED_STAY_HOME', stayHomeMode: true, error: 'Walking provider is unavailable', hint: 'Check walking provider configuration' },
      };
    }
    return { blocked: null };
  }

  function checkOutingPreconditions(state, force) {
    const { blocked } = walkingPolicy();
    if (blocked) return blocked;
    if (state.active_outing_json) {
      return { ok: false, code: 'OUTING_ALREADY_ACTIVE', error: 'An outing is already active', hint: 'Wait for the active outing to finish' };
    }
    if (worldAuthorityEnabled) {
      const world = readWorldState(db);
      if (!world.localPosition || world.positionUncertain || world.activeTrip) {
        return { ok: false, code: 'WORLD_NOT_AVAILABLE_FOR_LOCAL_WALK', hint: 'Confirm that LifeSim is in its London home area' };
      }
    }
    if (state.current_activity === 'sleep') {
      return { ok: false, code: 'CANNOT_LEAVE_WHILE_SLEEPING', error: 'Cannot start outing while sleeping', hint: 'Wait until awake' };
    }
    if (!force && state.energy < 35) {
      return { ok: false, code: 'PRECONDITION_FAILED:low_energy', error: 'Energy too low for outing', hint: 'Wait until rested' };
    }
    if (!force && state.sleepiness >= 60) {
      return { ok: false, code: 'PRECONDITION_FAILED:sleepy', error: 'Too sleepy for outing', hint: 'Wait until rested' };
    }
    return null;
  }

  function queueOwnerReport(eventId, outingId, kind, occurredAt, expiresAt) {
    db.prepare(`
      INSERT OR IGNORE INTO share_queue (
        share_id, event_id, channel, event_type, priority, payload_json, created_at, expires_at
      ) VALUES (?, ?, 'life-owner', ?, 'admin_alert', ?, ?, ?)
    `).run(`owner-report:${eventId}`, eventId, kind, JSON.stringify({ outingId }), occurredAt, expiresAt);
  }

  function cancelPreparedOuting(state, outing, nowIso, reason) {
    db.prepare("UPDATE outing_sessions SET status='cancelled', updated_at=? WHERE outing_id=?")
      .run(nowIso, outing.outingId);
    db.prepare(`
      UPDATE share_queue SET status='suppressed', reason='outing_cancelled'
      WHERE share_id=? AND status='pending'
    `).run(`owner-report:evt_outing_planned_${outing.outingId}`);
    recordEventIfNew({
      eventId: `evt_outing_cancelled_${outing.outingId}`, eventType: 'outing_cancelled',
      zoneId: state.current_zone, payload: { outingId: outing.outingId, reason }, occurredAt: nowIso,
    });
    const departure = db.prepare('SELECT status FROM share_queue WHERE share_id=?')
      .get(`owner-report:evt_outing_planned_${outing.outingId}`);
    if (departure?.status === 'dispatched' && ownerLifecycleReportsEnabled) {
      queueOwnerReport(`evt_outing_cancelled_${outing.outingId}`, outing.outingId, 'cancelled', nowIso,
        new Date(Date.parse(nowIso) + 120 * 60_000).toISOString());
    }
    state.active_outing_json = null;
  }

  function depart(state, meta, nowMs) {
    const nowIso = new Date(nowMs).toISOString();
    meta.startedAt = nowIso;
    meta.status = 'walking_outbound';
    db.prepare("UPDATE outing_sessions SET status='walking_outbound', started_at=?, updated_at=? WHERE outing_id=?")
      .run(nowIso, nowIso, meta.outingId);
    const totalOutingSec =
      Number(meta.outboundDurationSec || 0) +
      Number(meta.stayDurationMin || 30) * 60 +
      Number(meta.returnDurationSec || 0);

    const prevElapsed = computeElapsedMinutes(state.activity_started_at, nowMs);
    if (prevElapsed > 0) {
      appendHistory({
        activityId: state.current_activity,
        zoneId: state.current_zone,
        startedAt: state.activity_started_at,
        endedAt: nowIso,
        durationMinutes: prevElapsed,
        completionStatus: 'interrupted_for_outing',
        needsAfter: normalizeNeeds(state),
        createdAt: nowIso,
      });
    }

    const evtId = `evt_outing_start_${meta.outingId}`;
    recordEventIfNew({
      eventId: evtId,
      eventType: 'outing_started',
      zoneId: 'outdoor',
      activityId: 'outdoor_walk',
      payload: {
        outingId: meta.outingId,
        destinationName: meta.destinationName,
        destinationCategory: meta.destinationCategory,
        outboundDistanceM: meta.outboundDistanceM,
        outboundDurationSec: meta.outboundDurationSec,
        origin: meta.origin,
        decisionId: meta.decisionId,
        departureReport: meta.departureReport,
      },
      occurredAt: nowIso,
    });

    state.current_zone = 'outdoor';
    state.position_uncertain = 0;
    state.current_activity = 'outdoor_walk';
    state.activity_status = 'walking_outbound';
    state.activity_started_at = nowIso;
    state.activity_planned_end_at = new Date(nowMs + totalOutingSec * 1000).toISOString();
    state.outfit = 'daily_outfit';
    state.active_outing_json = JSON.stringify(meta);
    state.last_reconciled_at = nowIso;
    state.last_event_id = evtId;
    state.updated_at = nowIso;
    persistState(state);
  }

  async function planAndStartOuting({
    preferredTypes = ['park', 'cafe', 'book_store', 'bakery'],
    stayDurationMin = 30,
    force = false,
    waitForSpacing = false,
    placeId = null,
    origin = 'legacy_local',
    decisionId = null,
    notAfterMs = Infinity,
  } = {}) {
    const readPlanningState = db.prepare('SELECT *, (SELECT MAX(rowid) FROM outing_sessions) AS outing_revision FROM life_state WHERE id = 1');
    const initialState = readPlanningState.get();
    const blocked = checkOutingPreconditions(initialState, force);
    if (blocked) return blocked;

    const weatherSnap = await refreshWeather({ forOuting: true });
    if (!force && weatherSnap?.available && weatherSnap.condition === 'thunderstorm') {
      return { ok: false, code: 'PRECONDITION_FAILED:severe_weather', error: 'Thunderstorm blocks outing' };
    }

    const nowMsBeforePlan = Number(now());
    const planRes = await outingEngine.planOuting({
      preferredTypes,
      placeId,
      stayDurationMin,
      weatherSnapshot: weatherSnap,
      seed: seed + Math.floor(nowMsBeforePlan / 1000),
      waitForSpacing,
      sleepFn: mapsSleepFn,
      requireVerifiedRoute: true,
    });
    if (!planRes.ok) {
      return planRes;
    }

    const nowMs = Number(now());
    if (nowMs >= notAfterMs) return { ok: false, code: 'OUTING_INTENT_EXPIRED', hint: 'Wait for a fresh activity decision' };
    const nowIso = new Date(nowMs).toISOString();
    const meta = {
      ...planRes.outingMeta,
      startedAt: nowIso,
      origin,
      decisionId,
      ...(recoverTimedOutings ? { recoverBySchedule: true } : {}),
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      const { outing_revision: freshRevision, ...freshState } = readPlanningState.get();
      const blockedAfterPlanning = checkOutingPreconditions(freshState, force)
        ?? (freshRevision !== initialState.outing_revision || nowMs < Date.parse(freshState.last_reconciled_at)
          ? { ok: false, code: 'OUTING_PLAN_STALE', error: 'LifeSim changed during planning', hint: 'Replan after checking the current state' }
          : null);
      if (blockedAfterPlanning) {
        db.exec('ROLLBACK');
        return blockedAfterPlanning;
      }
      if (origin === 'autonomous') {
        const claim = db.prepare(`
          UPDATE autonomous_decisions SET outcome='outing_created', outing_id=?
          WHERE decision_id=? AND outcome='claimed'
        `).run(meta.outingId, decisionId);
        if (!claim.changes) {
          db.exec('ROLLBACK');
          return { ok: false, code: 'DECISION_CLAIM_REQUIRED', hint: 'Use a current claimed autonomous decision' };
        }
      }
      planRes.persistPlan(nowIso);
      if (ownerLifecycleReportsEnabled) {
        meta.status = 'pre_departure';
        meta.reportDeadline = new Date(nowMs + 120_000).toISOString();
        meta.force = force;
        delete meta.startedAt;
        const plannedEventId = `evt_outing_planned_${meta.outingId}`;
        recordEventIfNew({
          eventId: plannedEventId, eventType: 'outing_planned', zoneId: freshState.current_zone,
          payload: { outingId: meta.outingId, destinationName: meta.destinationName, origin, decisionId },
          occurredAt: nowIso,
        });
        queueOwnerReport(plannedEventId, meta.outingId, 'departure', nowIso, meta.reportDeadline);
        db.prepare("UPDATE outing_sessions SET status='pre_departure' WHERE outing_id=?").run(meta.outingId);
        freshState.active_outing_json = JSON.stringify(meta);
        persistState(freshState);
      } else {
        depart(freshState, meta, nowMs);
      }
      db.exec('COMMIT');

      return { ok: true, outingId: meta.outingId, outingMeta: meta, state: freshState };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  async function inspectOutingStreetView({ fetchImage = false, waitForSpacing = false } = {}) {
    const state = db.prepare('SELECT * FROM life_state WHERE id = 1').get();
    if (!state.active_outing_json) {
      return { ok: false, code: 'NO_ACTIVE_OUTING', error: 'No active outing to inspect' };
    }
    let outing;
    try {
      outing = JSON.parse(state.active_outing_json);
    } catch {
      return { ok: false, code: 'CORRUPT_OUTING_STATE', error: 'Corrupt active_outing_json' };
    }

    if (outing.status === 'pre_departure') {
      return { ok: false, code: 'OUTING_NOT_DEPARTED', hint: 'Wait for departure' };
    }
    const res = await outingEngine.inspectCurrentStreetView({
      outingMeta: outing,
      fetchImage,
      waitForSpacing,
      sleepFn: mapsSleepFn,
    });
    if (res.ok) {
      const nowMs = Number(now());
      const nowIso = new Date(nowMs).toISOString();
      recordEventIfNew({
        eventId: `evt_sv_${outing.outingId}_${res.panoId}_${nowMs}`,
        eventType: 'street_view_inspected',
        zoneId: 'outdoor',
        activityId: 'outdoor_walk',
        payload: {
          outingId: outing.outingId,
          panoId: res.panoId,
          captureDate: res.captureDate,
          acquiredAt: res.acquiredAt,
          isHistoricalReference: true,
          imageFetched: Boolean(res.imageFetched),
        },
        occurredAt: nowIso,
      });
    }
    return res;
  }

  function resumeOuting({ action = 'resume' } = {}) {
    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const state = db.prepare('SELECT * FROM life_state WHERE id = 1').get();
      if (!state.active_outing_json) {
        db.exec('COMMIT');
        return { ok: false, code: 'NO_ACTIVE_OUTING', error: 'No active outing to resume' };
      }
      const outing = JSON.parse(state.active_outing_json);
      if (outing.status === 'pre_departure') {
        if (action !== 'abort') {
          db.exec('COMMIT');
          return { ok: false, code: 'OUTING_NOT_DEPARTED', hint: 'Wait for departure or abort' };
        }
        cancelPreparedOuting(state, outing, nowIso, 'requested');
        persistState(state);
        db.exec('COMMIT');
        return { ok: true, action, outingMeta: null, state };
      }
      const res = outingEngine.resumeOrReplan({ outingMeta: outing, action, cursorMs: nowMs });
      if (res.aborted) {
        state.current_zone = 'floor_living';
        state.position_uncertain = 0;
        state.current_activity = 'rest';
        state.activity_status = 'active';
        state.activity_started_at = nowIso;
        state.activity_planned_end_at = new Date(nowMs + 30 * 60_000).toISOString();
        state.outfit = 'soft_homewear';
        state.active_outing_json = null;
      } else {
        state.position_uncertain = 0;
        state.activity_status = res.outingMeta.status;
        state.active_outing_json = JSON.stringify(res.outingMeta);
      }
      const evtId = `evt_outing_resume_${outing.outingId}_${action}_${nowMs}`;
      recordEventIfNew({
        eventId: evtId,
        eventType: 'outing_resumed',
        zoneId: state.current_zone,
        activityId: state.current_activity,
        payload: { outingId: outing.outingId, action },
        occurredAt: nowIso,
      });
      state.last_reconciled_at = nowIso;
      state.last_event_id = evtId;
      state.updated_at = nowIso;
      persistState(state);
      db.exec('COMMIT');
      return { ok: true, action, outingMeta: res.aborted ? null : res.outingMeta, state };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function reconcile(targetNowMs = Number(now())) {
    const safeTargetMs = Number(targetNowMs);
    db.exec('BEGIN IMMEDIATE');
    try {
      const state = db.prepare('SELECT * FROM life_state WHERE id = 1').get();
      const targetIso = new Date(safeTargetMs).toISOString();
      const lastMs = Date.parse(state.last_reconciled_at);

      if (!Number.isFinite(lastMs) || safeTargetMs < lastMs) {
        db.exec('COMMIT');
        return { ok: true, elapsedMinutes: 0, llmCalls, state };
      }

      const offlineMin = (safeTargetMs - lastMs) / 60_000;
      if (worldAuthorityEnabled) {
        const world = readWorldState(db);
        if (!world.localPosition && !state.active_outing_json) {
          state.last_reconciled_at = targetIso;
          state.updated_at = targetIso;
          persistState(state);
          db.exec('COMMIT');
          return { ok: true, elapsedMinutes: offlineMin, worldAwayOrUnknown: true, llmCalls, state };
        }
      }
      let cursorMs = lastMs;
      let completedOuting = false;

      if (state.active_outing_json) {
        const prepared = JSON.parse(state.active_outing_json);
        if (prepared?.status === 'pre_departure') {
          const report = db.prepare('SELECT status FROM share_queue WHERE share_id=?')
            .get(`owner-report:evt_outing_planned_${prepared.outingId}`);
          const confirmed = report?.status === 'dispatched';
          if (confirmed || safeTargetMs >= Date.parse(prepared.reportDeadline)) {
            const blocked = checkOutingPreconditions({ ...state, active_outing_json: null }, prepared.force);
            if (blocked) {
              cancelPreparedOuting(state, prepared, targetIso, blocked.code);
            } else {
              db.prepare(`
                UPDATE share_queue SET status='expired', reason='report_deadline'
                WHERE share_id=? AND status='pending'
              `).run(`owner-report:evt_outing_planned_${prepared.outingId}`);
              prepared.departureReport = confirmed ? 'confirmed' : 'unconfirmed';
              depart(state, prepared, safeTargetMs);
              db.exec('COMMIT');
              return { ok: true, outingStatus: prepared.status, outingCompleted: false, elapsedMinutes: offlineMin, llmCalls, state };
            }
          }
        }
      }

      if (state.active_outing_json) {
        let outing = null;
        try { outing = JSON.parse(state.active_outing_json); } catch {}
        if (outing && outing.status !== 'pre_departure') {
          if ((offlineMin > 5 && !outing.recoverBySchedule) || outing.status === 'paused_after_restart') {
            if (outing.status !== 'paused_after_restart') {
              outing.pausedFromStatus = outing.status;
              outing.status = 'paused_after_restart';
              outing.pausedAt = targetIso;
              state.active_outing_json = JSON.stringify(outing);
              state.position_uncertain = 1;
              state.activity_status = 'paused_after_restart';
              const evtId = `evt_restart_outing_${outing.outingId || 'active'}`;
              recordEventIfNew({
                eventId: evtId,
                eventType: 'outing_interrupted_restart',
                zoneId: state.current_zone,
                activityId: state.current_activity,
                payload: { offlineMinutes: Math.round(offlineMin * 100) / 100 },
                occurredAt: targetIso,
              });
              state.last_event_id = evtId;
            } else {
              state.position_uncertain = 1;
            }
            state.last_reconciled_at = targetIso;
            state.updated_at = targetIso;
            persistState(state);
            db.exec('COMMIT');
            return {
              ok: true,
              pausedOutingAfterRestart: true,
              outingStatus: outing.status,
              outingCompleted: false,
              elapsedMinutes: offlineMin,
              llmCalls,
              state,
            };
          }

          if (offlineMin > 0) {
            const adv = outingEngine.advanceActiveOuting({
              outingMeta: outing,
              elapsedSec: offlineMin * 60,
              cursorMs: safeTargetMs,
            });

            // Advance needs over the intervals the route engine actually completed.
            const arrived = Date.parse(adv.outingMeta.arrivedAt);
            const returning = Date.parse(adv.outingMeta.returnStartedAt);
            const completed = Date.parse(adv.outingMeta.completedAt);
            const outsideUntil = adv.completed ? completed : safeTargetMs;
            while (cursorMs < outsideUntil) {
              const resting = cursorMs >= arrived && !(cursorMs >= returning);
              const boundary = [arrived, returning].find(ms => ms > cursorMs) ?? outsideUntil;
              const nextMs = Math.min(outsideUntil, boundary, cursorMs + MAX_SUBSTEP_MIN * 60_000);
              Object.assign(state, stepNeeds(state, {
                elapsedMinutes: (nextMs - cursorMs) / 60_000,
                activityDef: resting ? { id: 'rest' } : { id: 'outdoor_walk', energyRatePerHour: -4.5 },
                localTime: getLocalTimeInfo(cursorMs, timeZone),
              }));
              cursorMs = nextMs;
            }

            for (const [field, type] of [['arrivedAt', 'arrived'], ['returnStartedAt', 'returning']]) {
              if (!outing[field] && adv.outingMeta[field]) {
                recordEventIfNew({
                  eventId: `evt_outing_${type}_${outing.outingId}`,
                  eventType: `outing_${type}`,
                  zoneId: 'outdoor',
                  activityId: 'outdoor_outing',
                  payload: { outingId: outing.outingId, recordedAt: targetIso },
                  occurredAt: adv.outingMeta[field],
                });
              }
            }

            if (adv.reachedNewWaypoint && offlineMin <= 5) {
              recordEventIfNew({
                eventId: `evt_wp_${outing.outingId}_${adv.outingMeta.status}_${adv.currentWaypoint?.step_index ?? safeTargetMs}`,
                eventType: 'waypoint_reached',
                zoneId: 'outdoor',
                activityId: 'outdoor_walk',
                payload: {
                  outingId: outing.outingId,
                  stepIndex: adv.currentWaypoint?.step_index ?? 0,
                  instruction: adv.currentWaypoint?.instruction ?? '',
                },
                occurredAt: targetIso,
              });
            }

            if (adv.completed) {
              const completedAt = adv.outingMeta.completedAt;
              const totalDurMin = computeElapsedMinutes(outing.startedAt, Date.parse(completedAt));
              appendHistory({
                activityId: 'outdoor_outing',
                zoneId: 'outdoor',
                startedAt: outing.startedAt,
                endedAt: completedAt,
                durationMinutes: totalDurMin,
                completionStatus: 'completed',
                needsAfter: normalizeNeeds(state),
                createdAt: targetIso,
              });

              const completeEvtId = `evt_outing_complete_${outing.outingId}`;
              recordEventIfNew({
                eventId: completeEvtId,
                eventType: 'outing_completed',
                zoneId: 'outdoor',
                activityId: 'outdoor_outing',
                payload: {
                  outingId: outing.outingId,
                  destinationName: outing.destinationName,
                  factSources: outing.factSources,
                  recordedAt: targetIso,
                },
                occurredAt: completedAt,
              });

              emotionQueue.propose({
                effectId: `eff_outing_${outing.outingId}`,
                eventType: 'outing_completed',
                triggerText: `出门去${outing.destinationName}散了会儿步回来`,
                proposedFeeling: '松口气',
                proposedTrend: 'easing',
              });

              state.current_zone = 'floor_living';
              state.position_uncertain = 0;
              state.current_activity = 'rest';
              state.activity_status = 'active';
              state.activity_started_at = completedAt;
              state.activity_planned_end_at = new Date(completed + 30 * 60_000).toISOString();
              state.outfit = 'soft_homewear';
              state.active_outing_json = null;
              state.last_event_id = completeEvtId;
              completedOuting = true;
              if (ownerLifecycleReportsEnabled && outing.reportDeadline) {
                const expiresAt = new Date(completed + 120 * 60_000).toISOString();
                queueOwnerReport(completeEvtId, outing.outingId, 'home', completedAt, expiresAt);
              }
            } else {
              state.activity_status = adv.outingMeta.status;
              state.active_outing_json = JSON.stringify(adv.outingMeta);
              state.last_reconciled_at = targetIso;
              state.updated_at = targetIso;
              persistState(state);
              db.exec('COMMIT');
              return {
                ok: true, outingStatus: adv.outingMeta.status, outingCompleted: false,
                elapsedMinutes: offlineMin, llmCalls, state,
              };
            }
          } else {
            db.exec('COMMIT');
            return { ok: true, outingStatus: outing.status, outingCompleted: false, elapsedMinutes: 0, llmCalls, state };
          }
        }
      }

      if (!getZone(home, state.current_zone)) {
        state.position_uncertain = 1;
        state.current_zone = 'floor_living';
        state.current_activity = 'rest';
        state.activity_started_at = targetIso;
        state.activity_planned_end_at = new Date(safeTargetMs + 30 * 60_000).toISOString();
        const evtId = `evt_pos_replan_${safeTargetMs}`;
        recordEventIfNew({
          eventId: evtId,
          eventType: 'position_uncertain_replanned',
          zoneId: 'floor_living',
          activityId: 'rest',
          payload: {},
          occurredAt: targetIso,
        });
        state.last_event_id = evtId;
        state.last_reconciled_at = targetIso;
        state.updated_at = targetIso;
        persistState(state);
        db.exec('COMMIT');
        return { ok: true, replannedPosition: true, elapsedMinutes: 0, llmCalls, state };
      }

      let stepCounter = 0;

      while (cursorMs < safeTargetMs) {
        if (applyDreamSyncAtBoundary(state, cursorMs, stepCounter)) {
          stepCounter += 1;
        }

        const def = ACTIVITY_CATALOG[state.current_activity] || ACTIVITY_CATALOG.rest;
        const plannedEndMs = Date.parse(state.activity_planned_end_at);
        const maxSliceEnd = Math.min(safeTargetMs, cursorMs + MAX_SUBSTEP_MIN * 60_000);
        let nextMs = Number.isFinite(plannedEndMs) && plannedEndMs > cursorMs
          ? Math.min(maxSliceEnd, plannedEndMs)
          : maxSliceEnd;

        const dreamAtCur = evaluateDream(cursorMs);
        if (def.id === 'sleep' && dreamAtCur.earlyWakeAtMs && dreamAtCur.earlyWakeAtMs > cursorMs) {
          nextMs = Math.min(nextMs, dreamAtCur.earlyWakeAtMs);
        } else if (def.id !== 'sleep') {
          const dreamAtSliceEnd = evaluateDream(nextMs);
          if (
            dreamAtSliceEnd.activeWindow &&
            !dreamAtSliceEnd.wokenEarly &&
            dreamAtSliceEnd.activeWindow.startMs > cursorMs &&
            dreamAtSliceEnd.activeWindow.startMs < nextMs &&
            !hasDreamCycleStarted(dreamAtSliceEnd.activeWindow.cycleDate)
          ) {
            nextMs = dreamAtSliceEnd.activeWindow.startMs;
          }
        }

        const sliceMin = Math.max(0, (nextMs - cursorMs) / 60_000);
        if (sliceMin > 0) {
          const localTime = getLocalTimeInfo(cursorMs, timeZone);
          const updatedNeeds = stepNeeds(state, {
            elapsedMinutes: sliceMin,
            activityDef: def,
            localTime,
          });
          state.hunger = updatedNeeds.hunger;
          state.energy = updatedNeeds.energy;
          state.sleepiness = updatedNeeds.sleepiness;
          state.hygiene = updatedNeeds.hygiene;
          state.social = updatedNeeds.social;
        }

        cursorMs = nextMs;

        if (def.id === 'sleep') {
          const dreamAtEnd = evaluateDream(cursorMs);
          const sleepElapsedMin = computeElapsedMinutes(state.activity_started_at, cursorMs);
          const isDreamSyncedSleep = String(state.last_event_id || '').startsWith('evt_dream_sleep_start_');
          if (dreamAtEnd.earlyWakeAtMs && cursorMs >= dreamAtEnd.earlyWakeAtMs) {
            finishActivityAndTransition(state, cursorMs, 'woken_by_owner_brief', stepCounter);
            stepCounter += 1;
          } else if (isDreamSyncedSleep) {
            if (Number.isFinite(plannedEndMs) && cursorMs >= plannedEndMs) {
              finishActivityAndTransition(state, cursorMs, 'completed', stepCounter);
              stepCounter += 1;
            }
          } else if (shouldWakeNaturally(state, sleepElapsedMin) || (Number.isFinite(plannedEndMs) && cursorMs >= plannedEndMs)) {
            finishActivityAndTransition(state, cursorMs, 'completed', stepCounter);
            stepCounter += 1;
          }
        } else if (Number.isFinite(plannedEndMs) && cursorMs >= plannedEndMs) {
          finishActivityAndTransition(state, cursorMs, 'completed', stepCounter);
          stepCounter += 1;
        } else {
          const emotionCtx = evaluateEmotion(cursorMs);
          const elapsedInAct = computeElapsedMinutes(state.activity_started_at, cursorMs);
          if (
            emotionCtx?.available &&
            shouldInterruptForMoodShift({
              currentActivityId: state.current_activity,
              elapsedMinutes: elapsedInAct,
              emotionContext: emotionCtx,
            })
          ) {
            finishActivityAndTransition(state, cursorMs, 'interrupted_by_mood_shift', stepCounter);
            stepCounter += 1;
          }
        }
      }

      applyDreamSyncAtBoundary(state, safeTargetMs, stepCounter);

      state.last_reconciled_at = targetIso;
      state.updated_at = targetIso;
      persistState(state);
      db.exec('COMMIT');
      return {
        ok: true, elapsedMinutes: offlineMin, llmCalls, state,
        ...(completedOuting ? { outingStatus: 'completed', outingCompleted: true } : {}),
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function triggerActivity({ activityId, zoneId, eventId = '' } = {}) {
    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const resolvedEventId = String(eventId || `evt_manual_${activityId}_${nowMs}_${crypto.randomBytes(2).toString('hex')}`);

    db.exec('BEGIN IMMEDIATE');
    try {
      const existingEvent = db
        .prepare('SELECT event_id FROM life_events WHERE event_id = ?')
        .get(resolvedEventId);
      if (existingEvent) {
        db.exec('COMMIT');
        return { ok: true, deduplicated: true, eventId: resolvedEventId };
      }

      const state = db.prepare('SELECT * FROM life_state WHERE id = 1').get();
      const inventory = getInventoryMap(db);
      if (worldAuthorityEnabled && !readWorldState(db).localPosition) {
        db.exec('COMMIT');
        return { ok: false, code: 'WORLD_NOT_HOME', hint: 'Confirm the simulated home location before changing indoor activity' };
      }
      const localTime = getLocalTimeInfo(nowMs, timeZone);
      const weatherContext = buildWeatherContext(weather.getCachedWeather(nowMs), localTime);
      const check = validateActivityTransition({
        state,
        homeConfig: home,
        inventory,
        localTime,
        weatherContext,
        activityId,
        zoneId,
      });

      if (!check.ok) {
        db.exec('COMMIT');
        return { ok: false, code: check.code, error: check.error };
      }

      const prevDef = ACTIVITY_CATALOG[state.current_activity];
      if (prevDef && !prevDef.interruptible && state.current_activity !== activityId) {
        db.exec('COMMIT');
        return {
          ok: false,
          code: 'CURRENT_ACTIVITY_NOT_INTERRUPTIBLE',
          error: `Current activity ${state.current_activity} is not interruptible`,
        };
      }

      const prevElapsed = computeElapsedMinutes(state.activity_started_at, nowMs);
      if (prevElapsed > 0) {
        appendHistory({
          activityId: state.current_activity,
          zoneId: state.current_zone,
          startedAt: state.activity_started_at,
          endedAt: nowIso,
          durationMinutes: prevElapsed,
          completionStatus: 'interrupted',
          needsAfter: normalizeNeeds(state),
          createdAt: nowIso,
        });
      }

      const def = check.activityDef;
      const durMin = computeDeterministicDurationMin(def, seed + nowMs);
      const plannedEndIso = new Date(nowMs + durMin * 60_000).toISOString();

      state.current_zone = zoneId;
      state.position_uncertain = 0;
      state.current_activity = def.id;
      state.activity_status = 'active';
      state.activity_started_at = nowIso;
      state.activity_planned_end_at = plannedEndIso;
      state.last_reconciled_at = nowIso;
      state.last_event_id = resolvedEventId;
      state.updated_at = nowIso;

      recordEventIfNew({
        eventId: resolvedEventId,
        eventType: 'activity_triggered',
        zoneId,
        activityId: def.id,
        payload: {},
        occurredAt: nowIso,
      });

      persistState(state);
      db.exec('COMMIT');
      return { ok: true, deduplicated: false, eventId: resolvedEventId, state };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function getSnapshot() {
    const nowMs = Number(now());
    const state = db.prepare('SELECT * FROM life_state WHERE id = 1').get();
    const inventory = getInventoryMap(db);
    const historyCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM activity_history').get()?.cnt ?? 0);
    const recentHistory = db
      .prepare('SELECT activity_id, zone_id, started_at, ended_at, duration_minutes, completion_status FROM activity_history ORDER BY started_at DESC LIMIT 10')
      .all();
    const eventCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM life_events').get()?.cnt ?? 0);
    const dreamNow = evaluateDream(nowMs);
    const emotionNow = evaluateEmotion(nowMs);
    const localNow = getLocalTimeInfo(nowMs, timeZone);
    const weatherCtx = buildWeatherContext(weather.getCachedWeather(nowMs), localNow);
    const outdoorReadiness = Math.round(
      Number(emotionNow.outdoorWillingness ?? 0.55) * Number(weatherCtx.outdoorWeatherFactor ?? 0.5) * 100,
    ) / 100;
    const habitSummary = habitEngine.getSummary();
    const econBalance = economy.getBalance();
    const txCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM virtual_transactions').get()?.cnt ?? 0);
    const arrangement = decoration.getArrangement();
    const pendingShareCount = Number(
      db.prepare("SELECT COUNT(*) AS cnt FROM share_queue WHERE status = 'pending'").get()?.cnt ?? 0,
    );
    const totalPhotos = Number(db.prepare('SELECT COUNT(*) AS cnt FROM photo_archive').get()?.cnt ?? 0);
    const pendingPhotos = Number(
      db.prepare("SELECT COUNT(*) AS cnt FROM photo_archive WHERE status = 'pending_backend'").get()?.cnt ?? 0,
    );
    const focusState = readPetFocusState(petFocusPath);
    const mapsStatus = getMapsAvailability();

    let activeOutingSummary = null;
    if (state.active_outing_json) {
      try {
        const parsed = JSON.parse(state.active_outing_json);
        activeOutingSummary = outingEngine.getOutingDetails(parsed.outingId) || {
          outingId: parsed.outingId || null,
          status: parsed.status || 'unknown',
          destinationName: parsed.destinationName || '',
        };
      } catch {}
    }

    return {
      home: {
        homeId: home.homeId,
        version: home.version,
        areaLabel: sanitizeLocationLabel(home.areaLabel, { isPrivateHome: true }),
        timezone: timeZone,
      },
      world: {
        areaLabel: sanitizeLocationLabel(home.areaLabel, { isPrivateHome: true }),
        timezone: timeZone,
        outdoorReadiness,
        weather: {
          available: weatherCtx.available,
          unknown: weatherCtx.unknown,
          stale: weatherCtx.stale,
          source: weatherCtx.source,
          fetchedAt: weatherCtx.fetchedAt || null,
          condition: weatherCtx.condition,
          temperatureC: weatherCtx.temperatureC ?? null,
          apparentTemperatureC: weatherCtx.apparentTemperatureC ?? null,
          precipitationProbability: weatherCtx.precipitationProbability ?? null,
          windSpeedKmh: weatherCtx.windSpeedKmh ?? null,
          sunrise: weatherCtx.sunrise ?? null,
          sunset: weatherCtx.sunset ?? null,
          isDaylight: weatherCtx.isDaylight,
          hasWindowSunlight: weatherCtx.hasWindowSunlight,
          outdoorWeatherFactor: weatherCtx.outdoorWeatherFactor,
        },
      },
      maps: {
        enabled: Boolean(mapsStatus.enabled),
        disabledByFlag: Boolean(mapsStatus.disabledByFlag),
        mode: mapsStatus.mode,
      },
      outing: activeOutingSummary,
      quota: qGuard.getStatus(),
      economy: {
        virtualBalance: econBalance.balance,
        currency: econBalance.currency,
        simulated: true,
        realMonetaryValue: false,
        transactionCount: txCount,
      },
      decoration: {
        currentVersion: arrangement.currentVersion,
        activeObjectCount: arrangement.activeObjectCount,
        zonesSummary: arrangement.zones.map((z) => ({
          zoneId: z.zoneId,
          objectCount: z.objects.length,
          remainingCapacity: z.remainingCapacity,
        })),
      },
      sharing: {
        pendingCount: pendingShareCount,
      },
      photoArchive: {
        totalPhotos,
        pendingBackend: pendingPhotos,
      },
      petFocus: {
        available: Boolean(focusState.available),
        focusActive: Boolean(focusState.focusActive),
      },
      dreamSync: {
        available: Boolean(dreamNow.available),
        activeCycleDate: dreamNow.cycleDate,
        source: dreamNow.source,
        wokenEarly: Boolean(dreamNow.wokenEarly),
        sleepDurationMinutes: DREAM_SLEEP_DURATION_MINUTES,
      },
      emotionSync: {
        available: Boolean(emotionNow.available),
        vetoActive: Boolean(emotionNow.vetoActive),
        dominantFeeling: emotionNow.dominantFeeling,
        moodProfile: emotionNow.moodProfile,
        outdoorWillingness: emotionNow.outdoorWillingness,
        socialWillingness: emotionNow.socialWillingness,
        queuedProposals: emotionQueue.countPending(),
      },
      habits: {
        profileCount: habitSummary.profileCount,
        totalSamples: habitSummary.totalSamples,
        weekdayWakeMinutes: habitSummary.weekdayWakeMinutes,
        weekendWakeMinutes: habitSummary.weekendWakeMinutes,
      },
      state,
      inventory,
      historyCount,
      recentHistory,
      eventCount,
      llmCalls,
    };
  }

  function getMapsAvailability() {
    // The free provider reports imagery credentials separately from walking availability.
    if (typeof maps.getStatus !== 'function') {
      return { enabled: false, disabledByFlag: true, hasApiKey: false, configured: false, mode: 'stay_home_indoor_only' };
    }
    const status = maps.getStatus();
    const { blocked, disabledByFlag } = walkingPolicy();
    const enabled = !blocked && (status.enabled ?? Boolean(maps.canPlanWalkingRoute || maps.isConfigured));
    return {
      ...status,
      enabled,
      disabledByFlag: Boolean(disabledByFlag || status.disabledByFlag),
      mode: enabled ? (status.mode ?? 'maps_ready') : 'stay_home_indoor_only',
    };
  }

  function getEconomyState({ limit = 20 } = {}) {
    return {
      ...economy.getBalance(),
      transactions: economy.getTransactions({ limit }),
    };
  }

  function runAutonomousRestockCheck({ cooldownMs = 0 } = {}) {
    const check = economy.chooseAutonomousRestock({ inventoryMap: getInventoryMap(db) });
    if (!check.shouldRestock) {
      return {
        ok: true,
        restocked: false,
        reason: 'stock_sufficient_or_insufficient_balance',
      };
    }
    const safeCooldownMs = Math.max(0, Number(cooldownMs) || 0);
    if (safeCooldownMs > 0) {
      try {
        const last = db
          .prepare(
            "SELECT created_at FROM virtual_transactions WHERE tx_type = 'purchase' AND status = 'completed' AND item_id = ? ORDER BY created_at DESC LIMIT 1",
          )
          .get(check.itemId);
        const lastMs = last?.created_at ? Date.parse(last.created_at) : NaN;
        if (Number.isFinite(lastMs) && Number(now()) - lastMs < safeCooldownMs) {
          return {
            ok: true,
            restocked: false,
            reason: 'restock_cooldown',
            itemId: check.itemId,
          };
        }
      } catch {}
    }
    const purchaseRes = economy.purchaseItem({
      itemId: check.itemId,
      quantity: check.quantity,
    });
    return {
      ...purchaseRes,
      restocked: Boolean(purchaseRes.ok),
      triggerReason: check.reason,
    };
  }

  function considerEventForSharing(opts = {}) {
    const focus = readPetFocusState(petFocusPath);
    const emo = evaluateEmotion(Number(now()));
    return sharingJournal.considerEventForSharing({
      focusActive: focus.focusActive,
      socialWillingness: emo.socialWillingness ?? 0.5,
      ...opts,
    });
  }

  function buildCurrentSceneContext({
    location = null,
    streetViewReferences = [],
    placeReferences = [],
    renderingMode = 'location_inspired',
    cameraComposition = null,
  } = {}) {
    const snap = getSnapshot();
    const localTime = getLocalTimeInfo(Number(now()), timeZone);
    const resolvedLocation =
      location ||
      (snap.outing
        ? {
            locationId: snap.outing.destinationPlaceId || snap.outing.outingId,
            displayName: snap.outing.destinationName,
            category: snap.outing.destinationCategory,
            scope: 'public_outdoor',
            verified: true,
          }
        : {
            locationId: 'home_fixture_studio',
            displayName: HOME_PUBLIC_AREA_LABEL,
            category: 'home_studio',
            scope: 'private_residential',
            isPrivateHome: true,
          });

    const arr = decoration.getArrangement();
    const zoneObjs = arr.zones.find((z) => z.zoneId === snap.state.current_zone)?.objects || [];
    return buildSceneContext({
      location: resolvedLocation,
      activity: {
        activityId: snap.state.current_activity,
        zoneId: snap.state.current_zone,
        label: ACTIVITY_CATALOG[snap.state.current_activity]?.label || snap.state.current_activity,
      },
      localTime,
      weather: snap.world.weather,
      streetViewReferences,
      placeReferences,
      roomObjects: zoneObjs,
      renderingMode,
      cameraComposition,
    });
  }

  function evaluateAutonomousPhoto(opts = {}) {
    const snap = getSnapshot();
    const emo = evaluateEmotion(Number(now()));
    const sceneCtx = opts.sceneContext || buildCurrentSceneContext(opts);
    const recentPhotos = selfieBridge.listRecent({ limit: 25 });
    return evaluatePhotographyDecision({
      activityId: snap.state.current_activity,
      locationId: sceneCtx.location.locationId,
      locationScope: sceneCtx.location.scope,
      locationCategory: sceneCtx.environment.category,
      emotionContext: emo,
      weatherContext: snap.world.weather,
      recentPhotos,
      sceneHash: sceneCtx.sceneHash,
      nowMs: Number(now()),
      ...opts,
    });
  }

  async function requestLifeSelfie(opts = {}) {
    const snap = getSnapshot();
    const sceneContext = opts.sceneContext || buildCurrentSceneContext(opts);
    return selfieBridge.requestSelfie({
      sceneContext,
      outfitReference: opts.outfitReference || { outfitId: snap.state.outfit, version: 'v1' },
      activityId: opts.activityId ?? snap.state.current_activity,
      outingId: opts.outingId ?? (snap.outing?.outingId || null),
      locationId: opts.locationId || sceneContext.location.locationId,
      locationCategory: opts.locationCategory || sceneContext.environment.category,
      locationScope: opts.locationScope || sceneContext.location.scope,
      cameraComposition: opts.cameraComposition || sceneContext.camera.composition,
      renderingMode: opts.renderingMode || sceneContext.renderingMode,
    });
  }

  return {
    reconcile,
    triggerActivity,
    refreshWeather,
    planAndStartOuting,
    inspectOutingStreetView,
    resumeOuting,
    getSnapshot,
    getMapsAvailability,
    browseCatalogue: (opts) => economy.browseCatalogue(opts),
    purchaseVirtualItem: (opts) => economy.purchaseItem(opts),
    grantVirtualAllowance: (opts) => economy.grantAllowance(opts),
    getEconomyState,
    runAutonomousRestockCheck,
    placeDecoration: (opts) => decoration.placeObject(opts),
    moveDecoration: (opts) => decoration.moveObject(opts),
    removeDecoration: (opts) => decoration.removeObject(opts),
    replaceDecoration: (opts) => decoration.replaceObject(opts),
    restoreHomeArrangement: (targetVersion) => decoration.restoreVersion(targetVersion),
    getHomeArrangement: () => decoration.getArrangement(),
    considerEventForSharing,
    listPendingShares: (opts) => sharingJournal.listPendingShares(opts),
    dispatchOwnerReports: opts => ownerLifecycleReportsEnabled
      ? sharingJournal.dispatchOwnerReports({ ...opts, worldAuthorityEnabled })
      : { ok: true, dispatched: 0, disabled: true },
    listPublicLifeCandidates: sharingJournal.listPublicLifeCandidates,
    reserveLifeShare: sharingJournal.reserveLifeShare,
    dispatchLifeShares: sharingJournal.dispatchLifeShares,
    dispatchPendingShares: (opts) => sharingJournal.dispatchPendingShares(opts),
    generateDailySummary: (opts) => sharingJournal.generateDailySummary(opts),
    getDailySummary: (localDate) => sharingJournal.getDailySummary(localDate),
    listDailySummaries: (opts) => sharingJournal.listDailySummaries(opts),
    getPetSyncState: () => buildPetSyncState(getSnapshot()),
    writePetSyncSnapshot: (targetPath = petSnapshotPath) => writePetSyncSnapshot(getSnapshot(), targetPath),
    getMonitoringReport: () =>
      buildMonitoringReport({
        db,
        snapshot: getSnapshot(),
        mapsStatus: getMapsAvailability(),
        focusState: readPetFocusState(petFocusPath),
      }),
    buildCurrentSceneContext,
    evaluateAutonomousPhoto,
    requestLifeSelfie,
    getPhotoArchive: () => selfieBridge,
    habitEngine,
    emotionQueue,
    drainQueuedEffects: (opts) => emotionQueue.drainQueuedEffects(opts),
    weather,
    quotaGuard: qGuard,
    outingEngine,
    economy,
    decoration,
    sharingJournal,
    selfieBridge,
    photoArchive: selfieBridge,
  };
}
