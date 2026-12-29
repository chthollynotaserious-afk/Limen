import {lifeAsset} from '../../paths.mjs';
import fs from 'node:fs';
import { assertNoResidentialLeak } from '../../security/privacy-guard.mjs';

export const DEFAULT_WORLD_CONFIG_PATH = lifeAsset('world.fixture.json');
export const WEATHER_CACHE_KEY = 'weather:open-meteo:home';

const numOrNull = (v) => (Number.isFinite(Number(v)) && v !== null ? Number(v) : null);

export function loadWorldConfig(configPath = DEFAULT_WORLD_CONFIG_PATH) {
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  assertNoResidentialLeak(parsed.areaLabel, 'worldConfig.areaLabel');
  return parsed;
}

export function mapWmoWeatherCode(code) {
  const c = Number(code);
  if (!Number.isFinite(c)) return 'unknown';
  if (c === 0) return 'clear';
  if (c === 1 || c === 2) return 'partly_cloudy';
  if (c === 3) return 'overcast';
  if (c === 45 || c === 48) return 'fog';
  if ([51, 53, 55, 56, 57].includes(c)) return 'drizzle';
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(c)) return 'rain';
  if ([71, 73, 75, 77, 85, 86].includes(c)) return 'snow';
  if ([95, 96, 99].includes(c)) return 'thunderstorm';
  return 'unknown';
}

export function normalizeOpenMeteoPayload(raw, { fetchedAtIso, timeZone = 'Europe/London' } = {}) {
  if (!raw || typeof raw !== 'object' || !raw.current) {
    throw new Error('Invalid Open-Meteo payload: missing current section');
  }

  const cur = raw.current;
  const dailyRaw = raw.daily || {};
  const hourlyRaw = raw.hourly || {};

  const dailyTimes = Array.isArray(dailyRaw.time) ? dailyRaw.time : [];
  const daily = dailyTimes.slice(0, 3).map((date, idx) => {
    const code = numOrNull(dailyRaw.weather_code?.[idx]);
    return {
      date: String(date),
      weatherCode: code,
      condition: mapWmoWeatherCode(code),
      tempMaxC: numOrNull(dailyRaw.temperature_2m_max?.[idx]),
      tempMinC: numOrNull(dailyRaw.temperature_2m_min?.[idx]),
      precipitationProbabilityMax: numOrNull(dailyRaw.precipitation_probability_max?.[idx]),
      sunrise: dailyRaw.sunrise?.[idx] ? String(dailyRaw.sunrise[idx]) : null,
      sunset: dailyRaw.sunset?.[idx] ? String(dailyRaw.sunset[idx]) : null,
    };
  });

  const hourlyTimes = Array.isArray(hourlyRaw.time) ? hourlyRaw.time : [];
  const hourly = hourlyTimes.slice(0, 24).map((t, idx) => {
    const code = numOrNull(hourlyRaw.weather_code?.[idx]);
    return {
      time: String(t),
      temperatureC: numOrNull(hourlyRaw.temperature_2m?.[idx]),
      precipitationProbability: numOrNull(hourlyRaw.precipitation_probability?.[idx]),
      cloudCover: numOrNull(hourlyRaw.cloud_cover?.[idx]),
      windSpeedKmh: numOrNull(hourlyRaw.wind_speed_10m?.[idx]),
      weatherCode: code,
      condition: mapWmoWeatherCode(code),
    };
  });

  const curTime = cur.time ? String(cur.time) : fetchedAtIso;
  const curHourPrefix = curTime.slice(0, 13);
  const matchingHour = hourly.find((h) => h.time.startsWith(curHourPrefix));
  const curCode = numOrNull(cur.weather_code);

  return {
    provider: 'open-meteo',
    timezone: timeZone,
    fetchedAt: fetchedAtIso,
    current: {
      temperatureC: numOrNull(cur.temperature_2m),
      apparentTemperatureC: numOrNull(cur.apparent_temperature),
      precipitationMm: numOrNull(cur.precipitation),
      precipitationProbability:
        numOrNull(cur.precipitation_probability) ??
        matchingHour?.precipitationProbability ??
        daily[0]?.precipitationProbabilityMax ??
        null,
      cloudCover: numOrNull(cur.cloud_cover),
      windSpeedKmh: numOrNull(cur.wind_speed_10m),
      weatherCode: curCode,
      condition: mapWmoWeatherCode(curCode),
      isDay: cur.is_day === 1 || cur.is_day === true,
      observedAt: curTime,
    },
    daily,
    hourly,
  };
}

