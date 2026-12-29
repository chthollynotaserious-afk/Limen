import { createFreeLondonMapsProvider } from '../../lifesim/src/providers/free-london-maps-provider.mjs';
import { createOpenMeteoProvider, loadWorldConfig } from '../../lifesim/src/providers/weather/open-meteo-provider.mjs';
import { dataPath } from './paths.mjs';
import { lifeSimPath } from './lifesim-paths.js';

const endpoints = new Set(['api.open-meteo.com','overpass-api.de','routing.openstreetmap.de']);
export function publicWorld(db, now = Date.now, fetchImpl = fetch) {
  // Fixed public London test area. Never derive a location from messages or the imported profile.
  const worldConfig = loadWorldConfig(lifeSimPath('config/world.fixture.json'));
  const fetchFn = (url, opts) => {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.port || u.username || u.password || !endpoints.has(u.hostname)) {
      throw new Error('UNEXPECTED_PROVIDER');
    }
    return fetchImpl(u.href,{...opts,redirect:'error',credentials:'omit'});
  };
  const weather = createOpenMeteoProvider({db,worldConfig,now,fetchFn,
    cacheKey:'weather:public:'+JSON.stringify(worldConfig.coarseCoordinates)});
  const osm = createFreeLondonMapsProvider({ db, now, fetchFn, footRouter:'fossgis',
    envPath:dataPath('indoor.env'), placesCacheFile:dataPath('public-places.json') });
  const maps = {
    canPlanWalkingRoute:()=>true,
    getStatus:()=>({enabled:true}),
    searchNearbyPlaces: args => osm.searchNearbyPlaces({...args,requireVerifiedRoute:true}),
    computeWalkingRoute: args => osm.computeWalkingRoute({...args,requireVerifiedRoute:true}),
  };
  return { weather,maps,worldConfig,requireWeather:true };
}

export function walkingWeather(snap,at) {
  const c=snap?.data?.current;
  const age=at-Date.parse(snap?.fetchedAt);
  return snap?.available === true && !snap.stale && !snap.fetchError && age>=0 && age<1800000
    && c?.isDay === true && [0,1,2,3].includes(c.weatherCode)
    && Number.isFinite(c.windSpeedKmh) && c.windSpeedKmh<45
    && Number.isFinite(c.precipitationMm) && c.precipitationMm<1;
}
