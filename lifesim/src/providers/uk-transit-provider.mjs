#!/usr/bin/env node
import {lifeData} from '../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUkCity } from '../world/uk-geo-registry.mjs';

const DEFAULT_ENV_PATH = lifeData('lifesim.env');
const DEFAULT_COACH_CACHE = lifeData('cache/uk-coach-routes.json');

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

async function fetchWithTimeout(url, options = {}, timeoutMs = 10_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

const UK_RAIL_CORRIDORS = [
  { fromCity: 'London', toCity: 'Edinburgh', originCrs: 'EUS', originName: 'London Euston', destCrs: 'EDB', destName: 'Edinburgh Waverley', operator: 'Avanti West Coast', durationMin: 280, depHours: [7, 9, 11, 13, 15, 17] },
  { fromCity: 'London', toCity: 'Edinburgh', originCrs: 'KGX', originName: "London King's Cross", destCrs: 'EDB', destName: 'Edinburgh Waverley', operator: 'LNER', durationMin: 265, depHours: [8, 10, 12, 14, 16, 18] },
  { fromCity: 'Edinburgh', toCity: 'London', originCrs: 'EDB', originName: 'Edinburgh Waverley', destCrs: 'EUS', destName: 'London Euston', operator: 'Avanti West Coast', durationMin: 285, depHours: [7, 9, 11, 13, 15, 17] },
  { fromCity: 'Edinburgh', toCity: 'London', originCrs: 'EDB', originName: 'Edinburgh Waverley', destCrs: 'KGX', destName: "London King's Cross", operator: 'LNER', durationMin: 265, depHours: [8, 10, 12, 14, 16, 18] },
  { fromCity: 'London', toCity: 'Cardiff', originCrs: 'PAD', originName: 'London Paddington', destCrs: 'CDF', destName: 'Cardiff Central', operator: 'Great Western Railway', durationMin: 112, depHours: [8, 9, 10, 11, 13, 15, 17, 19] },
  { fromCity: 'Cardiff', toCity: 'London', originCrs: 'CDF', originName: 'Cardiff Central', destCrs: 'PAD', destName: 'London Paddington', operator: 'Great Western Railway', durationMin: 114, depHours: [8, 9, 11, 13, 15, 17, 19] },
  { fromCity: 'London', toCity: 'Manchester', originCrs: 'EUS', originName: 'London Euston', destCrs: 'MAN', destName: 'Manchester Piccadilly', operator: 'Avanti West Coast', durationMin: 130, depHours: [8, 9, 10, 12, 14, 16, 18] },
  { fromCity: 'Manchester', toCity: 'London', originCrs: 'MAN', originName: 'Manchester Piccadilly', destCrs: 'EUS', destName: 'London Euston', operator: 'Avanti West Coast', durationMin: 132, depHours: [8, 10, 12, 14, 16, 18] },
  { fromCity: 'London', toCity: 'York', originCrs: 'KGX', originName: "London King's Cross", destCrs: 'YRK', destName: 'York Station', operator: 'LNER', durationMin: 115, depHours: [8, 10, 12, 14, 16, 18] },
  { fromCity: 'York', toCity: 'London', originCrs: 'YRK', originName: 'York Station', destCrs: 'KGX', destName: "London King's Cross", operator: 'LNER', durationMin: 118, depHours: [9, 11, 13, 15, 17, 19] },
  { fromCity: 'London', toCity: 'Bath', originCrs: 'PAD', originName: 'London Paddington', destCrs: 'BTH', destName: 'Bath Spa', operator: 'Great Western Railway', durationMin: 82, depHours: [8, 10, 12, 14, 16, 18] },
  { fromCity: 'Bath', toCity: 'London', originCrs: 'BTH', originName: 'Bath Spa', destCrs: 'PAD', destName: 'London Paddington', operator: 'Great Western Railway', durationMin: 84, depHours: [9, 11, 13, 15, 17, 19] },
  { fromCity: 'London', toCity: 'Glasgow', originCrs: 'EUS', originName: 'London Euston', destCrs: 'GLC', destName: 'Glasgow Central', operator: 'Avanti West Coast', durationMin: 272, depHours: [7, 9, 11, 13, 15, 17] },
  { fromCity: 'Glasgow', toCity: 'London', originCrs: 'GLC', originName: 'Glasgow Central', destCrs: 'EUS', destName: 'London Euston', operator: 'Avanti West Coast', durationMin: 275, depHours: [7, 9, 11, 13, 15, 17] },
  { fromCity: 'Edinburgh', toCity: 'Glasgow', originCrs: 'EDB', originName: 'Edinburgh Waverley', destCrs: 'GLQ', destName: 'Glasgow Queen Street', operator: 'ScotRail', durationMin: 48, depHours: [8, 9, 10, 11, 12, 14, 16, 18] },
  { fromCity: 'London', toCity: 'Brighton', originCrs: 'VIC', originName: 'London Victoria', destCrs: 'BTN', destName: 'Brighton Station', operator: 'Gatwick Express / Southern', durationMin: 58, depHours: [8, 9, 10, 11, 13, 15, 17, 19] },
];

const UK_COACH_CORRIDORS = [
  { fromCity: 'Edinburgh', toCity: 'London', operator: 'FlixBus', lineCode: 'UK040', originStop: 'Edinburgh Bus Station (St Andrew Square)', destStop: 'London Victoria Coach Station', durationMin: 560, depHours: [8, 11, 21, 22], isNightCoach: true },
  { fromCity: 'London', toCity: 'Edinburgh', operator: 'FlixBus', lineCode: 'UK040', originStop: 'London Victoria Coach Station', destStop: 'Edinburgh Bus Station (St Andrew Square)', durationMin: 565, depHours: [8, 12, 21, 22], isNightCoach: true },
  { fromCity: 'Edinburgh', toCity: 'London', operator: 'National Express', lineCode: '590', originStop: 'Edinburgh Bus Station', destStop: 'London Victoria Coach Station', durationMin: 575, depHours: [9, 22], isNightCoach: true },
  { fromCity: 'Cardiff', toCity: 'London', operator: 'FlixBus', lineCode: 'UK012', originStop: 'Cardiff Sophia Gardens', destStop: 'London Victoria Coach Station', durationMin: 210, depHours: [8, 11, 14, 17, 20], isNightCoach: false },
  { fromCity: 'London', toCity: 'Cardiff', operator: 'FlixBus', lineCode: 'UK012', originStop: 'London Victoria Coach Station', destStop: 'Cardiff Sophia Gardens', durationMin: 215, depHours: [8, 11, 14, 17, 20], isNightCoach: false },
  { fromCity: 'Manchester', toCity: 'London', operator: 'FlixBus', lineCode: 'UK020', originStop: 'Manchester Shudehill Interchange', destStop: 'London Finchley Road / Victoria', durationMin: 295, depHours: [8, 12, 16, 23], isNightCoach: true },
  { fromCity: 'London', toCity: 'Manchester', operator: 'FlixBus', lineCode: 'UK020', originStop: 'London Victoria Coach Station', destStop: 'Manchester Shudehill Interchange', durationMin: 295, depHours: [8, 12, 16, 23], isNightCoach: true },
];

let _cachedRttAccessToken = null;
let _cachedRttExpiresAt = 0;

async function getRttAccessToken(refreshOrAccessToken, fetchFn = fetchWithTimeout) {
  const now = Date.now();
  if (_cachedRttAccessToken && now < _cachedRttExpiresAt - 60_000) {
    return _cachedRttAccessToken;
  }
  const exRes = await fetchFn('https://data.rtt.io/api/get_access_token', {
    headers: { Authorization: `Bearer ${refreshOrAccessToken}` },
  });
  if (exRes.ok) {
    const body = await exRes.json().catch(() => ({}));
    const tok = body?.token || body?.access_token || body?.accessToken;
    if (tok) {
      _cachedRttAccessToken = tok;
      const ttlSec = Number(body?.expires_in || body?.expiresIn || 3300);
      _cachedRttExpiresAt = now + ttlSec * 1000;
      return tok;
    }
  }
  return refreshOrAccessToken;
}

function nextDepartureTimestamp(nowMs, depHours, durationMin) {
  const nowDate = new Date(nowMs);
  const baseDay = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate(), 0, 0, 0);
  for (let dayOffset = 0; dayOffset <= 1; dayOffset += 1) {
    for (const h of depHours) {
      const depMs = baseDay + dayOffset * 86400_000 + h * 3600_000 + 15 * 60_000;
      if (depMs > nowMs + 10 * 60_000) {
        return {
          departAt: new Date(depMs).toISOString(),
          arriveAt: new Date(depMs + durationMin * 60_000).toISOString(),
        };
      }
    }
  }
  const fallbackDep = nowMs + 30 * 60_000;
  return {
    departAt: new Date(fallbackDep).toISOString(),
    arriveAt: new Date(fallbackDep + durationMin * 60_000).toISOString(),
  };
}