export function createOpenMeteoProvider({
  db,
  worldConfig = null,
  cacheKey = WEATHER_CACHE_KEY,
  worldConfigPath = DEFAULT_WORLD_CONFIG_PATH,
  fetchFn = globalThis.fetch,
  now = Date.now,
} = {}) {
  if (!db) throw new Error('createOpenMeteoProvider requires an open SQLite db');
  const cfg = worldConfig || loadWorldConfig(worldConfigPath);
  const wCfg = cfg.weather || {};
  const coords = cfg.coarseCoordinates || {};
  const timeZone = cfg.timezone || 'Europe/London';
  const refreshIntervalMs = Number(wCfg.refreshIntervalMs ?? 3 * 3600_000);
  const outingPrecheckMaxAgeMs = Number(wCfg.outingPrecheckMaxAgeMs ?? 30 * 60_000);
  const staleMaxAgeMs = Number(wCfg.staleMaxAgeMs ?? 12 * 3600_000);
  const timeoutMs = Number(wCfg.timeoutMs ?? 8000);

  const stmtGetCache = db.prepare(`
    SELECT provider, payload_json, fetched_at, expires_at, stale_until
    FROM world_cache
    WHERE cache_key = ?
  `);

  const stmtUpsertCache = db.prepare(`
    INSERT INTO world_cache (cache_key, provider, payload_json, fetched_at, expires_at, stale_until)
    VALUES (?, 'open-meteo', ?, ?, ?, ?)
    ON CONFLICT (cache_key) DO UPDATE SET
      provider = excluded.provider,
      payload_json = excluded.payload_json,
      fetched_at = excluded.fetched_at,
      expires_at = excluded.expires_at,
      stale_until = excluded.stale_until
  `);

  function buildForecastUrl() {
    const endpoint = String(wCfg.endpoint || 'https://api.open-meteo.com/v1/forecast');
    const u = new URL(endpoint);
    u.searchParams.set('latitude', String(coords.latitude));
    u.searchParams.set('longitude', String(coords.longitude));
    u.searchParams.set('timezone', timeZone);
    u.searchParams.set('forecast_days', '3');
    u.searchParams.set(
      'current',
      'temperature_2m,apparent_temperature,is_day,precipitation,weather_code,cloud_cover,wind_speed_10m',
    );
    u.searchParams.set(
      'hourly',
      'temperature_2m,precipitation_probability,weather_code,cloud_cover,wind_speed_10m',
    );
    u.searchParams.set(
      'daily',
      'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset',
    );
    return u.toString();
  }

  function getCachedWeather(atNowMs = Number(now())) {
    const row = stmtGetCache.get(cacheKey);
    if (!row) {
      return {
        available: false,
        unknown: true,
        stale: false,
        source: 'unavailable',
        condition: 'unknown',
        fetchedAt: null,
        expiresAt: null,
        data: null,
      };
    }

    const staleUntilMs = Date.parse(row.stale_until);
    const expiresAtMs = Date.parse(row.expires_at);
    if (!Number.isFinite(staleUntilMs) || atNowMs > staleUntilMs) {
      return {
        available: false,
        unknown: true,
        stale: false,
        source: 'unavailable',
        condition: 'unknown',
        fetchedAt: row.fetched_at,
        expiresAt: row.expires_at,
        data: null,
      };
    }

    let data = null;
    try {
      data = JSON.parse(row.payload_json);
    } catch {
      return {
        available: false,
        unknown: true,
        stale: false,
        source: 'unavailable',
        condition: 'unknown',
        fetchedAt: null,
        expiresAt: null,
        data: null,
      };
    }

    const isStale = !Number.isFinite(expiresAtMs) || atNowMs > expiresAtMs;
    return {
      available: true,
      unknown: false,
      stale: isStale,
      source: isStale ? 'cache_stale' : 'cache_fresh',
      condition: data?.current?.condition || 'unknown',
      fetchedAt: row.fetched_at,
      expiresAt: row.expires_at,
      data,
    };
  }

  async function refreshIfNeeded({ force = false, forOuting = false } = {}) {
    const nowMs = Number(now());
    const cached = getCachedWeather(nowMs);

    if (!force && cached.available && !cached.stale) {
      const fetchedMs = Date.parse(cached.fetchedAt);
      const ageMs = Number.isFinite(fetchedMs) ? nowMs - fetchedMs : Infinity;
      if (!forOuting || ageMs < outingPrecheckMaxAgeMs) {
        return cached;
      }
    }

    try {
      if (typeof fetchFn !== 'function') {
        throw new Error('No fetch implementation available');
      }
      const res = await fetchFn(buildForecastUrl(), {
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (!res || !res.ok) {
        throw new Error(`Open-Meteo HTTP ${res?.status ?? 'error'}`);
      }
      const raw = await res.json();
      const fetchedAtIso = new Date(nowMs).toISOString();
      const expiresAtIso = new Date(nowMs + refreshIntervalMs).toISOString();
      const staleUntilIso = new Date(nowMs + staleMaxAgeMs).toISOString();
      const normalized = normalizeOpenMeteoPayload(raw, { fetchedAtIso, timeZone });

      stmtUpsertCache.run(
        cacheKey,
        JSON.stringify(normalized),
        fetchedAtIso,
        expiresAtIso,
        staleUntilIso,
      );

      return {
        available: true,
        unknown: false,
        stale: false,
        source: 'live',
        condition: normalized.current.condition,
        fetchedAt: fetchedAtIso,
        expiresAt: expiresAtIso,
        data: normalized,
      };
    } catch (err) {
      const fallback = getCachedWeather(nowMs);
      return {
        ...fallback,
        fetchError: String(err?.message || err),
      };
    }
  }

  return {
    getCachedWeather,
    refreshIfNeeded,
  };
}
