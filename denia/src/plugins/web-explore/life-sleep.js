// 主动阅览类调度器的“睡觉时静默”判断。只读 LifeSim 的 life_state；读不到或位置不确定时按“没睡”处理。
import { lifeSimDbPath } from '../../lifesim-paths.js';

/** 世界服务正在补算，或很久没有推进：这一行是过去某刻的状态，不能当成她现在的样子。没有对账时刻的旧行不判断。 */
const LIFE_STATE_STALE_MS = 15 * 60_000;
export function lifeStateIsPast(row, nowMs = Date.now()) {
  const at = Date.parse(row?.last_reconciled_at);
  return Date.parse(row?.catchup_target_at) > at || nowMs - at > LIFE_STATE_STALE_MS;
}

export async function isLifeSimAsleep(dbPath = lifeSimDbPath()) {
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const state = db.prepare('SELECT * FROM life_state WHERE id = 1').get();
    return Boolean(state && !state.position_uncertain && !lifeStateIsPast(state) && state.current_activity === 'sleep');
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}