export async function searchUkTrains({
  fromCity = 'London',
  toCity = 'Edinburgh',
  preferredOperator = '',
  online = false,
  envPath = DEFAULT_ENV_PATH,
  nowMs = Date.now(),
} = {}) {
  const origin = resolveUkCity(fromCity);
  const dest = resolveUkCity(toCity);
  if (!origin || !dest) {
    return { ok: false, error: `Unknown UK city: ${fromCity} -> ${toCity}` };
  }

  const env = online ? loadEnv(envPath) : {};
  const rawToken = online ? (env.RTT_API_TOKEN || '') : '';

  const matchingCorridors = UK_RAIL_CORRIDORS.filter(
    (c) => c.fromCity.toLowerCase() === origin.city.toLowerCase() && c.toCity.toLowerCase() === dest.city.toLowerCase(),
  );
  if (preferredOperator) {
    matchingCorridors.sort((a, b) =>
      (b.operator.toLowerCase().includes(preferredOperator.toLowerCase()) ? 1 : 0) -
      (a.operator.toLowerCase().includes(preferredOperator.toLowerCase()) ? 1 : 0),
    );
  }

  const primary = matchingCorridors[0] || {
    fromCity: origin.city,
    toCity: dest.city,
    originCrs: origin.railStations?.[0]?.crs || 'EUS',
    originName: origin.railStations?.[0]?.name || `${origin.city} Central`,
    destCrs: dest.railStations?.[0]?.crs || 'EDB',
    destName: dest.railStations?.[0]?.name || `${dest.city} Central`,
    operator: preferredOperator || 'National Rail',
    durationMin: 180,
    depHours: [8, 10, 12, 14, 16, 18],
  };

  let liveServices = [];
  let rttChecked = false;
  let rttNote = '';

  if (rawToken) {
    try {
      const accessToken = await getRttAccessToken(rawToken);
      const candidateUrls = [
        `https://data.rtt.io/api/v1/json/search/${primary.originCrs}/to/${primary.destCrs}`,
        `https://data.rtt.io/api/search/${primary.originCrs}/to/${primary.destCrs}`,
      ];
      for (const u of candidateUrls) {
        const res = await fetchWithTimeout(u, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (res.ok) {
          rttChecked = true;
          const json = await res.json().catch(() => ({}));
          const rawList = json?.services || json?.departures || json?.results || [];
          if (Array.isArray(rawList) && rawList.length > 0) {
            liveServices = rawList.slice(0, 5).map((s, idx) => {
              const loc = s.locationDetail || s;
              const op = s.atocName || s.operatorName || s.operator || primary.operator;
              const delayMin = Number(loc.realtimeDepartureDelay || loc.delayMinutes || 0);
              const cancelled = Boolean(loc.cancelReasonCode || s.isCancelled);
              const { departAt, arriveAt } = nextDepartureTimestamp(nowMs + idx * 3600_000, primary.depHours, primary.durationMin);
              return {
                mode: 'train',
                source: 'rtt_live',
                serviceId: String(s.serviceUid || s.trainIdentity || `RTT_${primary.originCrs}_${idx}`),
                operator: String(op),
                originStation: `${primary.originName} (${primary.originCrs})`,
                destStation: `${primary.destName} (${primary.destCrs})`,
                platform: String(loc.platform || 'TBD'),
                departAt,
                arriveAt,
                durationMin: primary.durationMin,
                delayMin,
                cancelled,
                statusText: cancelled ? '已取消' : delayMin > 0 ? `晚点 ${delayMin} 分钟` : '正点',
              };
            });
          } else {
            rttNote = 'RTT live board queried (no imminent departures in current window, using timetable)';
          }
          break;
        }
      }
    } catch (err) {
      rttNote = `RTT fallback: ${err?.message || err}`;
    }
  }

  if (liveServices.length === 0) {
    const { departAt, arriveAt } = nextDepartureTimestamp(nowMs, primary.depHours, primary.durationMin);
    liveServices = [
      {
        mode: 'train',
        source: rttChecked ? 'rtt_timetable_fallback' : 'uk_rail_timetable',
        serviceId: `UKR_${primary.originCrs}_${primary.destCrs}_${new Date(departAt).getUTCHours()}`,
        operator: primary.operator,
        originStation: `${primary.originName} (${primary.originCrs})`,
        destStation: `${primary.destName} (${primary.destCrs})`,
        platform: '4',
        departAt,
        arriveAt,
        durationMin: primary.durationMin,
        delayMin: 0,
        cancelled: false,
        statusText: '正点',
      },
    ];
  }

  if (preferredOperator) {
    liveServices.sort((a, b) =>
      (b.operator.toLowerCase().includes(preferredOperator.toLowerCase()) ? 1 : 0) -
      (a.operator.toLowerCase().includes(preferredOperator.toLowerCase()) ? 1 : 0),
    );
  }

  return {
    ok: true,
    fromCity: origin.city,
    toCity: dest.city,
    rttChecked,
    ...(rttNote ? { note: rttNote } : {}),
    services: liveServices,
  };
}

export async function searchUkCoaches({
  fromCity = 'Edinburgh',
  toCity = 'London',
  preferredOperator = 'FlixBus',
  online = false,
  envPath = DEFAULT_ENV_PATH,
  coachCacheFile = DEFAULT_COACH_CACHE,
  nowMs = Date.now(),
} = {}) {
  const origin = resolveUkCity(fromCity);
  const dest = resolveUkCity(toCity);
  if (!origin || !dest) {
    return { ok: false, error: `Unknown UK city: ${fromCity} -> ${toCity}` };
  }

  const env = online ? loadEnv(envPath) : {};
  const bodsKey = online ? (env.BODS_API_KEY || '') : '';
  let bodsDisruptionsChecked = false;

  if (bodsKey) {
    try {
      const url = `https://data.bus-data.dft.gov.uk/api/v1/disruptions/?api_key=${encodeURIComponent(bodsKey)}&limit=3`;
      const res = await fetchWithTimeout(url, {}, 6000);
      if (res.ok) bodsDisruptionsChecked = true;
    } catch {}
  }

  let candidates = UK_COACH_CORRIDORS.filter(
    (c) => c.fromCity.toLowerCase() === origin.city.toLowerCase() && c.toCity.toLowerCase() === dest.city.toLowerCase(),
  );

  if (candidates.length === 0) {
    const oHub = origin.coachHubs?.[0]?.name || `${origin.city} Coach Station`;
    const dHub = dest.coachHubs?.[0]?.name || `${dest.city} Coach Station`;
    candidates = [
      {
        fromCity: origin.city,
        toCity: dest.city,
        operator: preferredOperator || 'FlixBus',
        lineCode: 'UK900',
        originStop: oHub,
        destStop: dHub,
        durationMin: 240,
        depHours: [9, 14, 21],
        isNightCoach: false,
      },
    ];
  }

  if (preferredOperator) {
    candidates.sort((a, b) =>
      (b.operator.toLowerCase().includes(preferredOperator.toLowerCase()) ? 1 : 0) -
      (a.operator.toLowerCase().includes(preferredOperator.toLowerCase()) ? 1 : 0),
    );
  }

  const services = candidates.map((c, idx) => {
    const { departAt, arriveAt } = nextDepartureTimestamp(nowMs + idx * 1800_000, c.depHours, c.durationMin);
    const depHour = new Date(departAt).getUTCHours();
    const isNight = c.isNightCoach && (depHour >= 20 || depHour <= 5);
    return {
      mode: 'coach',
      source: bodsDisruptionsChecked ? 'bods_coach_timetable' : 'uk_coach_timetable',
      serviceId: `${c.operator.toUpperCase().replace(/\s+/g, '')}_${c.lineCode}_${depHour}`,
      operator: c.operator,
      lineCode: c.lineCode,
      originStation: c.originStop,
      destStation: c.destStop,
      departAt,
      arriveAt,
      durationMin: c.durationMin,
      isNightCoach: isNight,
      delayMin: 0,
      cancelled: false,
      statusText: '正点运营',
    };
  });

  return {
    ok: true,
    fromCity: origin.city,
    toCity: dest.city,
    bodsDisruptionsChecked,
    coachCacheFile,
    services,
  };
}
