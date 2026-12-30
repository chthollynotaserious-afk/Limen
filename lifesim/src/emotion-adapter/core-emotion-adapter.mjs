import {lifeData} from '../paths.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CORE_STATE_DIR = lifeData('state');

export const CORE_MOOD_FEELINGS = Object.freeze([
  '咯噔',
  '松口气',
  '闷',
  '乏',
  '心软',
  '暖了一下',
  '小得意',
  '好奇',
  '委屈',
  '毛躁',
  '尴尬',
]);

export const NEUTRAL_BEHAVIOR_BIAS = Object.freeze({
  moodProfile: 'neutral',
  dominantFeeling: null,
  outdoorWillingness: 0.55,
  socialWillingness: 0.55,
  durationScale: 1.0,
  activityWeights: Object.freeze({}),
});

const PROFILE_MAP = Object.freeze({
  warm_positive: {
    moodProfile: 'warm_positive',
    outdoorWillingness: 0.78,
    socialWillingness: 0.72,
    durationScale: 1.0,
    activityWeights: Object.freeze({
      sunbathe: 1.35,
      cook: 1.25,
      gaming: 1.25,
      organize: 1.15,
      look_outside: 1.2,
    }),
  },
  curious: {
    moodProfile: 'curious',
    outdoorWillingness: 0.85,
    socialWillingness: 0.65,
    durationScale: 1.0,
    activityWeights: Object.freeze({
      look_outside: 1.45,
      work_at_computer: 1.35,
      browse_phone: 1.25,
      gaming: 1.15,
    }),
  },
  low_quiet: {
    moodProfile: 'low_quiet',
    outdoorWillingness: 0.25,
    socialWillingness: 0.25,
    durationScale: 1.15,
    activityWeights: Object.freeze({
      lie_down: 1.65,
      rest: 1.55,
      daydream: 1.5,
      sunbathe: 1.4,
      drink: 1.25,
      work_at_computer: 0.3,
      clean: 0.25,
      gaming: 0.6,
    }),
  },
  weary_mood: {
    moodProfile: 'weary_mood',
    outdoorWillingness: 0.2,
    socialWillingness: 0.2,
    durationScale: 1.2,
    activityWeights: Object.freeze({
      lie_down: 1.75,
      rest: 1.65,
      daydream: 1.45,
      browse_phone: 1.2,
      work_at_computer: 0.25,
      clean: 0.2,
      organize: 0.35,
    }),
  },
  irritable_tense: {
    moodProfile: 'irritable_tense',
    outdoorWillingness: 0.4,
    socialWillingness: 0.2,
    durationScale: 0.85,
    activityWeights: Object.freeze({
      gaming: 1.3,
      look_outside: 1.3,
      organize: 1.2,
      rest: 1.2,
      browse_phone: 0.5,
    }),
  },
});

const FEELING_TO_PROFILE = Object.freeze({
  '暖了一下': 'warm_positive',
  '心软': 'warm_positive',
  '松口气': 'warm_positive',
  '小得意': 'warm_positive',
  '好奇': 'curious',
  '闷': 'low_quiet',
  '委屈': 'low_quiet',
  '咯噔': 'low_quiet',
  '乏': 'weary_mood',
  '毛躁': 'irritable_tense',
  '尴尬': 'irritable_tense',
});

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return { exists: false, ok: true, data: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, ok: false, data: null };
    }
    return { exists: true, ok: true, data: parsed };
  } catch {
    return { exists: true, ok: false, data: null };
  }
}

export function readCoreEmotionFiles({ stateDir = DEFAULT_CORE_STATE_DIR } = {}) {
  if (!stateDir) return { available: false, state: null, events: [] };
  const stateRes = readJsonSafe(path.join(stateDir, 'emotion-state.json'));
  const eventsRes = readJsonSafe(path.join(stateDir, 'emotion-events.json'));

  const state = stateRes.ok ? stateRes.data : null;
  const events = eventsRes.ok && Array.isArray(eventsRes.data?.events) ? eventsRes.data.events : [];
  const available = Boolean((stateRes.exists && stateRes.ok && state) || (eventsRes.exists && eventsRes.ok));

  return { available, state, events };
}

