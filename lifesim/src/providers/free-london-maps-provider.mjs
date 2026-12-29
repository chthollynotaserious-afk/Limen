#!/usr/bin/env node
import {lifeData} from '../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { UK_LANDMARK_ANCHORS } from '../world/uk-geo-registry.mjs';

const DEFAULT_ENV_PATH = lifeData('lifesim.env');
const DEFAULT_CACHE_DIR = lifeData('cache/streetview');
const DEFAULT_PLACES_CACHE = lifeData('cache/osm-places-cache.json');

const PLACES_CACHE_TTL_MS = 7 * 24 * 3600_000; // 7 days

// Curated London & Fixture anchors for consistent spatial/architectural rendering
export const LONDON_LANDMARK_ANCHORS = UK_LANDMARK_ANCHORS;

const OSM_TAG_MAP = {
  park: 'leisure=park',
  cafe: 'amenity=cafe',
  book_store: 'shop=books',
  bakery: 'shop=bakery',
  supermarket: 'shop=supermarket',
  restaurant: 'amenity=restaurant',
  library: 'amenity=library',
};

function loadEnv(envPath = DEFAULT_ENV_PATH) {
  const out = {};
  try {
    if (!fs.existsSync(envPath)) return out;
    for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) {
        v = v.slice(1, -1);
      }
      out[k] = v;
    }
  } catch {}
  return out;
}

