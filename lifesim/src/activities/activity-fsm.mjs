import { getZone, isActivityAllowedInZone } from '../indoor/home-manager.mjs';
import { normalizeNeeds, shouldStartNaturalSleep } from '../needs/needs-engine.mjs';

export const ACTIVITY_CATALOG = Object.freeze({
  sleep: {
    id: 'sleep',
    label: '睡觉',
    validZones: ['bed_area'],
    minDurationMin: 240,
    maxDurationMin: 240,
    energyRatePerHour: 22.0,
    needDeltasOnComplete: {},
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 0,
    inventoryCost: null,
    emotionalProposal: { feeling: '松口气', trend: 'easing' },
  },
  wake_up: {
    id: 'wake_up',
    label: '睡醒缓神',
    validZones: ['bed_area'],
    minDurationMin: 10,
    maxDurationMin: 20,
    energyRatePerHour: 3.2,
    needDeltasOnComplete: { sleepiness: -4 },
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 0,
    inventoryCost: null,
    emotionalProposal: { feeling: '松口气', trend: 'neutral' },
  },
  sunbathe: {
    id: 'sunbathe',
    label: '在窗边晒太阳',
    validZones: ['window_sunlight_spot'],
    minDurationMin: 30,
    maxDurationMin: 60,
    energyRatePerHour: 8.2,
    needDeltasOnComplete: { energy: 4, sleepiness: -2 },
    interruptible: true,
    requiresDaylight: true,
    minEnergy: 5,
    inventoryCost: null,
    emotionalProposal: { feeling: '暖了一下', trend: 'easing' },
  },
  lie_down: {
    id: 'lie_down',
    label: '躺着放空',
    validZones: ['window_sunlight_spot', 'floor_living', 'bed_area'],
    minDurationMin: 25,
    maxDurationMin: 50,
    energyRatePerHour: 8.2,
    needDeltasOnComplete: { energy: 3 },
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 0,
    inventoryCost: null,
    emotionalProposal: { feeling: '松口气', trend: 'easing' },
  },
  daydream: {
    id: 'daydream',
    label: '发呆',
    validZones: ['window_sunlight_spot', 'floor_living', 'bed_area'],
    minDurationMin: 20,
    maxDurationMin: 40,
    energyRatePerHour: 5.2,
    needDeltasOnComplete: {},
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 0,
    inventoryCost: null,
    emotionalProposal: { feeling: '好奇', trend: 'neutral' },
  },
  look_outside: {
    id: 'look_outside',
    label: '看窗外',
    validZones: ['window_sunlight_spot'],
    minDurationMin: 15,
    maxDurationMin: 30,
    energyRatePerHour: 5.2,
    needDeltasOnComplete: {},
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 0,
    inventoryCost: null,
    emotionalProposal: { feeling: '好奇', trend: 'neutral' },
  },
  browse_phone: {
    id: 'browse_phone',
    label: '刷手机',
    validZones: ['window_sunlight_spot', 'floor_living', 'study_corner', 'bed_area'],
    minDurationMin: 20,
    maxDurationMin: 45,
    energyRatePerHour: 3.2,
    needDeltasOnComplete: { social: 8 },
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 10,
    inventoryCost: null,
    emotionalProposal: null,
  },
  gaming: {
    id: 'gaming',
    label: '打游戏',
    validZones: ['study_corner'],
    minDurationMin: 40,
    maxDurationMin: 90,
    energyRatePerHour: -1.8,
    needDeltasOnComplete: { social: 4 },
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 25,
    inventoryCost: null,
    emotionalProposal: { feeling: '小得意', trend: 'neutral' },
  },
  work_at_computer: {
    id: 'work_at_computer',
    label: '在电脑前做点事',
    validZones: ['study_corner'],
    minDurationMin: 40,
    maxDurationMin: 80,
    energyRatePerHour: -4.8,
    needDeltasOnComplete: {},
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 30,
    inventoryCost: null,
    emotionalProposal: null,
  },
  cook: {
    id: 'cook',
    label: '做饭',
    validZones: ['kitchen_utility'],
    minDurationMin: 25,
    maxDurationMin: 45,
    energyRatePerHour: -4.8,
    needDeltasOnComplete: {},
    interruptible: false,
    requiresDaylight: false,
    minEnergy: 15,
    inventoryCost: { itemId: 'basic_ingredients', qty: 1 },
    emotionalProposal: { feeling: '暖了一下', trend: 'neutral' },
  },
  eat: {
    id: 'eat',
    label: '吃饭',
    validZones: ['kitchen_utility', 'floor_living'],
    minDurationMin: 20,
    maxDurationMin: 35,
    energyRatePerHour: 3.2,
    needDeltasOnComplete: { hunger: -48, energy: 4 },
    snackDeltasOnComplete: { hunger: -22, energy: 2 },
    interruptible: false,
    requiresDaylight: false,
    minEnergy: 0,
    inventoryCost: { oneOf: ['prepared_meal', 'light_snacks'] },
    emotionalProposal: { feeling: '松口气', trend: 'easing' },
  },
  drink: {
    id: 'drink',
    label: '喝水/泡茶',
    validZones: ['kitchen_utility', 'floor_living', 'study_corner'],
    minDurationMin: 10,
    maxDurationMin: 20,
    energyRatePerHour: 3.2,
    needDeltasOnComplete: { hunger: -4, energy: 2 },
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 0,
    inventoryCost: { itemId: 'drinking_water_tea', qty: 1 },
    emotionalProposal: { feeling: '松口气', trend: 'neutral' },
  },
  clean: {
    id: 'clean',
    label: '打扫房间',
    validZones: ['floor_living', 'kitchen_utility', 'bathroom'],
    minDurationMin: 20,
    maxDurationMin: 40,
    energyRatePerHour: -4.8,
    needDeltasOnComplete: { hygiene: 8 },
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 30,
    inventoryCost: null,
    emotionalProposal: { feeling: '小得意', trend: 'easing' },
  },
  organize: {
    id: 'organize',
    label: '整理书与物品',
    validZones: ['study_corner', 'floor_living', 'kitchen_utility'],
    minDurationMin: 20,
    maxDurationMin: 40,
    energyRatePerHour: -2.8,
    needDeltasOnComplete: {},
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 25,
    inventoryCost: null,
    emotionalProposal: null,
  },
  freshen_up: {
    id: 'freshen_up',
    label: '洗漱沐浴',
    validZones: ['bathroom'],
    minDurationMin: 15,
    maxDurationMin: 30,
    energyRatePerHour: -1.8,
    needDeltasOnComplete: { hygiene: 55, sleepiness: -5 },
    interruptible: false,
    requiresDaylight: false,
    minEnergy: 10,
    inventoryCost: null,
    emotionalProposal: { feeling: '松口气', trend: 'easing' },
  },
  rest: {
    id: 'rest',
    label: '在地毯上歇会儿',
    validZones: ['floor_living', 'window_sunlight_spot', 'bed_area', 'study_corner'],
    minDurationMin: 25,
    maxDurationMin: 50,
    energyRatePerHour: 11.2,
    needDeltasOnComplete: { energy: 5 },
    interruptible: true,
    requiresDaylight: false,
    minEnergy: 0,
    inventoryCost: null,
    emotionalProposal: { feeling: '松口气', trend: 'easing' },
  },
});

