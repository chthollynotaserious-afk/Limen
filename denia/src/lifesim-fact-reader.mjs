// Optional, read-only access for the isolated LifeSim data file.
// A caller must opt in. Inherited process flags cannot authorize recall.
import {normalizeLifeFactMode,validateLifeFact} from './lifesim-fact-memory.mjs';
import {lifeSimDbPath,lifeSimModuleUrl} from './lifesim-paths.js';
import fs from 'node:fs';

const lifeFactSource=await import(lifeSimModuleUrl('src/world/life-fact-source.mjs')).catch(()=>null);
function currentDb() {
  const file=lifeSimDbPath();
  const stat=fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink!==1 || fs.realpathSync(file)!==file) throw Error('INVALID_LIFE_COPY');
  return file;
}

export function recentCompletedFacts(now=Date.now()) {
  if (!lifeFactSource) return [];
  try {
    return lifeFactSource.readRecentLifeFacts(currentDb(),{limit:20}).filter(fact=>
      fact.visibility==='owner_only' && validateLifeFact(fact).ok && Date.parse(fact.occurredAt)<=now);
  } catch {return [];}
}

/**
 * Facts for the memory-card maintainer (`maintainMemoryCard({ lifeFacts })`).
 * Off by default; 'shadow' reports what would be ingested without handing facts over.
 */
export function readLifeFactsForMemoryIngestion({ after = null, limit = 50, mode = 'off' } = {}) {
  const resolved = normalizeLifeFactMode(mode);
  if (resolved === 'off') return { mode: resolved, facts: [], wouldIngest: 0 };
  if (!lifeFactSource) return { mode: resolved, facts: [], wouldIngest: 0, error: 'LIFE_FACTS_MODULE_UNAVAILABLE' };
  try {
    const facts = lifeFactSource.readLifeFactsForMemory(currentDb(), {after,limit}).filter(fact=>
      fact.visibility==='owner_only' && validateLifeFact(fact).ok);
    return { mode: resolved, facts: resolved === 'live' ? facts : [], wouldIngest: facts.length };
  } catch {
    return { mode: resolved, facts: [], wouldIngest: 0, error: 'LIFE_FACTS_UNAVAILABLE' };
  }
}
