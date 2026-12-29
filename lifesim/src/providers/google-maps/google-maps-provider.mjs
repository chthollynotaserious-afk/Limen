import {lifeData} from '../../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_ENV_PATH = lifeData('lifesim.env');
export const PLACES_PRO_FIELD_MASK =
  'places.id,places.displayName,places.primaryType,places.location,places.shortFormattedAddress';
export const ROUTES_ESSENTIALS_FIELD_MASK =
  'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.steps';

const PLACES_CACHE_TTL_MS = 24 * 3600_000;

function parseMapsEnv(envPath = DEFAULT_ENV_PATH) {
  if (!envPath || !fs.existsSync(envPath)) {
    return { apiKey: '', disabledByFlag: false, envExists: false };
  }
  const raw = fs.readFileSync(envPath, 'utf8');
  let apiKey = '';
  let disabledByFlag = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("\'") && v.endsWith("\'"))) {
      v = v.slice(1, -1);
    }
    if (k === 'GOOGLE_MAPS_DISABLED') {
      const normalized = v.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1') {
        disabledByFlag = true;
      }
    } else if (k === 'GOOGLE_MAPS_API_KEY') {
      apiKey = v;
    }
  }
  return { apiKey, disabledByFlag, envExists: true };
}

export function getMapsEnvStatus(envPath = DEFAULT_ENV_PATH) {
  const { apiKey, disabledByFlag } = parseMapsEnv(envPath);
  const hasApiKey = Boolean(apiKey);
  const enabled = !disabledByFlag && hasApiKey;
  return {
    enabled,
    disabledByFlag,
    hasApiKey,
    mode: enabled ? 'maps_ready' : 'stay_home_indoor_only',
    envPath,
  };
}

export function loadApiKeyFromEnv(envPath = DEFAULT_ENV_PATH) {
  const { apiKey, disabledByFlag } = parseMapsEnv(envPath);
  if (disabledByFlag) return '';
  return apiKey;
}

export function redactKey(text, apiKey) {
  const s = String(text ?? '');
  if (!apiKey) return s;
  return s
    .replaceAll(apiKey, '[REDACTED_KEY]')
    .replaceAll(encodeURIComponent(apiKey), '[REDACTED_KEY]');
}

export function parseGoogleDurationSec(durationStr) {
  if (typeof durationStr === 'number' && Number.isFinite(durationStr)) {
    return Math.max(0, Math.round(durationStr));
  }
  const m = /^(\d+(?:\.\d+)?)s$/i.exec(String(durationStr ?? '').trim());
  if (!m) return 0;
  return Math.max(0, Math.round(Number(m[1])));
}