export function seedActivitiesCatalog(db, nowIso) {
  const upsert = db.prepare(`
    INSERT INTO activities (activity_id, definition_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT (activity_id) DO UPDATE SET
      definition_json = excluded.definition_json,
      updated_at = excluded.updated_at
  `);
  for (const def of Object.values(ACTIVITY_CATALOG)) {
    upsert.run(def.id, JSON.stringify(def), nowIso);
  }
}

export function computeDeterministicDurationMin(activityDef, seedInt = 1) {
  const min = Number(activityDef.minDurationMin ?? 20);
  const max = Number(activityDef.maxDurationMin ?? 40);
  if (max <= min) return min;
  const span = max - min;
  const h = Math.abs(Math.imul(Number(seedInt) || 1, 2654435761)) % (span + 1);
  return min + h;
}

export function validateActivityTransition({
  state = {},
  homeConfig,
  inventory = {},
  localTime = {},
  weatherContext = null,
  activityId,
  zoneId,
} = {}) {
  const def = ACTIVITY_CATALOG[activityId];
  if (!def) {
    return { ok: false, code: 'UNKNOWN_ACTIVITY', error: `Unknown activity: ${activityId}` };
  }

  const zone = getZone(homeConfig, zoneId);
  if (!zone || !def.validZones.includes(zoneId) || !isActivityAllowedInZone(homeConfig, zoneId, activityId)) {
    return {
      ok: false,
      code: 'INVALID_ROOM_ACTIVITY',
      error: `Activity ${activityId} is not valid in zone ${zoneId}`,
    };
  }

  if (def.requiresDaylight) {
    const effectiveDaylight = weatherContext?.available ? weatherContext.isDaylight : localTime?.isDaylight;
    if (!effectiveDaylight) {
      return {
        ok: false,
        code: 'PRECONDITION_FAILED:daylight',
        error: `Activity ${activityId} requires daylight`,
      };
    }
    if (def.id === 'sunbathe' && weatherContext?.available === true && weatherContext.hasWindowSunlight === false) {
      return {
        ok: false,
        code: 'PRECONDITION_FAILED:no_sunlight',
        error: 'Activity sunbathe requires sunny/clear window light',
      };
    }
  }

  const needs = normalizeNeeds(state);
  if (needs.energy < Number(def.minEnergy ?? 0)) {
    return {
      ok: false,
      code: 'PRECONDITION_FAILED:low_energy',
      error: `Activity ${activityId} requires energy >= ${def.minEnergy}`,
    };
  }

  if (def.inventoryCost?.itemId) {
    const qty = Number(inventory[def.inventoryCost.itemId]?.quantity ?? 0);
    if (qty < Number(def.inventoryCost.qty ?? 1)) {
      return {
        ok: false,
        code: 'INVENTORY_EXHAUSTED',
        error: `Inventory exhausted for ${def.inventoryCost.itemId}`,
      };
    }
  }

  if (def.inventoryCost?.oneOf) {
    const hasMeal = Boolean(state.hasPreparedMeal || state.has_prepared_meal);
    const snackQty = Number(inventory.light_snacks?.quantity ?? 0);
    if (!hasMeal && snackQty < 1) {
      return {
        ok: false,
        code: 'INVENTORY_EXHAUSTED',
        error: 'No prepared meal or light_snacks available for eat',
      };
    }
  }

  return { ok: true, activityDef: def };
}