export function deriveBehavioralBiases({ state = null, events = [], nowMs = Date.now(), available = undefined } = {}) {
  const isAvail = available !== undefined ? Boolean(available) : Boolean(state || (Array.isArray(events) && events.length > 0));
  if (!isAvail) {
    return { available: false, vetoActive: false, ...NEUTRAL_BEHAVIOR_BIAS };
  }

  if (state?.veto?.active === true && Number(state.veto.until) > nowMs) {
    return { available: true, vetoActive: true, ...NEUTRAL_BEHAVIOR_BIAS };
  }

  const activeEvents = (Array.isArray(events) ? events : []).filter((ev) => {
    if (!ev || typeof ev !== 'object') return false;
    const exp = Number(ev.expiresAt);
    return !Number.isFinite(exp) || nowMs < exp;
  });

  if (activeEvents.length > 0) {
    const latest = activeEvents[activeEvents.length - 1];
    const feeling = String(latest.feeling ?? '').trim();
    const profileKey = FEELING_TO_PROFILE[feeling];
    if (profileKey && PROFILE_MAP[profileKey]) {
      return {
        available: true,
        vetoActive: false,
        dominantFeeling: feeling,
        ...PROFILE_MAP[profileKey],
      };
    }
  }

  if (state && typeof state.valence === 'number' && Number.isFinite(state.valence)) {
    if (state.valence <= -0.3) {
      return { available: true, vetoActive: false, dominantFeeling: null, ...PROFILE_MAP.low_quiet };
    }
    if (state.valence >= 0.3) {
      return { available: true, vetoActive: false, dominantFeeling: null, ...PROFILE_MAP.warm_positive };
    }
  }

  return { available: true, vetoActive: false, ...NEUTRAL_BEHAVIOR_BIAS };
}

export function evaluateCoreEmotion({ stateDir = DEFAULT_CORE_STATE_DIR, nowMs = Date.now() } = {}) {
  if (!stateDir) {
    return { available: false, vetoActive: false, ...NEUTRAL_BEHAVIOR_BIAS };
  }
  const { available, state, events } = readCoreEmotionFiles({ stateDir });
  return deriveBehavioralBiases({ state, events, nowMs, available });
}

function parseOccurredAtMs(payload) {
  const raw = payload?.occurredAt ?? payload?.timestamp;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function acquireFileLockSync(lockPath, { timeoutMs = 1500, staleMs = 10000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) return false;
      Atomics.wait(waitBuf, 0, 0, 10);
    }
  }
}

export function createCoreEmotionEventSubmitter({
  stateDir = DEFAULT_CORE_STATE_DIR,
  ttlMs = 4 * 3600000,
  maxEvents = 30,
  now = Date.now,
} = {}) {
  return function submitCoreEmotionEvent(payload) {
    if (!stateDir || !fs.existsSync(stateDir)) {
      return { ok: false, retryable: true, reason: 'state-dir-missing' };
    }
    const effectId = String(payload?.effectId ?? '').trim();
    if (!effectId) return { ok: false, reason: 'missing-effect-id' };
    const occurredAtMs = parseOccurredAtMs(payload);
    if (occurredAtMs === null) {
      return { ok: false, retryable: false, reason: 'invalid-occurred-at' };
    }
    const nowMs = Number(now());
    const safeTtlMs = Math.max(60000, Number(ttlMs) || 4 * 3600000);
    const expiresAt = occurredAtMs + safeTtlMs;
    if (nowMs >= expiresAt) {
      return { ok: false, expired: true, retryable: false, reason: 'expired-before-delivery' };
    }

    const lockPath = path.join(stateDir, '.emotion-events.lock');
    const locked = acquireFileLockSync(lockPath);
    if (!locked) {
      return { ok: false, retryable: true, reason: 'lock-timeout' };
    }

    const eventsPath = path.join(stateDir, 'emotion-events.json');
    const nonce = crypto.randomBytes(4).toString('hex');
    const tmpPath = path.join(stateDir, `.emotion-events.${process.pid}.${nowMs}.${nonce}.tmp`);
    try {
      const existingRes = readJsonSafe(eventsPath);
      if (existingRes.exists && !existingRes.ok) {
        return { ok: false, retryable: true, reason: 'invalid-emotion-events-json' };
      }
      const baseObj =
        existingRes.data && typeof existingRes.data === 'object' && !Array.isArray(existingRes.data)
          ? { ...existingRes.data }
          : {};
      const prevEvents = Array.isArray(baseObj.events) ? baseObj.events : [];
      const active = prevEvents.filter((ev) => {
        if (!ev || typeof ev !== 'object') return false;
        if (ev.id === effectId) return false;
        const exp = Number(ev.expiresAt);
        return !Number.isFinite(exp) || nowMs < exp;
      });
      active.push({
        id: effectId,
        source: String(payload?.source || 'lifesim'),
        eventType: String(payload?.eventType || 'lifesim_event'),
        trigger: String(payload?.trigger || '').slice(0, 160),
        feeling: String(payload?.feeling || '').slice(0, 32),
        aftertaste: String(payload?.aftertaste || '').slice(0, 80),
        trend: String(payload?.trend || 'neutral'),
        at: occurredAtMs,
        deliveredAt: nowMs,
        expiresAt,
      });
      active.sort((a, b) => (Number(a?.at) || 0) - (Number(b?.at) || 0));
      const safeMax = Math.max(1, Math.min(100, Math.floor(Number(maxEvents) || 30)));
      baseObj.events = active.slice(-safeMax);
      fs.writeFileSync(tmpPath, JSON.stringify(baseObj, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmpPath, eventsPath);
      try {
        fs.chmodSync(eventsPath, 0o600);
      } catch {}
      return { ok: true };
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      return { ok: false, retryable: true, reason: 'write-failed' };
    } finally {
      try {
        if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
      } catch {}
    }
  };
}
