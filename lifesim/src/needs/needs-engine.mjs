export const SLEEP_DURATION_MINUTES = 240;

export const DEFAULT_INITIAL_NEEDS = Object.freeze({
  hunger: 25,
  energy: 82,
  sleepiness: 15,
  hygiene: 85,
  social: 65,
});

const clampNeed = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.min(100, Math.max(0, n)) * 100) / 100;
};

export function normalizeNeeds(needs = {}) {
  return {
    hunger: clampNeed(needs.hunger ?? DEFAULT_INITIAL_NEEDS.hunger),
    energy: clampNeed(needs.energy ?? DEFAULT_INITIAL_NEEDS.energy),
    sleepiness: clampNeed(needs.sleepiness ?? DEFAULT_INITIAL_NEEDS.sleepiness),
    hygiene: clampNeed(needs.hygiene ?? DEFAULT_INITIAL_NEEDS.hygiene),
    social: clampNeed(needs.social ?? DEFAULT_INITIAL_NEEDS.social),
  };
}

export function stepNeeds(needs, { elapsedMinutes = 0, activityDef = {}, localTime = {} } = {}) {
  const current = normalizeNeeds(needs);
  const mins = Number(elapsedMinutes);
  if (!Number.isFinite(mins) || mins <= 0) return current;
  const hours = mins / 60;

  if (activityDef?.id === 'sleep') {
    return {
      hunger: clampNeed(current.hunger + 1.4 * hours),
      energy: clampNeed(current.energy + 22.0 * hours),
      sleepiness: clampNeed(current.sleepiness - 22.5 * hours),
      hygiene: clampNeed(current.hygiene - 1.0 * hours),
      social: clampNeed(current.social - 0.4 * hours),
    };
  }

  const hour = Number(localTime?.hour ?? 12);
  const nightCircadianBonus = hour >= 23 || hour < 6 ? 2.0 : 0;
  const activityEnergyRate = Number(activityDef?.energyRatePerHour ?? 0);

  return {
    hunger: clampNeed(current.hunger + 3.8 * hours),
    energy: clampNeed(current.energy + (-3.2 + activityEnergyRate) * hours),
    sleepiness: clampNeed(current.sleepiness + (5.6 + nightCircadianBonus) * hours),
    hygiene: clampNeed(current.hygiene - 1.6 * hours),
    social: clampNeed(current.social - 1.2 * hours),
  };
}

export function applyCompletionEffects(needs, deltas = {}) {
  const current = normalizeNeeds(needs);
  if (!deltas || typeof deltas !== 'object') return current;
  return {
    hunger: clampNeed(current.hunger + Number(deltas.hunger ?? 0)),
    energy: clampNeed(current.energy + Number(deltas.energy ?? 0)),
    sleepiness: clampNeed(current.sleepiness + Number(deltas.sleepiness ?? 0)),
    hygiene: clampNeed(current.hygiene + Number(deltas.hygiene ?? 0)),
    social: clampNeed(current.social + Number(deltas.social ?? 0)),
  };
}

export function shouldStartNaturalSleep(needs) {
  const n = normalizeNeeds(needs);
  return n.sleepiness >= 72 || (n.sleepiness >= 60 && n.energy <= 28);
}

export function shouldWakeNaturally(needs, sleepElapsedMinutes = 0) {
  const n = normalizeNeeds(needs);
  const mins = Number(sleepElapsedMinutes) || 0;
  if (mins >= SLEEP_DURATION_MINUTES) return true;
  return mins >= 210 && n.sleepiness <= 10 && n.energy >= 85;
}
