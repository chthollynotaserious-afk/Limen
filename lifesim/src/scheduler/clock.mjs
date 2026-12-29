export const DEFAULT_HOME_TIMEZONE = 'Europe/London';

const WEEKDAY_MAP = new Map([
  ['Sun', 0],
  ['Mon', 1],
  ['Tue', 2],
  ['Wed', 3],
  ['Thu', 4],
  ['Fri', 5],
  ['Sat', 6],
]);

export function isLondonSeasonalDaylight(month, localMinutesOfDay) {
  if (month >= 5 && month <= 8) {
    return localMinutesOfDay >= 330 && localMinutesOfDay < 1230;
  }
  if (month === 3 || month === 4 || month === 9 || month === 10) {
    return localMinutesOfDay >= 420 && localMinutesOfDay < 1110;
  }
  return localMinutesOfDay >= 480 && localMinutesOfDay < 960;
}

export function getLocalTimeInfo(nowMs = Date.now(), timeZone = DEFAULT_HOME_TIMEZONE) {
  const safeMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const date = new Date(safeMs);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  const second = Number(map.second);
  const dayOfWeek = WEEKDAY_MAP.get(map.weekday) ?? 0;
  const localMinutesOfDay = hour * 60 + minute;

  return {
    nowMs: safeMs,
    utcIso: date.toISOString(),
    dateKey: `${map.year}-${map.month}-${map.day}`,
    monthKey: `${map.year}-${map.month}`,
    year,
    month,
    day,
    hour,
    minute,
    second,
    localMinutesOfDay,
    dayOfWeek,
    isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
    isDaylight: isLondonSeasonalDaylight(month, localMinutesOfDay),
  };
}

export function computeElapsedMinutes(fromIso, toMs) {
  if (!fromIso) return 0;
  const fromMs = Date.parse(fromIso);
  if (!Number.isFinite(fromMs) || !Number.isFinite(Number(toMs))) return 0;
  const diffMs = Number(toMs) - fromMs;
  if (diffMs <= 0) return 0;
  return diffMs / 60_000;
}
