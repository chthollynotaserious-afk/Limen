function parseClockMinutes(isoLocal) {
  const m = /T(\d{2}):(\d{2})/.exec(String(isoLocal ?? ''));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

const round2 = (v) => Math.round(Number(v) * 100) / 100;

export function buildWeatherContext(weatherSnapshot, localTime = {}) {
  if (!weatherSnapshot?.available || !weatherSnapshot?.data?.current) {
    return {
      available: false,
      unknown: true,
      stale: false,
      source: weatherSnapshot?.source || 'unavailable',
      condition: 'unknown',
      temperatureC: null,
      apparentTemperatureC: null,
      precipitationProbability: null,
      windSpeedKmh: null,
      sunrise: null,
      sunset: null,
      isDaylight: Boolean(localTime?.isDaylight),
      hasWindowSunlight: Boolean(localTime?.isDaylight),
      outdoorWeatherFactor: 0.5,
      activityWeights: {},
    };
  }

  const data = weatherSnapshot.data;
  const cur = data.current;
  const dailyList = Array.isArray(data.daily) ? data.daily : [];
  const matchedDay = dailyList.find((d) => d.date === localTime?.dateKey) || dailyList[0] || null;

  const sunriseMin = parseClockMinutes(matchedDay?.sunrise);
  const sunsetMin = parseClockMinutes(matchedDay?.sunset);
  const localMin = Number(localTime?.localMinutesOfDay);

  let isDaylight = Boolean(localTime?.isDaylight);
  if (sunriseMin !== null && sunsetMin !== null && Number.isFinite(localMin)) {
    isDaylight = localMin >= sunriseMin && localMin < sunsetMin;
  } else if (typeof cur.isDay === 'boolean') {
    isDaylight = cur.isDay;
  }

  const condition = String(cur.condition || 'unknown');
  const precipitationMm = Number(cur.precipitationMm ?? 0);
  const cloudCover = Number(cur.cloudCover ?? 50);
  const apparentTemperatureC = cur.apparentTemperatureC;
  const windSpeedKmh = cur.windSpeedKmh;

  const isPrecipitating =
    ['drizzle', 'rain', 'snow', 'thunderstorm'].includes(condition) || precipitationMm > 0.1;

  const hasWindowSunlight =
    isDaylight &&
    !isPrecipitating &&
    cloudCover <= 65 &&
    (condition === 'clear' || condition === 'partly_cloudy');

  const activityWeights = {};
  let outdoorWeatherFactor = 1.0;

  if (hasWindowSunlight) {
    activityWeights.sunbathe = 1.65;
    activityWeights.look_outside = 1.3;
    outdoorWeatherFactor = 1.0;
  } else if (condition === 'thunderstorm') {
    activityWeights.drink = 1.45;
    activityWeights.lie_down = 1.35;
    activityWeights.daydream = 1.3;
    activityWeights.cook = 1.25;
    activityWeights.gaming = 1.25;
    activityWeights.browse_phone = 1.2;
    activityWeights.look_outside = 1.2;
    outdoorWeatherFactor = 0.05;
  } else if (condition === 'rain' || condition === 'snow') {
    activityWeights.drink = 1.45;
    activityWeights.lie_down = 1.35;
    activityWeights.daydream = 1.3;
    activityWeights.cook = 1.25;
    activityWeights.gaming = 1.25;
    activityWeights.browse_phone = 1.2;
    activityWeights.look_outside = 1.2;
    outdoorWeatherFactor = 0.25;
  } else if (condition === 'drizzle') {
    activityWeights.drink = 1.25;
    activityWeights.lie_down = 1.2;
    activityWeights.daydream = 1.15;
    activityWeights.cook = 1.15;
    outdoorWeatherFactor = 0.55;
  } else if (condition === 'fog' || condition === 'overcast') {
    activityWeights.drink = 1.15;
    activityWeights.daydream = 1.15;
    activityWeights.look_outside = 1.1;
    outdoorWeatherFactor = 0.75;
  }

  if (apparentTemperatureC !== null && Number.isFinite(Number(apparentTemperatureC)) && Number(apparentTemperatureC) <= 6) {
    activityWeights.drink = round2((activityWeights.drink ?? 1.0) * 1.15);
    activityWeights.lie_down = round2((activityWeights.lie_down ?? 1.0) * 1.1);
    activityWeights.cook = round2((activityWeights.cook ?? 1.0) * 1.1);
    outdoorWeatherFactor *= 0.75;
  }

  if (windSpeedKmh !== null && Number.isFinite(Number(windSpeedKmh)) && Number(windSpeedKmh) >= 40) {
    outdoorWeatherFactor *= 0.45;
  }

  outdoorWeatherFactor = Math.min(1.0, Math.max(0.05, round2(outdoorWeatherFactor)));

  return {
    available: true,
    unknown: false,
    stale: Boolean(weatherSnapshot.stale),
    source: weatherSnapshot.source,
    fetchedAt: weatherSnapshot.fetchedAt || null,
    condition,
    weatherCode: cur.weatherCode ?? null,
    temperatureC: cur.temperatureC ?? null,
    apparentTemperatureC: apparentTemperatureC ?? null,
    precipitationMm,
    precipitationProbability: cur.precipitationProbability ?? null,
    cloudCover,
    windSpeedKmh: windSpeedKmh ?? null,
    sunrise: matchedDay?.sunrise || null,
    sunset: matchedDay?.sunset || null,
    isDaylight,
    hasWindowSunlight,
    outdoorWeatherFactor,
    activityWeights,
  };
}
