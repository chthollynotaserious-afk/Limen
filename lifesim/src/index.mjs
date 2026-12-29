import { openLifeSimDb, DEFAULT_LIFESIM_DB_PATH } from './storage/db.mjs';
import { createLifeSimController } from './controller/lifesim-controller.mjs';
import { DEFAULT_CORE_STATE_DIR } from './sleep-dream/dream-sleep-adapter.mjs';
import { createCoreEmotionEventSubmitter } from './emotion-adapter/core-emotion-adapter.mjs';
import { createTickScheduler } from './scheduler/tick-scheduler.mjs';
import { DEFAULT_PET_SNAPSHOT_PATH } from './sync/pet-monitor-sync.mjs';
import { configuredWorldDb, reconcileCanonicalTrip } from './world/uk-travel-engine.mjs';
import { writeWorldProjection } from './world/state-source.mjs';

const args = process.argv.slice(2);
const runOnce = args.includes('--once');
const offline = args.includes('--offline');
const monitoring = args.includes('--monitoring');
const writePetFlag = args.includes('--write-pet-snapshot');
const petArg = args.find((a) => a.startsWith('--pet-snapshot='));
const petSnapshotPath = petArg ? petArg.slice('--pet-snapshot='.length).trim() : DEFAULT_PET_SNAPSHOT_PATH;
const dbArg = args.find((a) => a.startsWith('--db='));
const authorityDb = configuredWorldDb();
const dbPath = dbArg ? dbArg.slice('--db='.length).trim() : authorityDb ?? DEFAULT_LIFESIM_DB_PATH;
const projectionPath = args.find(a => a.startsWith('--world-projection='))?.slice('--world-projection='.length);
const coreDirArg = args.find((a) => a.startsWith('--core-state-dir='));
const coreStateDir = coreDirArg ? coreDirArg.slice('--core-state-dir='.length).trim() : DEFAULT_CORE_STATE_DIR;

const db = openLifeSimDb(dbPath);
const controller = createLifeSimController({
  db,
  coreStateDir,
  emotionSubmitter: createCoreEmotionEventSubmitter({ stateDir: coreStateDir }),
  petSnapshotPath,
  recoverTimedOutings: process.env.LIFESIM_RECOVER_TIMED_OUTINGS === 'true',
  ownerLifecycleReportsEnabled: process.env.LIFESIM_OWNER_REPORTS === '1',
});

function advanceWorld() {
  if (authorityDb) reconcileCanonicalTrip(dbPath);
  const res = controller.reconcile();
  try {
    controller.runAutonomousRestockCheck({ cooldownMs: 30 * 60 * 1000 });
  } catch {}
  try {
    controller.drainQueuedEffects({
      limit: 3,
      eventTypes: ['mc_session_completed'],
      maxAgeMs: 4 * 3600000,
    });
  } catch {}
  return res;
}

function refreshWorldProjection() {
  if (authorityDb && projectionPath) writeWorldProjection({ dbPath, outputPath: projectionPath });
}

if (runOnce) {
  if (!offline) {
    await controller.refreshWeather();
  }
  advanceWorld();
  refreshWorldProjection();
  if (writePetFlag || Boolean(petArg)) {
    controller.writePetSyncSnapshot(petSnapshotPath);
  }
  const output = monitoring ? controller.getMonitoringReport() : controller.getSnapshot();
  console.log(JSON.stringify(output, null, 2));
  db.close();
} else {
  const scheduler = createTickScheduler({
    controller: { reconcile: advanceWorld, refreshWeather: controller.refreshWeather },
    offline,
    onTick: () => {
      refreshWorldProjection();
      if (writePetFlag || Boolean(petArg)) {
        controller.writePetSyncSnapshot(petSnapshotPath);
      }
    },
    onError: (err) => console.error('[lifesim-tick-error]', err?.message || err),
  });
  scheduler.start({ runImmediately: true });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await scheduler.stop();
    } finally {
      db.close();
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
