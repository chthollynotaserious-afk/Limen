import path from 'node:path';
import os from 'node:os';

export const DATA_ROOT = process.argv.includes('--offline')
  ? path.join(os.homedir(), '.denia-sandbox')
  : process.argv.includes('--workbench')
  ? path.resolve(process.env.DENIA_WORKBENCH_HOME || path.join(os.homedir(), '.denia-workbench'))
  : path.resolve(process.env.DENIA_HOME || path.join(os.homedir(), '.denia-standalone'));
export function dataPath(...parts) {
  const target = path.resolve(DATA_ROOT, ...parts);
  const relative = path.relative(DATA_ROOT, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid Denia data path');
  return target;
}
export const STATE_DIR = dataPath('state');
export const DIARY_DIR = dataPath('diary');
