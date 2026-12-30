import { getLocalTimeInfo } from '../scheduler/clock.mjs';

export const DEFAULT_EMA_ALPHA = 0.1;
export const DEFAULT_HISTOGRAM_DECAY = 0.95;

export function circularMinutesEma(prevMinutes, sampleMinutes, alpha = DEFAULT_EMA_ALPHA) {
  const safeSample = ((Number(sampleMinutes) % 1440) + 1440) % 1440;
  if (prevMinutes === null || prevMinutes === undefined || !Number.isFinite(Number(prevMinutes))) {
    return Math.round(safeSample * 100) / 100;
  }
  const safePrev = ((Number(prevMinutes) % 1440) + 1440) % 1440;
  const t1 = (safePrev / 1440) * 2 * Math.PI;
  const t2 = (safeSample / 1440) * 2 * Math.PI;
  const x = (1 - alpha) * Math.cos(t1) + alpha * Math.cos(t2);
  const y = (1 - alpha) * Math.sin(t1) + alpha * Math.sin(t2);
  let angle = Math.atan2(y, x);
  if (angle < 0) angle += 2 * Math.PI;
  const minutes = ((angle / (2 * Math.PI)) * 1440) % 1440;
  return Math.round(minutes * 100) / 100;
}

export function getTimeBucket(hour) {
  const h = ((Math.floor(Number(hour) || 0) % 24) + 24) % 24;
  if (h < 4) return '00-04';
  if (h < 8) return '04-08';
  if (h < 12) return '08-12';
  if (h < 16) return '12-16';
  if (h < 20) return '16-20';
  return '20-24';
}