function pickZoneForActivity(def, homeConfig, preferredZones = []) {
  for (const z of [...preferredZones, ...def.validZones]) {
    if (isActivityAllowedInZone(homeConfig, z, def.id)) {
      return z;
    }
  }
  return def.validZones[0];
}

function deterministicJitter(seed, stepCounter, hour, activityId) {
  let h = (Number(seed) || 1) ^ Math.imul(Number(stepCounter) + 17, 2654435761) ^ Math.imul(Number(hour) + 3, 2246822519);
  for (let i = 0; i < activityId.length; i += 1) {
    h = Math.imul(h ^ activityId.charCodeAt(i), 1597334677);
  }
  const unit = (Math.abs(h) % 1000) / 1000;
  return 0.92 + unit * 0.16;
}

export function shouldInterruptForMoodShift({ currentActivityId, elapsedMinutes = 0, emotionContext = null } = {}) {
  const def = ACTIVITY_CATALOG[currentActivityId];
  if (!def || def.interruptible !== true) return false;
  if (currentActivityId === 'sleep' || currentActivityId === 'wake_up') return false;
  if (Number(elapsedMinutes) < 10) return false;
  const weight = Number(emotionContext?.activityWeights?.[currentActivityId] ?? 1.0);
  return weight <= 0.4;
}

