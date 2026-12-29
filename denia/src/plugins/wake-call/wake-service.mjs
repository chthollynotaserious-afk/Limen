// 叫醒来电：主人在 QQ 里用的命令服务（/叫醒）+ "手机没接就补发 QQ 语音"的兜底。
// 由插件入口注入录音服务。命令固定解析，不经过模型。
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_TZ, fireKey, formatClock, isValidTz, keyToFireAt, nextFireAt, parseAlarmTime, zoneFor,
} from './wake-core.mjs';
import {
  clipPath, clipsDir, readJson, readReadyManifest, readSchedule, wakeDir, writeJsonAtomic, writeSchedule,
} from './wake-store.mjs';

const DAILY_WORDS = new Set(['每天', '天天', 'daily', 'everyday']);
const ONCE_WORDS = new Set(['一次', '单次', 'once']);
const CANCEL_WORDS = new Set(['取消', 'cancel', 'clear', '关', '关闭', 'off']);
const STATUS_WORDS = new Set(['状态', 'status', '列表', 'list']);
const PREVIEW_WORDS = new Set(['试听', 'preview', '听']);

function when(ms, tz) {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: tz, month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(ms);
}

export function createWakeService({
  stateDir,
  now = Date.now,
  startGeneration,
  sendOwner = async () => {},
  sendOwnerVoice = async () => {},
  log = () => {},
  fallbackAfterMs = 90_000,
  fallbackWindowMs = 20 * 60_000,
  tickMs = 30_000,
} = {}) {
  if (!stateDir) throw new Error('wake service 需要 stateDir');
  const dir = wakeDir(stateDir);
  const fallbackFile = path.join(dir, 'fallback.json');
  let timer = null;

  function saveSchedule(sched) { writeSchedule(dir, sched); }

  /** 只保留还会响的闹钟（过期的一次性闹钟顺手清掉） */
  function liveAlarms(sched) {
    return sched.alarms.filter((a) => nextFireAt(a, now(), zoneFor(a, sched.tz)) != null);
  }

  function describeAlarm(a, sched) {
    const zone = zoneFor(a, sched.tz);
    const at = nextFireAt(a, now(), zone);
    if (at == null) return null;
    const key = fireKey(at, zone);
    const ready = Boolean(readReadyManifest(dir, key));
    return `• ${a.repeat === 'daily' ? '每天' : '一次'} ${a.time} → 下一次 ${when(at, zone)}（录音${ready ? '已准备好' : '还没准备好'}）`;
  }

  async function set(timeText, repeat,signal) {
    const t = parseAlarmTime(timeText);
    if (!t) return { text: `没看懂时间「${timeText}」。可以这样写：/叫醒 7:00　/叫醒 7点半　/叫醒 7:00 每天` };
    const sched = readSchedule(dir);
    const time = formatClock(t);
    const alarm = repeat === 'daily'
      ? { id: 'daily', time, repeat: 'daily', enabled: true }
      : (() => {
        const at = nextFireAt({ time, repeat: 'daily' }, now(), sched.tz);
        const k = fireKey(at, sched.tz);
        return { id: 'once', time, repeat: 'once', date: `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}`, enabled: true };
      })();
    const alarms = liveAlarms(sched).filter((a) => a.id !== alarm.id);
    alarms.push(alarm);
    saveSchedule({ ...sched, alarms });
    const at = nextFireAt(alarm, now(), sched.tz);
    const started = await startGeneration?.({alarm,at,tz:sched.tz,signal}) ?? {ok:false};
    log(`[wake-call] alarm set ${alarm.id} ${time} next=${new Date(at).toISOString()} gen=${started.ok}`);
    const tail = started.ok ? '已提交录音准备请求。' : '仅保存了本地日程，录音与手机提醒尚未确认。';
    return {
      text: `已设好：${when(at, sched.tz)} 叫醒（${repeat === 'daily' ? '每天' : '只响这一次'}，时区 ${sched.tz}）。${tail}`,
      audit: { event: 'wake.set', ref: { id: alarm.id, time, repeat } },
    };
  }

  function cancel(which) {
    const sched = readSchedule(dir);
    const before = liveAlarms(sched);
    const keep = which ? before.filter((a) => a.id !== which) : [];
    saveSchedule({ ...sched, alarms: keep });
    const n = before.length - keep.length;
    return {
      text: n ? `已取消 ${n} 个叫醒。手机上同步后会清掉对应的响铃。` : '没有可取消的叫醒。',
      audit: n ? { event: 'wake.cancel', ref: { count: n } } : null,
    };
  }

  function status() {
    const sched = readSchedule(dir);
    const lines = liveAlarms(sched).map((a) => describeAlarm(a, sched)).filter(Boolean);
    const acks = recentAcks(6);
    return {
      text: [
        `叫醒来电 · 时区 ${sched.tz}`,
        ...(lines.length ? lines : ['还没有排好的叫醒。发 /叫醒 7:00 设置（每天的加上「每天」）。']),
        ...(acks.length ? ['手机最近的回报：', ...acks] : []),
      ].join('\n'),
    };
  }

  function recentAcks(limit) {
    try {
      const lines = fs.readFileSync(path.join(dir, 'ack.jsonl'), 'utf8').trim().split('\n').slice(-limit);
      return lines.map((l) => {
        try {
          const d = JSON.parse(l);
          return `  ${d.key} ${d.event}`;
        } catch { return ''; }
      }).filter(Boolean);
    } catch { return []; }
  }

  function answeredKeys() {
    const out = new Set();
    try {
      const text = fs.readFileSync(path.join(dir, 'ack.jsonl'), 'utf8');
      for (const l of text.split('\n').slice(-400)) {
        try { const d = JSON.parse(l); if (d.event === 'answered') out.add(d.key); } catch { /* skip */ }
      }
    } catch { /* no acks yet */ }
    return out;
  }

  function readyKeys() {
    try {
      return fs.readdirSync(clipsDir(dir)).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).sort()
        .filter((k) => readReadyManifest(dir, k));
    } catch { return []; }
  }

  async function preview() {
    const sched = readSchedule(dir);
    let key = '';
    for (const a of liveAlarms(sched)) {
      const zone = zoneFor(a, sched.tz);
      const k = fireKey(nextFireAt(a, now(), zone), zone);
      if (readReadyManifest(dir, k)) { key = k; break; }
    }
    if (!key) key = readyKeys().pop() || '';
    if (!key) return { text: '现在还没有准备好的录音。设好叫醒后等几分钟再试。' };
    const m = readReadyManifest(dir, key);
    await sendOwnerVoice(clipPath(dir, key));
    return { text: `（上面这条就是 ${key} 的叫醒录音。文案：${m.text}）` };
  }

  async function handle(args = [],signal) {
    const words = args.map((x) => String(x || '').trim()).filter(Boolean);
    const first = (words[0] || '').toLowerCase();
    if (!words.length || STATUS_WORDS.has(first)) return status();
    if (CANCEL_WORDS.has(first)) {
      const w = (words[1] || '').toLowerCase();
      if (words.length>2 || w && !DAILY_WORDS.has(w) && !ONCE_WORDS.has(w)) return {text:'用法 /wake cancel [daily|once]'};
      return cancel(DAILY_WORDS.has(w) ? 'daily' : ONCE_WORDS.has(w) ? 'once' : '');
    }
    if (PREVIEW_WORDS.has(first)) return preview();
    if (first === '时区' || first === 'tz') {
      const tz = words[1] || '';
      if (!isValidTz(tz) || !/^[A-Za-z_]+(?:\/[A-Za-z_+\-0-9]+)+$|^UTC$/.test(tz)) return { text: '时区要写成 Europe/London 或 Asia/Shanghai 这种格式。' };
      const sched = readSchedule(dir);
      saveSchedule({ ...sched, tz });
      return { text: `已把叫醒的时区改成 ${tz}。`, audit: { event: 'wake.tz', ref: { tz } } };
    }
    const repeat = words.slice(1).some((w) => DAILY_WORDS.has(w.toLowerCase())) ? 'daily' : 'once';
    return set(words[0],repeat,signal);
  }

  /** 只看"日程里真有的闹钟"在最近 fallbackWindowMs 内的那次响铃；孤儿录音（测试残留等）不会触发补发。 */
  function recentScheduledKeys(sched, t) {
    const keys = new Set();
    for (const a of sched.alarms) {
      const zone = zoneFor(a, sched.tz);
      const at = nextFireAt(a, t - fallbackWindowMs - 1000, zone);
      if (at != null && at <= t) keys.add(fireKey(at, zone));
    }
    return [...keys].filter((k) => readReadyManifest(dir, k));
  }

  /** 手机没接：响铃后 fallbackAfterMs 仍没有"已接听"回报，就把同一段录音当 QQ 语音补发一次。 */
  async function tick() {
    const sched = readSchedule(dir);
    const sent = readJson(fallbackFile, { sent: {} }).sent || {};
    const answered = answeredKeys();
    const t = now();
    for (const key of recentScheduledKeys(sched, t)) {
      const at = keyToFireAt(key, sched.tz);
      if (at == null || t < at + fallbackAfterMs || t > at + fallbackWindowMs) continue;
      if (sent[key] || answered.has(key) || !readReadyManifest(dir,key)) continue;
      sent[key]=-t;
      writeJsonAtomic(fallbackFile,{sent:pruneSent(sent)});
      try {
        await sendOwner('还没收到接听回执，给你补发叫醒录音。');
        await sendOwnerVoice(clipPath(dir, key));
        log(`[wake-call] fallback voice sent for ${key}`);
      } catch (e) {
        log(`[wake-call] fallback failed for ${key}: ${String(e?.message || e).slice(0, 120)}`);
        sent[key] = -t; // 失败也记一笔，避免每 30 秒重试刷屏；负数表示没发成功
        writeJsonAtomic(fallbackFile, { sent: pruneSent(sent) });
        continue;
      }
      sent[key] = t;
      writeJsonAtomic(fallbackFile, { sent: pruneSent(sent) });
    }
  }

  function pruneSent(sent) {
    const keys = Object.keys(sent).sort().slice(-30);
    return Object.fromEntries(keys.map((k) => [k, sent[k]]));
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch((e) => log(`[wake-call] tick error: ${String(e?.message || e).slice(0, 120)}`)); }, tickMs);
    timer.unref?.();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { handle, set, cancel, status, preview, tick, start, stop };
}
