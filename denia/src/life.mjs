import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { lifeSimDbPath, lifeSimPath, lifeSimModuleUrl } from './lifesim-paths.js';
import { dataPath, STATE_DIR } from './paths.mjs';

import { publicWorld, walkingWeather } from './public-world.mjs';
export async function openLife({ frozen = false, evolve = false, initialize = false, effects = null, now = Date.now, schedule = true, walks = null, publicOutdoors = false } = {}) {
  if (publicOutdoors && !evolve) throw new Error('PUBLIC_WORLD_REQUIRES_EVOLUTION');
  if (evolve) {
    const file = lifeSimDbPath();
    const stat = fs.lstatSync(file,{throwIfNoEntry:!initialize});
    if (stat && (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file)) throw new Error('INVALID_LIFE_COPY');
  }
  if (frozen) {
    const db = new DatabaseSync(lifeSimDbPath(), { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
      const read = db.prepare('SELECT current_zone AS zone, current_activity AS activity, outfit, hunger, energy, sleepiness, hygiene, social, updated_at FROM life_state');
      const snapshot = () => ({ ...read.get(), frozen: true });
      if (read.all().length !== 1) throw new Error('LIFE_STATE_INVALID');
      return { snapshot, close: () => db.close() };
    } catch (err) { db.close(); throw err; }
  }
  const { openLifeSimDb } = await import(lifeSimModuleUrl('src/storage/db.mjs'));
  const { createLifeSimController } = await import(lifeSimModuleUrl('src/controller/lifesim-controller.mjs'));
  const travel = evolve ? await import(lifeSimModuleUrl('src/world/uk-travel-engine.mjs')) : null;
  const decisions = evolve && (walks || publicOutdoors) ? await import(lifeSimModuleUrl('src/controller/activity-decision.mjs')) : null;
  const db = openLifeSimDb(lifeSimDbPath());
  try {
    if (publicOutdoors && !walks) walks = publicWorld(db,now);
    const controller = createLifeSimController({
      worldConfig: walks?.worldConfig,
      db, now, coreStateDir: evolve ? STATE_DIR : null, worldAuthorityEnabled: evolve,
      emotionSubmitter: effects, ownerLifecycleReportsEnabled: false,
      policyEnv: { LIFESIM_STAY_HOME_MODE: decisions ? 'false' : 'true' }, recoverTimedOutings: !!decisions,
      mapsEnvPath: dataPath('indoor.env'),
      mapsProvider: decisions ? walks.maps : { getStatus: () => ({ enabled: false, disabledByFlag: true }) },
      weatherProvider: decisions ? walks.weather : { getCachedWeather: () => ({ available: false }), refreshIfNeeded: async () => ({ available: false }) },
      homeConfigPath: lifeSimPath('config/home.fixture.json'),
      worldConfigPath: lifeSimPath('config/world.fixture.json'),
      quotaConfigPath: lifeSimPath('config/quota.json'),
      shopCataloguePath: lifeSimPath('config/shop.catalogue.json'),
      petFocusPath: dataPath('focus.json'), petSnapshotPath: dataPath('pet.json'),
      identityProfilePath: dataPath('identity.json'),
    });
    if (evolve && initialize) {
      const world=await import(lifeSimModuleUrl('src/world/state-source.mjs'));
      world.initializeHomeWorld(db,new Date(now()).toISOString());
      const authority=world.migrateWorldAuthority({dbPath:lifeSimDbPath(),apply:true});
      if (authority.blockers.length) throw Error('WORLD_INITIALIZATION_FAILED');
    }
    const features=evolve ? await (await import('./life-features.mjs')).lifeFeatures({db,controller,travel,now,walks}) : null;
    function weatherSummary() {
      const w=walks?.weather.getCachedWeather(now());
      if (!w?.available) return undefined;
      return { condition:w.condition, temperatureC:w.data?.current?.temperatureC, stale:w.stale };
    }
    function snapshot() {
      const { state } = controller.getSnapshot();
      const where=features?.position();
      const away=where && !where.home && !where.outing;
      return { zone: away?null:state.current_zone, activity:away?(where.trip?.status??'away'):state.current_activity,
        ...(where?{where}:{}),outfit:state.outfit,
        energy: state.energy, hunger: state.hunger, hygiene: state.hygiene, sleepiness: state.sleepiness,
        weather: weatherSummary(), social: state.social, updated_at: state.updated_at, frozen: false };
    }
    function tick() {
      const at = now();
      const last = Date.parse(db.prepare('SELECT last_reconciled_at FROM life_state WHERE id=1').get().last_reconciled_at);
      if (!Number.isFinite(at) || !Number.isFinite(last)) throw new Error('LIFE_INVALID_CLOCK');
      if (at <= last) return snapshot();
      if (travel) travel.reconcileCanonicalTrip(lifeSimDbPath(),at);
      const result = controller.reconcile(at);
      if (!result.ok) throw new Error('LIFE_RECONCILE_FAILED');
      if (evolve && !result.worldAwayOrUnknown && !result.state?.active_outing_json && !result.state?.position_uncertain) {
        controller.runAutonomousRestockCheck({ cooldownMs: 24 * 3600000 });
      }
      return snapshot();
    }
    let pending;
    let retryAt=0;
    async function checkWalk() {
      if (walks.requireWeather && now()>=retryAt) {
        const w=await controller.refreshWeather({});
        if (!w.available || w.fetchError) retryAt=now()+900000;
      }
      if (now()<retryAt) return {reason:'weather_unavailable'};
      const at = now();
      const local = new Intl.DateTimeFormat('sv-SE', {timeZone:'Europe/London',dateStyle:'short',timeStyle:'short'}).format(at);
      const [date,time] = local.split(' ');
      if (!time || time < '12:00' || time >= '16:00') return;
      const id = 'denia-walk-' + date;
      if (db.prepare('SELECT 1 FROM autonomous_decisions WHERE window_id=?').get(id)) return;
      const state = snapshot();
      if (state.activity === 'sleep' || state.energy < 45 || state.sleepiness >= 50 || state.hunger >= 70) return;
      if (walks.requireWeather) {
        const weather=await controller.refreshWeather({forOuting:true});
        if (!walkingWeather(weather,now())) {
          retryAt=now()+900000;
          return {reason:'weather_blocked'};
        }
      }
      return decisions.applyActivityDecision({
        db, controller, modelId:'local-walk-policy', now,
        window: { kind:'scheduled_autonomous', id, expiresAt:at+60000 },
        intent: { action:'start_outing', destinationType:'park' },
        mode:'live', executionEnabled:true,
      });
    }
    async function considerWalk() {
      if (!decisions || pending) return;
      pending=checkWalk();
      try { return await pending; } finally { pending = undefined; }
    }
    tick();
    const timer = schedule && setInterval(() => {
      try { tick(); void considerWalk().catch(() => process.stderr.write('WALK_FAILED\n')); } catch { process.stderr.write('LIFE_TICK_FAILED\n'); }
    }, 60_000);
    if (timer) timer.unref();
    return { snapshot, tick, considerWalk, features, close() {
      features?.close();
      clearInterval(timer);
      if (pending) return pending.finally(() => db.close());
      db.close();
    } };
  } catch (error) { db.close(); throw error; }
}