export function createHabitEngine({
  db,
  alpha = DEFAULT_EMA_ALPHA,
  decay = DEFAULT_HISTOGRAM_DECAY,
  timeZone = 'Europe/London',
} = {}) {
  if (!db) throw new Error('createHabitEngine requires an open SQLite db');

  const stmtGet = db.prepare('SELECT profile_key, category, data_json, sample_count FROM habit_profiles WHERE profile_key = ?');
  const stmtUpsert = db.prepare(`
    INSERT INTO habit_profiles (profile_key, category, data_json, sample_count, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (profile_key) DO UPDATE SET
      data_json = excluded.data_json,
      sample_count = excluded.sample_count,
      updated_at = excluded.updated_at
  `);

  function loadProfile(key) {
    const row = stmtGet.get(key);
    if (!row) return { data: null, sampleCount: 0 };
    try {
      return { data: JSON.parse(row.data_json), sampleCount: Number(row.sample_count || 0) };
    } catch {
      return { data: null, sampleCount: 0 };
    }
  }

  function saveProfile(key, category, data, sampleCount, updatedAt) {
    stmtUpsert.run(key, category, JSON.stringify(data), sampleCount, updatedAt);
  }

  function recordActivityCompleted({
    activityId,
    startedAtIso,
    endedAtIso,
    durationMinutes = 0,
    completionStatus = 'completed',
  } = {}) {
    if (!activityId || !startedAtIso || !endedAtIso) return;
    const startedMs = Date.parse(startedAtIso);
    const endedMs = Date.parse(endedAtIso);
    if (!Number.isFinite(startedMs) || !Number.isFinite(endedMs)) return;

    const localStart = getLocalTimeInfo(startedMs, timeZone);
    const localEnd = getLocalTimeInfo(endedMs, timeZone);
    const dayType = localStart.isWeekend ? 'weekend' : 'weekday';
    const bucket = getTimeBucket(localStart.hour);
    const nowIso = endedAtIso;

    // 1. Sleep bedtime & wake time circular EMAs
    if (activityId === 'sleep') {
      const bedKey = `bedtime:${dayType}`;
      const bedProf = loadProfile(bedKey);
      const nextBedMin = circularMinutesEma(bedProf.data?.emaMinutes, localStart.localMinutesOfDay, alpha);
      saveProfile(bedKey, 'sleep_timing', { emaMinutes: nextBedMin }, bedProf.sampleCount + 1, nowIso);

      const endDayType = localEnd.isWeekend ? 'weekend' : 'weekday';
      const wakeKey = `wake_time:${endDayType}`;
      const wakeProf = loadProfile(wakeKey);
      const nextWakeMin = circularMinutesEma(wakeProf.data?.emaMinutes, localEnd.localMinutesOfDay, alpha);
      saveProfile(wakeKey, 'sleep_timing', { emaMinutes: nextWakeMin }, wakeProf.sampleCount + 1, nowIso);
    }

    // 2. Meal time-of-day histogram
    if (activityId === 'eat') {
      const mealKey = `meal_hours:${dayType}`;
      const mealProf = loadProfile(mealKey);
      const hist = { ...(mealProf.data?.hours || {}) };
      for (const h of Object.keys(hist)) {
        hist[h] = Math.round(Number(hist[h]) * decay * 1000) / 1000;
      }
      const hourKey = String(localStart.hour);
      hist[hourKey] = Math.round(((Number(hist[hourKey]) || 0) + 1) * 1000) / 1000;
      saveProfile(mealKey, 'meal_histogram', { hours: hist }, mealProf.sampleCount + 1, nowIso);
    }

    // 3. Weekday / weekend activity affinity
    const affKey = `activity_affinity:${dayType}`;
    const affProf = loadProfile(affKey);
    const weights = { ...(affProf.data?.weights || {}) };
    for (const k of Object.keys(weights)) {
      weights[k] = Math.round(Number(weights[k]) * 0.985 * 1000) / 1000;
    }
    weights[activityId] = Math.round(((Number(weights[activityId]) || 0) + 1) * 1000) / 1000;
    saveProfile(affKey, 'activity_affinity', { weights }, affProf.sampleCount + 1, nowIso);

    // 4. Time-of-day bucket activity affinity
    const todKey = `tod_activity:${bucket}`;
    const todProf = loadProfile(todKey);
    const todWeights = { ...(todProf.data?.weights || {}) };
    for (const k of Object.keys(todWeights)) {
      todWeights[k] = Math.round(Number(todWeights[k]) * decay * 1000) / 1000;
    }
    todWeights[activityId] = Math.round(((Number(todWeights[activityId]) || 0) + 1) * 1000) / 1000;
    saveProfile(todKey, 'tod_histogram', { weights: todWeights }, todProf.sampleCount + 1, nowIso);

    // 5. Preferred duration EMA (completed activities only)
    const dur = Number(durationMinutes);
    if (completionStatus === 'completed' && Number.isFinite(dur) && dur > 0) {
      const durKey = `preferred_duration:${activityId}`;
      const durProf = loadProfile(durKey);
      const prevDur = durProf.data?.emaMinutes;
      const nextDur = prevDur !== undefined && Number.isFinite(Number(prevDur))
        ? Math.round((Number(prevDur) * (1 - alpha) + dur * alpha) * 100) / 100
        : Math.round(dur * 100) / 100;
      saveProfile(durKey, 'duration_ema', { emaMinutes: nextDur }, durProf.sampleCount + 1, nowIso);
    }
  }

  function computeShareRatio(weightsMap, activityId) {
    const entries = Object.entries(weightsMap || {});
    if (entries.length === 0) return null;
    const total = entries.reduce((acc, [, v]) => acc + Number(v || 0), 0);
    if (total <= 0) return null;
    const mine = Number(weightsMap[activityId] || 0);
    const baseline = 1 / Math.max(4, entries.length);
    return (mine / total) / baseline;
  }

  function getActivityPreferenceBoost({ activityId, localTime = {} } = {}) {
    const dayType = localTime?.isWeekend ? 'weekend' : 'weekday';
    const bucket = getTimeBucket(localTime?.hour ?? 12);

    const affProf = loadProfile(`activity_affinity:${dayType}`);
    const todProf = loadProfile(`tod_activity:${bucket}`);

    const ratios = [];
    if (affProf.sampleCount >= 3) {
      const r = computeShareRatio(affProf.data?.weights, activityId);
      if (r !== null) ratios.push(r);
    }
    if (todProf.sampleCount >= 3) {
      const r = computeShareRatio(todProf.data?.weights, activityId);
      if (r !== null) ratios.push(r);
    }
    if (ratios.length === 0) return 1.0;

    const avgRatio = ratios.reduce((a, b) => a + b, 0) / ratios.length;
    const boost = 0.8 + Math.min(0.55, Math.max(0, avgRatio * 0.25));
    return Math.round(boost * 1000) / 1000;
  }

  function getPreferredDurationMin({ activityId, activityDef, fallbackDurationMin } = {}) {
    const min = Number(activityDef?.minDurationMin ?? 15);
    const max = Number(activityDef?.maxDurationMin ?? 60);
    const fallback = Math.min(max, Math.max(min, Number(fallbackDurationMin) || min));

    const durProf = loadProfile(`preferred_duration:${activityId}`);
    if (durProf.sampleCount < 3 || !Number.isFinite(Number(durProf.data?.emaMinutes))) {
      return fallback;
    }
    const blended = 0.5 * Number(durProf.data.emaMinutes) + 0.5 * fallback;
    return Math.round(Math.min(max, Math.max(min, blended)));
  }

  function getSummary() {
    const rows = db.prepare('SELECT profile_key, category, data_json, sample_count FROM habit_profiles').all();
    const profiles = {};
    let totalSamples = 0;
    for (const r of rows) {
      totalSamples += Number(r.sample_count || 0);
      try {
        profiles[r.profile_key] = {
          category: r.category,
          sampleCount: Number(r.sample_count || 0),
          data: JSON.parse(r.data_json),
        };
      } catch {}
    }
    return {
      profileCount: rows.length,
      totalSamples,
      weekdayWakeMinutes: profiles['wake_time:weekday']?.data?.emaMinutes ?? null,
      weekendWakeMinutes: profiles['wake_time:weekend']?.data?.emaMinutes ?? null,
      weekdayBedtimeMinutes: profiles['bedtime:weekday']?.data?.emaMinutes ?? null,
      weekendBedtimeMinutes: profiles['bedtime:weekend']?.data?.emaMinutes ?? null,
      profiles,
    };
  }

  return {
    recordActivityCompleted,
    getActivityPreferenceBoost,
    getPreferredDurationMin,
    getSummary,
  };
}