export function createGoogleMapsProvider({
  db,
  quotaGuard,
  apiKey = null,
  envPath = DEFAULT_ENV_PATH,
  fetchFn = globalThis.fetch,
  cacheDir = lifeData('cache/streetview'),
  now = Date.now,
  timeoutMs = 10_000,
} = {}) {
  if (!db) throw new Error('createGoogleMapsProvider requires an open SQLite db');
  if (!quotaGuard) throw new Error('createGoogleMapsProvider requires quotaGuard');

  const resolvedKey = () => apiKey || loadApiKeyFromEnv(envPath);

  const stmtGetCache = db.prepare(`
    SELECT payload_json, fetched_at, expires_at
    FROM world_cache
    WHERE cache_key = ?
  `);

  const stmtUpsertCache = db.prepare(`
    INSERT INTO world_cache (cache_key, provider, payload_json, fetched_at, expires_at, stale_until)
    VALUES (?, 'google-maps', ?, ?, ?, ?)
    ON CONFLICT (cache_key) DO UPDATE SET
      payload_json = excluded.payload_json,
      fetched_at = excluded.fetched_at,
      expires_at = excluded.expires_at,
      stale_until = excluded.stale_until
  `);

  async function consumeWithOptionalWait(consumeArgs, { waitForSpacing = false, sleepFn = null } = {}) {
    let guard = quotaGuard.checkAndConsume(consumeArgs);
    if (guard.allowed) return guard;
    if (!waitForSpacing || typeof sleepFn !== 'function') return guard;

    for (let attempt = 0; attempt < 2 && !guard.allowed; attempt += 1) {
      if (guard.code === 'RATE_LIMIT_MIN_SPACING') {
        await sleepFn(Math.max(100, Number(guard.retryAfterMs || 5000) + 120));
        guard = quotaGuard.checkAndConsume(consumeArgs);
      } else if (guard.code === 'RATE_LIMIT_PER_MINUTE') {
        await sleepFn(Math.max(1000, Number(guard.retryAfterMs || 61_000)));
        guard = quotaGuard.checkAndConsume(consumeArgs);
      } else {
        break;
      }
    }
    return guard;
  }

  async function searchNearbyPlaces({
    origin,
    includedTypes = ['park', 'cafe', 'book_store', 'bakery'],
    radiusMeters = 900,
    maxResultCount = 5,
    waitForSpacing = false,
    sleepFn = null,
  } = {}) {
    const lat = Number(origin?.latitude ?? origin?.lat);
    const lng = Number(origin?.longitude ?? origin?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return { ok: false, code: 'INVALID_ORIGIN', error: 'Invalid origin coordinates' };
    }

    const typesKey = [...includedTypes].sort().join(',');
    const cacheKey = `places:nearby:${lat.toFixed(3)},${lng.toFixed(3)}:${Math.round(radiusMeters)}:${typesKey}`;
    const nowMs = Number(now());
    const cachedRow = stmtGetCache.get(cacheKey);
    if (cachedRow && nowMs < Date.parse(cachedRow.expires_at)) {
      try {
        const cachedPlaces = JSON.parse(cachedRow.payload_json);
        if (Array.isArray(cachedPlaces) && cachedPlaces.length > 0) {
          return {
            ok: true,
            source: 'cache_fresh',
            factSource: 'google_places_api',
            places: cachedPlaces,
          };
        }
      } catch {}
    }

    const key = resolvedKey();
    if (!key) {
      return { ok: false, code: 'MISSING_API_KEY', error: 'Google Maps API key not configured' };
    }

    const guard = await consumeWithOptionalWait(
      { sku: 'places_nearby_pro', fieldMask: PLACES_PRO_FIELD_MASK },
      { waitForSpacing, sleepFn },
    );
    if (!guard.allowed) {
      return { ok: false, code: guard.code, blockedByQuota: true, guard };
    }

    try {
      const res = await fetchFn('https://places.googleapis.com/v1/places:searchNearby', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': key,
          'X-Goog-FieldMask': PLACES_PRO_FIELD_MASK,
        },
        body: JSON.stringify({
          includedTypes,
          maxResultCount,
          locationRestriction: {
            circle: {
              center: { latitude: lat, longitude: lng },
              radius: Number(radiusMeters),
            },
          },
        }),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });

      const text = await res.text();
      if (!res.ok) {
        return {
          ok: false,
          code: 'MAPS_API_UNAVAILABLE',
          httpStatus: res.status,
          error: redactKey(`Places API HTTP ${res.status}: ${text}`, key),
        };
      }

      const json = JSON.parse(text);
      const rawPlaces = Array.isArray(json.places) ? json.places : [];
      const places = rawPlaces
        .filter((p) => p?.id && Number.isFinite(Number(p?.location?.latitude)) && Number.isFinite(Number(p?.location?.longitude)))
        .map((p) => ({
          placeId: String(p.id),
          name: String(p.displayName?.text || 'Unnamed Place'),
          category: String(p.primaryType || 'point_of_interest'),
          shortAddress: String(p.shortFormattedAddress || ''),
          lat: Number(p.location.latitude),
          lng: Number(p.location.longitude),
          factSource: 'google_places_api',
        }));

      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + PLACES_CACHE_TTL_MS).toISOString();
      if (places.length > 0) {
        stmtUpsertCache.run(cacheKey, JSON.stringify(places), nowIso, expiresIso, expiresIso);
      }

      return {
        ok: true,
        source: 'live',
        factSource: 'google_places_api',
        places,
      };
    } catch (err) {
      return {
        ok: false,
        code: 'MAPS_API_UNAVAILABLE',
        error: redactKey(err?.message || String(err), key),
      };
    }
  }

  async function computeWalkingRoute({
    origin,
    destination,
    waitForSpacing = false,
    sleepFn = null,
  } = {}) {
    const oLat = Number(origin?.latitude ?? origin?.lat);
    const oLng = Number(origin?.longitude ?? origin?.lng);
    const dLat = Number(destination?.latitude ?? destination?.lat);
    const dLng = Number(destination?.longitude ?? destination?.lng);
    if (![oLat, oLng, dLat, dLng].every(Number.isFinite)) {
      return { ok: false, code: 'INVALID_COORDINATES', error: 'Invalid origin or destination coordinates' };
    }

    const key = resolvedKey();
    if (!key) {
      return { ok: false, code: 'MISSING_API_KEY', error: 'Google Maps API key not configured' };
    }

    const guard = await consumeWithOptionalWait(
      { sku: 'routes_essentials', fieldMask: ROUTES_ESSENTIALS_FIELD_MASK },
      { waitForSpacing, sleepFn },
    );
    if (!guard.allowed) {
      return { ok: false, code: guard.code, blockedByQuota: true, guard };
    }

    try {
      const res = await fetchFn('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': key,
          'X-Goog-FieldMask': ROUTES_ESSENTIALS_FIELD_MASK,
        },
        body: JSON.stringify({
          origin: { location: { latLng: { latitude: oLat, longitude: oLng } } },
          destination: { location: { latLng: { latitude: dLat, longitude: dLng } } },
          travelMode: 'WALK',
        }),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });

      const text = await res.text();
      if (!res.ok) {
        return {
          ok: false,
          code: 'MAPS_API_UNAVAILABLE',
          httpStatus: res.status,
          error: redactKey(`Routes API HTTP ${res.status}: ${text}`, key),
        };
      }

      const json = JSON.parse(text);
      const route = Array.isArray(json.routes) ? json.routes[0] : null;
      if (!route) {
        return { ok: false, code: 'NO_ROUTE_FOUND', error: 'Google Routes returned no walking route' };
      }

      const totalDistanceMeters = Math.max(0, Math.round(Number(route.distanceMeters ?? 0)));
      const totalDurationSec = Math.max(60, parseGoogleDurationSec(route.duration));
      const rawSteps = Array.isArray(route.legs?.[0]?.steps) ? route.legs[0].steps : [];

      let cumulativeSec = 0;
      let steps = [];
      if (rawSteps.length > 0) {
        const midIdx = Math.floor(rawSteps.length / 2);
        steps = rawSteps.map((s, idx) => {
          const dist = Math.max(0, Math.round(Number(s.distanceMeters ?? 0)));
          const dur = Math.max(1, parseGoogleDurationSec(s.staticDuration ?? s.duration ?? 0));
          cumulativeSec += dur;
          const endLoc = s.endLocation?.latLng || s.startLocation?.latLng || {};
          const stepLat = Number.isFinite(Number(endLoc.latitude)) ? Number(endLoc.latitude) : dLat;
          const stepLng = Number.isFinite(Number(endLoc.longitude)) ? Number(endLoc.longitude) : dLng;
          const isMeaningful =
            idx === 0 || idx === midIdx || idx === rawSteps.length - 1 || dist >= 150 ? 1 : 0;
          return {
            stepIndex: idx,
            instruction: String(s.navigationInstruction?.instructions || ''),
            distanceMeters: dist,
            durationSec: dur,
            cumulativeDurationSec: cumulativeSec,
            lat: stepLat,
            lng: stepLng,
            isMeaningfulWaypoint: isMeaningful,
          };
        });
      } else {
        steps = [
          {
            stepIndex: 0,
            instruction: 'Walk to destination',
            distanceMeters: totalDistanceMeters,
            durationSec: totalDurationSec,
            cumulativeDurationSec: totalDurationSec,
            lat: dLat,
            lng: dLng,
            isMeaningfulWaypoint: 1,
          },
        ];
      }

      return {
        ok: true,
        factSource: 'google_routes_api',
        distanceMeters: totalDistanceMeters,
        durationSec: Math.max(totalDurationSec, cumulativeSec),
        encodedPolyline: String(route.polyline?.encodedPolyline || ''),
        steps,
      };
    } catch (err) {
      return {
        ok: false,
        code: 'MAPS_API_UNAVAILABLE',
        error: redactKey(err?.message || String(err), key),
      };
    }
  }

  async function fetchStreetViewOnDemand({
    location,
    fetchImage = false,
    size = '640x480',
    fov = 90,
    pitch = 0,
    waitForSpacing = false,
    sleepFn = null,
  } = {}) {
    const lat = Number(location?.latitude ?? location?.lat);
    const lng = Number(location?.longitude ?? location?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return { ok: false, code: 'INVALID_LOCATION', error: 'Invalid location for Street View' };
    }

    const key = resolvedKey();
    if (!key) {
      return { ok: false, code: 'MISSING_API_KEY', error: 'Google Maps API key not configured' };
    }

    const metaGuard = await consumeWithOptionalWait(
      { sku: 'street_view_metadata', billable: false },
      { waitForSpacing, sleepFn },
    );
    if (!metaGuard.allowed) {
      return { ok: false, code: metaGuard.code, blockedByQuota: true, guard: metaGuard };
    }

    let metadata;
    try {
      const metaUrl = `https://maps.googleapis.com/maps/api/streetview/metadata?location=${lat},${lng}&key=${encodeURIComponent(key)}`;
      const metaRes = await fetchFn(metaUrl, {
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      const metaText = await metaRes.text();
      if (!metaRes.ok) {
        return {
          ok: false,
          code: 'MAPS_API_UNAVAILABLE',
          error: redactKey(`Street View Metadata HTTP ${metaRes.status}: ${metaText}`, key),
        };
      }
      const metaJson = JSON.parse(metaText);
      if (metaJson.status !== 'OK') {
        return {
          ok: false,
          code: 'STREET_VIEW_UNAVAILABLE',
          status: String(metaJson.status || 'UNKNOWN'),
          factSource: 'google_street_view_historical',
        };
      }
      metadata = {
        panoId: String(metaJson.pano_id || ''),
        captureDate: metaJson.date ? String(metaJson.date) : null,
        acquiredAt: new Date(Number(now())).toISOString(),
        copyright: metaJson.copyright ? String(metaJson.copyright) : null,
        isHistoricalReference: true,
        factSource: 'google_street_view_historical',
      };
    } catch (err) {
      return {
        ok: false,
        code: 'MAPS_API_UNAVAILABLE',
        error: redactKey(err?.message || String(err), key),
      };
    }

    if (!fetchImage) {
      return {
        ok: true,
        imageFetched: false,
        ...metadata,
      };
    }

    const imgGuard = await consumeWithOptionalWait(
      { sku: 'street_view_static' },
      { waitForSpacing, sleepFn },
    );
    if (!imgGuard.allowed) {
      return {
        ok: false,
        code: imgGuard.code,
        blockedByQuota: true,
        guard: imgGuard,
        metadata,
      };
    }

    try {
      const imgUrl = `https://maps.googleapis.com/maps/api/streetview?size=${encodeURIComponent(size)}&pano=${encodeURIComponent(metadata.panoId)}&fov=${Number(fov)}&pitch=${Number(pitch)}&key=${encodeURIComponent(key)}`;
      const imgRes = await fetchFn(imgUrl, {
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (!imgRes.ok) {
        const errBody = await imgRes.text();
        return {
          ok: false,
          code: 'MAPS_API_UNAVAILABLE',
          error: redactKey(`Street View Image HTTP ${imgRes.status}: ${errBody}`, key),
          metadata,
        };
      }
      const buf = Buffer.from(await imgRes.arrayBuffer());
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      const safePano = (metadata.panoId || `sv_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_');
      const imagePath = path.join(cacheDir, `${safePano}.jpg`);
      fs.writeFileSync(imagePath, buf, { mode: 0o600 });
      fs.chmodSync(imagePath, 0o600);

      return {
        ok: true,
        imageFetched: true,
        imagePath,
        ...metadata,
      };
    } catch (err) {
      return {
        ok: false,
        code: 'MAPS_API_UNAVAILABLE',
        error: redactKey(err?.message || String(err), key),
        metadata,
      };
    }
  }

  return {
    searchNearbyPlaces,
    computeWalkingRoute,
    fetchStreetViewOnDemand,
    isConfigured: () => Boolean(resolvedKey()),
    getStatus: () => {
      const envStatus = getMapsEnvStatus(envPath);
      const configured = Boolean(resolvedKey());
      const enabled = apiKey ? configured : envStatus.enabled;
      return {
        ...envStatus,
        enabled,
        hasApiKey: apiKey ? configured : envStatus.hasApiKey,
        configured,
        mode: enabled ? 'maps_ready' : 'stay_home_indoor_only',
      };
    },
  };
}