function readJsonSafe(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

export function matchNearestAnchor(lat, lng, maxDistMeters = 450) {
  let best = null;
  let bestDist = Infinity;
  for (const a of LONDON_LANDMARK_ANCHORS) {
    const d = haversineMeters(lat, lng, a.lat, a.lng);
    if (d <= Math.max(a.radiusMeters, maxDistMeters) && d < bestDist) {
      best = { ...a, distanceMeters: d };
      bestDist = d;
    }
  }
  return best;
}

export function estimateLondonCrowd({
  category = 'street',
  baseBusyness = 0.5,
  nowMs = Date.now(),
  isRaining = false,
  transitDelayed = false,
} = {}) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    hour: '2-digit',
    weekday: 'short',
    hour12: false,
  }).formatToParts(new Date(nowMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = Number(map.hour === '24' ? 0 : map.hour);
  const isWeekend = map.weekday === 'Sat' || map.weekday === 'Sun';

  let timeFactor = 0.55;
  if (hour >= 0 && hour < 6) timeFactor = 0.08;
  else if (hour >= 7 && hour <= 9) timeFactor = isWeekend ? 0.35 : 0.92;
  else if (hour >= 12 && hour <= 14) timeFactor = 0.78;
  else if (hour >= 17 && hour <= 19) timeFactor = isWeekend ? 0.72 : 0.95;
  else if (hour >= 20 && hour <= 23) timeFactor = isWeekend ? 0.65 : 0.42;
  else timeFactor = 0.60;

  let score = baseBusyness * 0.55 + timeFactor * 0.45;
  if (category === 'park' && isRaining) score *= 0.35;
  if ((category === 'cafe' || category === 'transit_hub') && isRaining) score = Math.min(1, score * 1.15);
  if (category === 'transit_hub' && transitDelayed) score = Math.min(1, score + 0.15);

  score = Math.max(0.05, Math.min(0.99, Math.round(score * 100) / 100));

  let level = 'moderate';
  let labelZh = '行人三三两两，不算挤';
  if (score < 0.25) {
    level = 'quiet';
    labelZh = '街上很冷清，几乎没什么人';
  } else if (score < 0.55) {
    level = 'light';
    labelZh = '人不多，走起来挺松快';
  } else if (score < 0.78) {
    level = 'busy';
    labelZh = '周围挺热闹，来往行人不少';
  } else {
    level = 'packed';
    labelZh = '人流很密，站口和路口挤满了通勤的人';
  }

  return { score, level, labelZh, hour, isWeekend };
}

export function createFreeLondonMapsProvider({
  envPath = DEFAULT_ENV_PATH,
  cacheDir = DEFAULT_CACHE_DIR,
  placesCacheFile = DEFAULT_PLACES_CACHE,
  fetchFn = globalThis.fetch,
  now = Date.now,
  timeoutMs = 9000,
  db = null,
  footRouter = process.env.LIFESIM_FOOT_ROUTER ?? loadEnv(envPath).LIFESIM_FOOT_ROUTER,
  routeDelay = delay,
} = {}) {
  function getMapillaryToken() {
    if (process.env.MAPILLARY_CLIENT_TOKEN) return process.env.MAPILLARY_CLIENT_TOKEN.trim();
    return loadEnv(envPath).MAPILLARY_CLIENT_TOKEN || '';
  }

  async function searchNearbyPlaces({
    origin,
    includedTypes = ['park', 'cafe', 'book_store', 'bakery'],
    radiusMeters = 900,
    maxResultCount = 5,
    requireVerifiedRoute = false,
  } = {}) {
    const lat = Number(origin?.latitude ?? origin?.lat);
    const lng = Number(origin?.longitude ?? origin?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return { ok: false, code: 'INVALID_ORIGIN', error: 'Invalid origin coordinates' };
    }

    const nowMs = now();
    const cacheKey = `${lat.toFixed(3)},${lng.toFixed(3)}:${radiusMeters}:${includedTypes.slice().sort().join(',')}`;
    const cacheDb = readJsonSafe(placesCacheFile, {});
    const cached = cacheDb?.[cacheKey];

    let basePlaces = null;
    let source = 'osm_overpass';

    if (cached && nowMs - Number(cached.savedAt || 0) < PLACES_CACHE_TTL_MS && Array.isArray(cached.places) && cached.places.length > 0) {
      basePlaces = cached.places;
      source = 'cache';
    } else {
      const filters = includedTypes
        .map((t) => OSM_TAG_MAP[t])
        .filter(Boolean)
        .map((kv) => {
          const [k, v] = kv.split('=');
          return `node["${k}"="${v}"]["name"](around:${radiusMeters},${lat},${lng});way["${k}"="${v}"]["name"](around:${radiusMeters},${lat},${lng});`;
        })
        .join('');

      if (filters) {
        const query = `[out:json][timeout:8];(${filters});out center 25;`;
        try {
          const res = await fetchFn('https://overpass-api.de/api/interpreter', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
              'User-Agent': 'Denia-LifeSim/1.0',
            },
            body: `data=${encodeURIComponent(query)}`,
            signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
          });
          if (res.ok) {
            const json = await res.json();
            const els = Array.isArray(json?.elements) ? json.elements : [];
            const seen = new Set();
            basePlaces = [];
            for (const el of els) {
              const name = String(el?.tags?.name || '').trim();
              const pLat = Number(el?.lat ?? el?.center?.lat);
              const pLng = Number(el?.lon ?? el?.center?.lon);
              if (!name || !Number.isFinite(pLat) || !Number.isFinite(pLng)) continue;
              const dedup = `${name}:${pLat.toFixed(4)}`;
              if (seen.has(dedup)) continue;
              seen.add(dedup);
              const cat = el.tags?.leisure || el.tags?.amenity || el.tags?.shop || 'point_of_interest';
              const street = el.tags?.['addr:street'] || el.tags?.['addr:city'] || 'UK High Street';
              basePlaces.push({
                placeId: `osm_${el.type}_${el.id}`,
                name,
                category: String(cat),
                shortAddress: String(street),
                lat: pLat,
                lng: pLng,
                factSource: 'osm_overpass',
              });
            }
            if (basePlaces.length > 0) {
              cacheDb[cacheKey] = { savedAt: nowMs, places: basePlaces };
              writeJsonAtomic(placesCacheFile, cacheDb);
            }
          }
        } catch {}
      }
    }

    if (!basePlaces || basePlaces.length === 0) {
      if (requireVerifiedRoute) {
        return { ok: false, code: 'PLACES_UNAVAILABLE', error: 'Nearby places are unavailable' };
      }
      source = 'anchor_fallback';
      basePlaces = LONDON_LANDMARK_ANCHORS
        .map((a) => ({
          placeId: a.placeId,
          name: a.name,
          category: a.category,
          shortAddress: a.shortAddress,
          lat: a.lat,
          lng: a.lng,
          factSource: 'london_landmark_anchor',
          _dist: haversineMeters(lat, lng, a.lat, a.lng),
        }))
        .sort((a, b) => a._dist - b._dist);
    }

    const places = basePlaces.slice(0, maxResultCount).map((p) => {
      const crowd = estimateLondonCrowd({ category: p.category, nowMs });
      return {
        placeId: p.placeId,
        name: p.name,
        category: p.category,
        shortAddress: p.shortAddress,
        lat: p.lat,
        lng: p.lng,
        factSource: p.factSource,
        crowdLevel: crowd.level,
        crowdScore: crowd.score,
        crowdNote: crowd.labelZh,
      };
    });

    return { ok: true, source, places };
  }

  async function computeWalkingRoute({ origin, destination, requireVerifiedRoute = false } = {}) {
    const oLat = Number(origin?.latitude ?? origin?.lat);
    const oLng = Number(origin?.longitude ?? origin?.lng);
    const dLat = Number(destination?.latitude ?? destination?.lat);
    const dLng = Number(destination?.longitude ?? destination?.lng);
    if (![oLat, oLng, dLat, dLng].every(Number.isFinite)) {
      return { ok: false, code: 'INVALID_COORDINATES', error: 'Invalid origin or destination coordinates' };
    }

    const fossgis = requireVerifiedRoute && footRouter === 'fossgis';
    const coordinatePair = `${oLng},${oLat};${dLng},${dLat}`;
    const endpoint = fossgis ? 'https://routing.openstreetmap.de/routed-foot' : 'https://router.project-osrm.org';
    const cacheKey = `foot-route:${crypto.createHash('sha256').update(coordinatePair).digest('hex')}`;
    const gate = 'fossgis-foot-request-slot';
    if (fossgis) {
      if (!db) return { ok: false, code: 'WALKING_ROUTE_BUDGET_REQUIRED', hint: 'Configure the existing LifeSim SQLite database' };
      const cached = db.prepare('SELECT payload_json FROM world_cache WHERE cache_key=? AND expires_at>?')
        .get(cacheKey, new Date(Number(now())).toISOString());
      if (cached) return JSON.parse(cached.payload_json);
      const claim = db.prepare(`
        INSERT INTO world_cache (cache_key,provider,payload_json,fetched_at,expires_at,stale_until)
        VALUES (?,'fossgis','{}',?,?,?)
        ON CONFLICT(cache_key) DO UPDATE SET fetched_at=excluded.fetched_at, expires_at=excluded.expires_at,
          stale_until=excluded.stale_until WHERE world_cache.expires_at<=excluded.fetched_at
      `);
      function takeSlot() {
        const ms = Number(now());
        const availableAt = new Date(ms + 1_100).toISOString();
        return claim.run(gate, new Date(ms).toISOString(), availableAt, availableAt).changes > 0;
      }
      if (!takeSlot()) {
        await routeDelay(1_100);
        if (!takeSlot()) return { ok: false, code: 'WALKING_ROUTE_RATE_LIMIT', hint: 'Retry at a later activity window' };
      }
    }
    try {
      const url = `${endpoint}/route/v1/foot/${coordinatePair}?overview=false&steps=true`;
      const res = await fetchFn(url, {
        headers: { 'User-Agent': 'Denia-LifeSim/1.0' },
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (fossgis && res.status === 429) {
        const retryAfter = new Date(Number(now()) + 60_000).toISOString();
        db.prepare('UPDATE world_cache SET expires_at=MAX(expires_at,?), stale_until=MAX(stale_until,?) WHERE cache_key=?')
          .run(retryAfter, retryAfter, gate);
        return { ok: false, code: 'WALKING_ROUTE_RATE_LIMIT', hint: 'Retry at a later activity window' };
      }
      if (res.ok) {
        const json = await res.json();
        const route = json?.routes?.[0];
        const rawSteps = route?.legs?.flatMap(leg => leg.steps ?? []) ?? [];
        const walkingProfile = rawSteps.length > 0 && rawSteps.every(step => step.mode === 'walking');
        if (route && Number.isFinite(route.distance) && route.distance > 0
          && Number.isFinite(route.duration) && route.duration > 0
          && (!requireVerifiedRoute || walkingProfile)) {
          const totalDistanceMeters = Math.max(30, Math.round(Number(route.distance || 0)));
          const totalDurationSec = Math.max(30, Math.round(Number(route.duration || 0)));
          let cumulativeSec = 0;
          const midIdx = Math.floor(rawSteps.length / 2);
          const steps = rawSteps.length
            ? rawSteps.map((s, idx) => {
                const dist = Math.round(Number(s.distance || 0));
                const dur = Math.round(Number(s.duration || 0));
                cumulativeSec += dur;
                const loc = s.maneuver?.location || [dLng, dLat];
                const isMeaningful = idx === 0 || idx === midIdx || idx === rawSteps.length - 1 || dist >= 150 ? 1 : 0;
                return {
                  stepIndex: idx,
                  instruction: `${s.maneuver?.type || 'walk'} ${s.name || ''}`.trim(),
                  distanceMeters: dist,
                  durationSec: dur,
                  cumulativeDurationSec: cumulativeSec,
                  lat: Number(loc[1]),
                  lng: Number(loc[0]),
                  isMeaningfulWaypoint: isMeaningful,
                };
              })
            : [
                {
                  stepIndex: 0,
                  instruction: 'Walk along London streets to destination',
                  distanceMeters: totalDistanceMeters,
                  durationSec: totalDurationSec,
                  cumulativeDurationSec: totalDurationSec,
                  lat: dLat,
                  lng: dLng,
                  isMeaningfulWaypoint: 1,
                },
              ];

          const result = {
            ok: true,
            factSource: fossgis ? 'fossgis_osrm_foot' : 'osrm_foot_router',
            distanceMeters: totalDistanceMeters,
            durationSec: totalDurationSec,
            steps,
          };
          if (fossgis) {
            result.attribution = {
              text: '© OpenStreetMap contributors',
              licenseUrl: 'https://www.openstreetmap.org/copyright',
              improveMapUrl: 'https://www.openstreetmap.org/fixthemap',
            };
            const savedAt = Number(now());
            const expiry = new Date(savedAt + 24 * 60 * 60_000).toISOString();
            db.prepare(`
              INSERT INTO world_cache (cache_key,provider,payload_json,fetched_at,expires_at,stale_until)
              VALUES (?,'fossgis',?,?,?,?)
              ON CONFLICT(cache_key) DO UPDATE SET payload_json=excluded.payload_json, fetched_at=excluded.fetched_at,
                expires_at=excluded.expires_at, stale_until=excluded.stale_until
            `).run(cacheKey, JSON.stringify(result), new Date(savedAt).toISOString(), expiry, expiry);
          }
          return result;
        }
      }
    } catch {}

    if (requireVerifiedRoute) {
      return { ok: false, code: 'WALKING_ROUTE_UNAVAILABLE', error: 'Walking route is unavailable' };
    }
    // Offline / fallback London street-grid estimate
    const straight = haversineMeters(oLat, oLng, dLat, dLng);
    const totalDistanceMeters = Math.max(50, Math.round(straight * 1.28));
    const totalDurationSec = Math.max(40, Math.round(totalDistanceMeters / 1.25));
    return {
      ok: true,
      factSource: 'london_grid_fallback',
      distanceMeters: totalDistanceMeters,
      durationSec: totalDurationSec,
      steps: [
        {
          stepIndex: 0,
          instruction: 'Walk along local South London streets',
          distanceMeters: totalDistanceMeters,
          durationSec: totalDurationSec,
          cumulativeDurationSec: totalDurationSec,
          lat: dLat,
          lng: dLng,
          isMeaningfulWaypoint: 1,
        },
      ],
    };
  }

  async function fetchStreetViewOnDemand({ lat, lng, location, heading = null, fetchImage = true } = {}) {
    const tLat = Number(lat ?? location?.latitude ?? location?.lat);
    const tLng = Number(lng ?? location?.longitude ?? location?.lng);
    if (!Number.isFinite(tLat) || !Number.isFinite(tLng)) {
      return { ok: false, code: 'INVALID_LOCATION', error: 'Invalid location for Street View' };
    }

    const anchor = matchNearestAnchor(tLat, tLng);
    const crowd = estimateLondonCrowd({
      category: anchor?.category || 'street',
      baseBusyness: anchor?.baseBusyness ?? 0.5,
      nowMs: now(),
    });

    const token = getMapillaryToken();
    if (!token) {
      return {
        ok: false,
        code: 'MISSING_MAPILLARY_TOKEN',
        error: 'MAPILLARY_CLIENT_TOKEN not configured',
        anchor,
        crowd,
      };
    }

    // ~140m bounding box around target
    const dLat = 0.0012;
    const dLng = 0.0020;
    const bbox = `${(tLng - dLng).toFixed(5)},${(tLat - dLat).toFixed(5)},${(tLng + dLng).toFixed(5)},${(tLat + dLat).toFixed(5)}`;
    const metaUrl = `https://graph.mapillary.com/images?fields=id,captured_at,compass_angle,thumb_1024_url,geometry&bbox=${bbox}&limit=6`;

    try {
      const metaRes = await fetchFn(metaUrl, {
        headers: { Authorization: `OAuth ${token}` },
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (!metaRes.ok) {
        const errText = await metaRes.text();
        return {
          ok: false,
          code: 'MAPILLARY_UNAVAILABLE',
          error: `Mapillary HTTP ${metaRes.status}: ${errText.slice(0, 160)}`,
          anchor,
          crowd,
        };
      }

      const metaJson = await metaRes.json();
      const candidates = (Array.isArray(metaJson?.data) ? metaJson.data : []).filter((it) => it?.id && it?.thumb_1024_url);
      if (candidates.length === 0) {
        return {
          ok: false,
          code: 'NO_STREETVIEW_COVERAGE',
          error: 'No Mapillary street-level image found near coordinates',
          anchor,
          crowd,
        };
      }

      // Prefer newest capture or closest compass heading if requested
      candidates.sort((a, b) => {
        if (Number.isFinite(Number(heading))) {
          const da = Math.abs(((Number(a.compass_angle || 0) - Number(heading) + 540) % 360) - 180);
          const db = Math.abs(((Number(b.compass_angle || 0) - Number(heading) + 540) % 360) - 180);
          return da - db;
        }
        return Number(b.captured_at || 0) - Number(a.captured_at || 0);
      });

      const chosen = candidates[0];
      const panoId = `mly_${String(chosen.id)}`;
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      const imagePath = path.join(cacheDir, `${panoId}.jpg`);

      let imageFetched = fs.existsSync(imagePath);
      if (!imageFetched && fetchImage !== false) {
        const imgRes = await fetchFn(chosen.thumb_1024_url, {
          signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
        });
        if (!imgRes.ok) {
          return {
            ok: false,
            code: 'MAPILLARY_IMAGE_FAILED',
            error: `Mapillary thumb HTTP ${imgRes.status}`,
            anchor,
            crowd,
          };
        }
        const buf = Buffer.from(await imgRes.arrayBuffer());
        fs.writeFileSync(imagePath, buf, { mode: 0o600 });
        fs.chmodSync(imagePath, 0o600);
        imageFetched = true;
      }

      const nowIso = new Date(now()).toISOString();
      const capturedIso = chosen.captured_at ? new Date(chosen.captured_at).toISOString() : null;
      const captureDate = capturedIso ? capturedIso.slice(0, 10) : null;

      return {
        ok: true,
        imageFetched,
        ...(imageFetched ? { imagePath } : {}),
        panoId,
        factSource: 'mapillary_v4',
        captureDate,
        capturedAt: capturedIso,
        acquiredAt: nowIso,
        compassAngle: Math.round(Number(chosen.compass_angle || 0)),
        anchorName: anchor?.name || null,
        visualAnchorPrompt: anchor?.visualPrompt || null,
        crowdLevel: crowd.level,
        crowdScore: crowd.score,
        crowdNote: crowd.labelZh,
      };
    } catch (err) {
      return {
        ok: false,
        code: 'MAPILLARY_UNAVAILABLE',
        error: err?.message || String(err),
        anchor,
        crowd,
      };
    }
  }

  return {
    searchNearbyPlaces,
    computeWalkingRoute,
    fetchStreetViewOnDemand,
    canPlanWalkingRoute: () => true,
    isConfigured: () => Boolean(getMapillaryToken()),
    getStatus: () => ({
      provider: 'free-london-maps',
      mapillaryConfigured: Boolean(getMapillaryToken()),
      anchorsCount: LONDON_LANDMARK_ANCHORS.length,
    }),
  };
}

// CLI self-test
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const provider = createFreeLondonMapsProvider();
  console.log('Status:', provider.getStatus());

  const nearby = await provider.searchNearbyPlaces({
    origin: { latitude: 51.5201, longitude: -0.1201 },
    includedTypes: ['park', 'cafe', 'bakery'],
    maxResultCount: 3,
  });
  console.log('\nNearby places:', JSON.stringify(nearby, null, 2));

  if (nearby.ok && nearby.places[0]) {
    const route = await provider.computeWalkingRoute({
      origin: { latitude: 51.5201, longitude: -0.1201 },
      destination: { latitude: nearby.places[0].lat, longitude: nearby.places[0].lng },
    });
    console.log('\nWalking route:', JSON.stringify({
      ok: route.ok,
      factSource: route.factSource,
      distanceMeters: route.distanceMeters,
      durationSec: route.durationSec,
      stepsCount: route.steps?.length,
    }, null, 2));
  }

  const sv = await provider.fetchStreetViewOnDemand({ lat: 51.5201, lng: -0.1201 });
  console.log('\nStreetView anchor test:', JSON.stringify(sv, null, 2));
}