export function selectNextActivity({
  state = {},
  homeConfig,
  inventory = {},
  localTime = {},
  prevActivityId = '',
  stepCounter = 0,
  seed = 20261119,
  emotionContext = null,
  habitEngine = null,
  weatherContext = null,
} = {}) {
  const needs = normalizeNeeds(state);
  const hasMeal = Boolean(state.hasPreparedMeal || state.has_prepared_meal);
  const ingredientsQty = Number(inventory.basic_ingredients?.quantity ?? 0);
  const snacksQty = Number(inventory.light_snacks?.quantity ?? 0);
  const drinkQty = Number(inventory.drinking_water_tea?.quantity ?? 0);

  if (prevActivityId === 'sleep') {
    return { activityId: 'wake_up', zoneId: 'bed_area' };
  }

  if (hasMeal) {
    return { activityId: 'eat', zoneId: pickZoneForActivity(ACTIVITY_CATALOG.eat, homeConfig, ['kitchen_utility', 'floor_living']) };
  }

  if (shouldStartNaturalSleep(needs)) {
    return { activityId: 'sleep', zoneId: 'bed_area' };
  }

  if (needs.hunger >= 60) {
    if (ingredientsQty >= 1 && needs.energy >= 15) {
      return { activityId: 'cook', zoneId: 'kitchen_utility' };
    }
    if (snacksQty >= 1) {
      return { activityId: 'eat', zoneId: 'floor_living' };
    }
  }

  if (needs.hygiene <= 38 && needs.energy >= 10) {
    return { activityId: 'freshen_up', zoneId: 'bathroom' };
  }

  if (needs.energy <= 25) {
    if (
      prevActivityId !== 'sunbathe' &&
      validateActivityTransition({
        state,
        homeConfig,
        inventory,
        localTime,
        weatherContext,
        activityId: 'sunbathe',
        zoneId: 'window_sunlight_spot',
      }).ok
    ) {
      return { activityId: 'sunbathe', zoneId: 'window_sunlight_spot' };
    }
    if (prevActivityId !== 'rest') {
      return { activityId: 'rest', zoneId: 'floor_living' };
    }
    return { activityId: 'lie_down', zoneId: 'window_sunlight_spot' };
  }

  const leisureCandidates = [
    { activityId: 'sunbathe', zoneId: 'window_sunlight_spot' },
    { activityId: 'browse_phone', zoneId: 'floor_living' },
    { activityId: 'work_at_computer', zoneId: 'study_corner' },
    { activityId: 'look_outside', zoneId: 'window_sunlight_spot' },
    { activityId: 'gaming', zoneId: 'study_corner' },
    { activityId: 'daydream', zoneId: 'window_sunlight_spot' },
    { activityId: 'drink', zoneId: 'kitchen_utility' },
    { activityId: 'organize', zoneId: 'study_corner' },
    { activityId: 'lie_down', zoneId: 'floor_living' },
    { activityId: 'clean', zoneId: 'floor_living' },
    { activityId: 'rest', zoneId: 'floor_living' },
  ];

  const eligible = leisureCandidates.filter((cand) => {
    if (cand.activityId === prevActivityId) return false;
    if (cand.activityId === 'drink' && drinkQty < 1) return false;
    return validateActivityTransition({
      state,
      homeConfig,
      inventory,
      localTime,
      weatherContext,
      activityId: cand.activityId,
      zoneId: cand.zoneId,
    }).ok;
  });

  if (eligible.length > 0) {
    let bestCand = eligible[0];
    let bestScore = -1;
    for (const cand of eligible) {
      const effectiveDaylight = weatherContext?.available ? weatherContext.isDaylight : localTime?.isDaylight;
      const baseWeight = cand.activityId === 'sunbathe' && effectiveDaylight
        ? (stepCounter % 3 === 0 ? 1.85 : 1.35)
        : 1.0;
      const emotionWeight = Number(emotionContext?.activityWeights?.[cand.activityId] ?? 1.0);
      const weatherWeight = Number(weatherContext?.activityWeights?.[cand.activityId] ?? 1.0);
      const habitBoost = habitEngine
        ? Number(habitEngine.getActivityPreferenceBoost({ activityId: cand.activityId, localTime }) ?? 1.0)
        : 1.0;
      const jitter = deterministicJitter(seed, stepCounter, localTime?.hour ?? 0, cand.activityId);
      const score = baseWeight * emotionWeight * weatherWeight * habitBoost * jitter;
      if (score > bestScore) {
        bestScore = score;
        bestCand = cand;
      }
    }
    return bestCand;
  }

  return { activityId: 'rest', zoneId: 'floor_living' };
}
