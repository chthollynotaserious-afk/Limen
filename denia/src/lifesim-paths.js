import { fileURLToPath } from 'node:url';
import { dataPath } from './paths.mjs';
export const lifeSimDbPath = () => dataPath('life.sqlite');
const base = new URL('../../lifesim/', import.meta.url);
export const lifeSimModuleUrl = part => new URL(part, base).href;
export const lifeSimPath = part => fileURLToPath(lifeSimModuleUrl(part));
