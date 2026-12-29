#!/usr/bin/env node
import {lifeData} from '../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUkCity, UK_CITIES } from '../world/uk-geo-registry.mjs';
import { searchUkTrains, searchUkCoaches } from '../providers/uk-transit-provider.mjs';
import { DEFAULT_LIFESIM_DB_PATH } from '../storage/db.mjs';
import { commitRegionalState, readWorldSnapshot } from './state-source.mjs';

const DEFAULT_STATE_FILE = lifeData('state/london-life-state.json');
export function configuredWorldDb(env = process.env) {
  return env.DENIA_LIFESIM_WORLD_AUTHORITY === '1' ? (env.LIFESIM_DB || DEFAULT_LIFESIM_DB_PATH) : null;
}

function readJsonSafe(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function atomicWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function setCurrentCity(cityName, {
  stateFile = DEFAULT_STATE_FILE, clearTrip = true, worldDbPath = configuredWorldDb(), nowMs = Date.now(), confirmHome = false,
} = {}) {
  const cityObj = resolveUkCity(cityName);
  if (!cityObj) throw new Error(`Unsupported UK city: ${cityName}`);
  const current = worldDbPath ? readWorldSnapshot(worldDbPath) : null;
  const st = current ? {} : (readJsonSafe(stateFile, {}) || {});
  st.location = {
    city: cityObj.city,
    cityZh: cityObj.cityZh,
    region: cityObj.region,
    areaLabel: cityObj.areaLabel,
    timeZone: cityObj.timeZone,
    latitude: cityObj.latitude,
    longitude: cityObj.longitude,
  };
  if (current) {
    if (confirmHome && (cityObj.city !== 'London' || !clearTrip)) throw new Error('WORLD_HOME_CONFIRMATION_INVALID');
    if (confirmHome) st.location.atHomeBase = true;
    commitRegionalState(worldDbPath, {
      expectedRevision: current.revision,
      regionalLocation: st.location,
      activeTrip: clearTrip ? null : current.activeTrip,
      nowMs,
      event: current.activeTrip && clearTrip ? {
        id: `evt_intercity_cancelled_${current.activeTrip.tripId}`, type: 'intercity_cancelled',
        payload: { tripId: current.activeTrip.tripId, origin: current.activeTrip.origin },
      } : {
        id: `evt_intercity_location_${current.revision + 1}`, type: 'intercity_location_set',
        payload: { city: cityObj.city, origin: 'owner_command' },
      },
    });
    return st.location;
  }
  if (clearTrip) st.activeTrip = null;
  st.updatedAt = new Date(0).toISOString();
  atomicWriteJson(stateFile, st);
  return st.location;
}

export async function planAndStartTrip({
  fromCity,
  toCity,
  mode = 'train',
  preferredOperator = '',
  startImmediately = false,
  stateFile = DEFAULT_STATE_FILE,
  nowMs = Date.now(),
  worldDbPath = configuredWorldDb(),
  findTrains = searchUkTrains,
  findCoaches = searchUkCoaches,
} = {}) {
  const current = worldDbPath ? readWorldSnapshot(worldDbPath) : null;
  if (current?.activeWalk || current?.activeTrip) throw new Error('WORLD_ACTIVITY_ACTIVE');
  if (current?.positionUncertain) throw new Error('WORLD_POSITION_UNCONFIRMED');
  const st = current ? { location: current.regionalLocation } : (readJsonSafe(stateFile, {}) || {});
  const originCity = resolveUkCity(fromCity || st.location?.city || 'London');
  const destCity = resolveUkCity(toCity);
  if (!originCity || !destCity) {
    throw new Error(`Invalid route: ${fromCity} -> ${toCity}`);
  }
  if (current && originCity.city !== current.regionalLocation.city) throw new Error('WORLD_ORIGIN_MISMATCH');

  const searchRes =
    mode === 'coach'
      ? await findCoaches({ fromCity: originCity.city, toCity: destCity.city, preferredOperator, nowMs })
      : await findTrains({ fromCity: originCity.city, toCity: destCity.city, preferredOperator, nowMs });

  if (!searchRes.ok || !searchRes.services?.length) {
    throw new Error(searchRes.error || 'No intercity service found');
  }

  const chosen = { ...searchRes.services[0] };
  if (startImmediately) {
    chosen.departAt = new Date(nowMs - 5 * 60_000).toISOString();
    chosen.arriveAt = new Date(nowMs + Math.max(30, chosen.durationMin - 5) * 60_000).toISOString();
  }

  const activeTrip = {
    tripId: `trip_${nowMs}_${originCity.city.toLowerCase()}_${destCity.city.toLowerCase()}`,
    status: startImmediately ? 'in_transit' : 'upcoming',
    mode: chosen.mode,
    operator: chosen.operator,
    serviceId: chosen.serviceId,
    fromCity: originCity.city,
    fromCityZh: originCity.cityZh,
    fromCoords: { latitude: originCity.latitude, longitude: originCity.longitude },
    toCity: destCity.city,
    toCityZh: destCity.cityZh,
    toAreaLabel: destCity.areaLabel,
    toCoords: { latitude: destCity.latitude, longitude: destCity.longitude },
    originStation: chosen.originStation,
    destStation: chosen.destStation,
    platform: chosen.platform || null,
    departAt: chosen.departAt,
    arriveAt: chosen.arriveAt,
    durationMin: chosen.durationMin,
    isNightCoach: Boolean(chosen.isNightCoach),
    delayMin: Number(chosen.delayMin || 0),
    statusText: chosen.statusText,
  };

  st.location = {
    city: originCity.city,
    cityZh: originCity.cityZh,
    region: originCity.region,
    areaLabel: originCity.areaLabel,
    timeZone: originCity.timeZone,
    latitude: originCity.latitude,
    longitude: originCity.longitude,
  };
  st.activeTrip = activeTrip;
  if (current) {
    activeTrip.origin = 'owner_command';
    const departure = Date.parse(activeTrip.departAt);
    const arrival = Date.parse(activeTrip.arriveAt);
    if (!Number.isFinite(departure) || !Number.isFinite(arrival) || arrival <= departure) {
      throw new Error('WORLD_TRIP_TIMELINE_INVALID');
    }
    commitRegionalState(worldDbPath, {
      expectedRevision: current.revision, regionalLocation: st.location, activeTrip, nowMs,
      event: {
        id: `evt_intercity_planned_${activeTrip.tripId}`, type: 'intercity_planned',
        payload: { tripId: activeTrip.tripId, origin: activeTrip.origin, toCity: activeTrip.toCity },
      },
      events: startImmediately ? [intercityDeparture(activeTrip)] : [],
    });
    return activeTrip;
  }
  st.updatedAt = new Date(0).toISOString();
  atomicWriteJson(stateFile, st);
  return activeTrip;
}

function intercityDeparture(trip) {
  return {
    id: `evt_intercity_departed_${trip.tripId}`, type: 'intercity_departed', occurredAt: trip.departAt,
    payload: { tripId: trip.tripId, origin: trip.origin, toCity: trip.toCity },
  };
}

export function reconcileCanonicalTrip(worldDbPath, nowMs = Date.now()) {
  const current = readWorldSnapshot(worldDbPath);
  if (!current.activeTrip || nowMs < Date.parse(current.updatedAt)) return current;
  const trip = current.activeTrip;
  const result = evaluateTripState({ location: current.regionalLocation, activeTrip: { ...trip } }, nowMs);
  if (!result.changed) return current;
  const completed = result.phase === 'arrived';
  return commitRegionalState(worldDbPath, {
    expectedRevision: current.revision,
    regionalLocation: completed ? result.state.location : current.regionalLocation,
    activeTrip: result.state.activeTrip,
    nowMs,
    events: completed && trip.status === 'upcoming' ? [intercityDeparture(trip)] : [],
    event: {
      id: `evt_intercity_${completed ? 'completed' : 'departed'}_${trip.tripId}`,
      type: completed ? 'intercity_completed' : 'intercity_departed',
      occurredAt: completed ? trip.arriveAt : trip.departAt,
      payload: { tripId: trip.tripId, origin: trip.origin, toCity: trip.toCity },
    },
  });
}

export function evaluateTripState(state, nowMs = Date.now()) {
  const trip = state?.activeTrip;
  if (!trip) return { state, changed: false, phase: 'stationary' };

  const depMs = Date.parse(trip.departAt);
  const arrMs = Date.parse(trip.arriveAt);
  if (!Number.isFinite(depMs) || !Number.isFinite(arrMs)) {
    return { state, changed: false, phase: 'stationary' };
  }

  let changed = false;

  if (nowMs >= arrMs) {
    const dest = resolveUkCity(trip.toCity);
    if (dest) {
      state.location = {
        city: dest.city,
        cityZh: dest.cityZh,
        region: dest.region,
        areaLabel: dest.areaLabel,
        timeZone: dest.timeZone,
        latitude: dest.latitude,
        longitude: dest.longitude,
      };
    }
    const history = Array.isArray(state.tripHistory) ? state.tripHistory : [];
    history.unshift({ ...trip, status: 'completed', completedAt: new Date(nowMs).toISOString() });
    state.tripHistory = history.slice(0, 10);
    state.activeTrip = null;
    changed = true;
    return { state, changed, phase: 'arrived', arrivedCity: dest?.city || trip.toCity };
  }

  if (nowMs >= depMs) {
    const ratio = Math.max(0, Math.min(1, (nowMs - depMs) / Math.max(60_000, arrMs - depMs)));
    const lat = Number((trip.fromCoords.latitude + (trip.toCoords.latitude - trip.fromCoords.latitude) * ratio).toFixed(4));
    const lng = Number((trip.fromCoords.longitude + (trip.toCoords.longitude - trip.fromCoords.longitude) * ratio).toFixed(4));
    if (trip.status !== 'in_transit') {
      trip.status = 'in_transit';
      changed = true;
    }
    state.location = {
      city: `${trip.fromCity} → ${trip.toCity}`,
      cityZh: `${trip.fromCityZh} → ${trip.toCityZh}`,
      region: 'UK Intercity Transit',
      areaLabel: `Onboard ${trip.operator} (${trip.fromCity} to ${trip.toCity})`,
      timeZone: 'Europe/London',
      latitude: lat,
      longitude: lng,
      isTransit: true,
    };
    return { state, changed, phase: 'in_transit', progressPct: Math.round(ratio * 100) };
  }

  return { state, changed, phase: 'upcoming' };
}

export function buildTripMicroScene(trip, phase, progressPct = 0) {
  if (!trip) return null;
  if (phase === 'upcoming') {
    const delayNote = trip.delayMin > 0 ? `，大屏显示晚点 ${trip.delayMin} 分钟` : '';
    const platNote = trip.platform && trip.platform !== 'TBD' ? `（${trip.platform} 号站台）` : '';
    if (trip.mode === 'coach') {
      return `收拾好随身包在 ${trip.originStation} 等 ${trip.operator}（${trip.serviceId}）去${trip.toCityZh}`;
    }
    return `拖着小包在 ${trip.originStation}${platNote} 等 ${trip.operator} 去${trip.toCityZh}${delayNote}`;
  }

  if (phase === 'in_transit') {
    if (trip.mode === 'coach') {
      if (trip.isNightCoach) {
        return `坐在 ${trip.operator} 绿色夜巴靠窗位回${trip.toCityZh}（已走约 ${progressPct}%），车厢暗着小蓝灯迷迷糊糊听歌`;
      }
      return `坐在 ${trip.operator} 长途大巴往${trip.toCityZh}去（行程 ${progressPct}%），看窗外英国高速沿线的绿草坡`;
    }
    return `坐在 ${trip.operator} 列车靠窗位往${trip.toCityZh}疾驰（已走约 ${progressPct}%），桌面放着热茶看窗外丘陵掠过`;
  }

  return null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] || 'help';
  if (cmd === 'city') {
    const target = process.argv[3] || 'London';
    const loc = setCurrentCity(target);
    console.log('Switched current city:', loc);
  } else if (cmd === 'trip') {
    const fromCity = process.argv[3] || 'London';
    const toCity = process.argv[4] || 'Edinburgh';
    const mode = process.argv[5] || 'train';
    const operator = process.argv[6] || '';
    const immediate = process.argv.includes('--now');
    const trip = await planAndStartTrip({ fromCity, toCity, mode, preferredOperator: operator, startImmediately: immediate });
    console.log('Planned trip:', JSON.stringify(trip, null, 2));
  } else {
    console.log('Supported cities:', Object.keys(UK_CITIES).join(', '));
  }
}
