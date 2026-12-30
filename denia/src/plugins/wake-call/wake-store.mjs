// 叫醒来电：文件层。目录布局（STATE_DIR/wake-call/）：
//   schedule.json  {alarms:[{id,time,repeat,date?,enabled}]}
//   clips/<key>.mp3 + <key>.json   key = YYYYMMDD-HHMM（北京时间响铃时刻）
//   stock/stock.json + stock-N.mp3 备用录音（LLM 或合成失败时顶上）
//   ack.jsonl      手机回报（fetched/ringing/answered/missed/ended）
//   token          服务端令牌（权限 600）
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import { DEFAULT_TZ, isValidTz } from './wake-core.mjs';

export const wakeDir = (stateDir) => path.join(stateDir, 'wake-call');
export const clipsDir = (dir) => path.join(dir, 'clips');
export const stockDir = (dir) => path.join(dir, 'stock');
export const KEY_RE = /^\d{8}-\d{4}$/;

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readSchedule(dir) {
  const s = readJson(path.join(dir, 'schedule.json'), { alarms: [] });
  return {
    alarms: Array.isArray(s?.alarms) ? s.alarms : [],
    tz: typeof s?.tz === 'string' && isValidTz(s.tz) ? s.tz : DEFAULT_TZ,
  };
}
export const writeSchedule = (dir, sched) => writeJsonAtomic(path.join(dir, 'schedule.json'), sched);

export const clipPath = (dir, key) => path.join(clipsDir(dir), `${key}.mp3`);
export const manifestPath = (dir, key) => path.join(clipsDir(dir), `${key}.json`);

// Check the same bytes for schedule, download, owner preview and fallback.
// Older local manifests did not record a hash. Derive it without rewriting them.
export function readRecording(dir,key) {
  if (typeof key!=='string' || !KEY_RE.test(key)) return null;
  try {
    const file=clipPath(dir,key),meta=manifestPath(dir,key);
    for (const [target,limit] of [[meta,16384],[file,2000000]]) {
      const info=fs.lstatSync(target);
      if (!info.isFile() || info.nlink!==1 || info.size>limit || fs.realpathSync(target)!==target) return null;
    }
    const m=readJson(meta);
    if (!m || typeof m!=='object' || Array.isArray(m) || (m.key!==undefined && m.key!==key)) return null;
    const audio=fs.readFileSync(file);
    if (audio.length<32 || (audio.toString('ascii',0,3)!=='ID3' && !(audio[0]===255 && (audio[1]&224)===224))) return null;
    const sha256=createHash('sha256').update(audio).digest('hex');
    if ((m.sha256!==undefined && m.sha256!==sha256) ||
        [m.size,m.bytes].some(n=>n!==undefined && n!==audio.length)) return null;
    const durationMs=Number.isSafeInteger(m.durationMs) && m.durationMs>0 ? m.durationMs : null;
    return {audio,manifest:{...m,key,sha256,bytes:audio.length,durationMs}};
  } catch {return null;}
}

export function readReadyManifest(dir,key) {
  return readRecording(dir,key)?.manifest??null;
}

export function recentTexts(dir, limit = 7) {
  let names = [];
  try { names = fs.readdirSync(clipsDir(dir)).filter((n) => n.endsWith('.json')).sort().slice(-limit); } catch { return []; }
  return names.map((n) => readJson(path.join(clipsDir(dir), n), null)?.text).filter(Boolean);
}

export function readStock(dir) {
  const s = readJson(path.join(stockDir(dir), 'stock.json'), { items: [] });
  return (Array.isArray(s?.items) ? s.items : []).filter((it) => it?.file && fs.existsSync(path.join(stockDir(dir), it.file)));
}

/** 删除 keepDays 天前的录音（只动 clips/ 下的 key 命名文件） */
export function pruneClips(dir, keepDays, nowMs = Date.now()) {
  let removed = 0;
  let names = [];
  try { names = fs.readdirSync(clipsDir(dir)); } catch { return 0; }
  for (const n of names) {
    const m = n.match(/^(\d{8}-\d{4})\.(mp3|json)$/);
    if (!m) continue;
    const file = path.join(clipsDir(dir), n);
    try {
      if (nowMs - fs.statSync(file).mtimeMs > keepDays * 86400_000) { fs.unlinkSync(file); removed += 1; }
    } catch { /* ignore */ }
  }
  return removed;
}

export function appendAck(dir, entry, { maxBytes = 256 * 1024 } = {}) {
  const file = path.join(dir, 'ack.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  try { if (fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`); } catch { /* new file */ }
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
}

export function readTokenFile(dir) {
  try { return fs.readFileSync(path.join(dir, 'token'), 'utf8').trim(); } catch { return ''; }
}
