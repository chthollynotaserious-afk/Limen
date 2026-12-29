import { isCreateModeActive } from '../create-mode.mjs';
/**
 * Denia Selfie System (DSS) — Phase 6: Cost & Rate Limit Guard
 *
 * Enforces:
 * - Hourly / cooldown limit disabled (max_per_hour: 0, min_interval_minutes: 0)
 * - Max 10 selfies per day (max_per_day: 10)
 * - Max 1 Nano Banana Pro call per day (max_pro_per_day: 1 -> auto-downgrade to 2.1)
 * - Max 1 proactive selfie per day (max_proactive_per_day: 1)
 * - 24-hour scene hash deduplication (scene_dedupe_hours: 24)
 * - Monthly USD budget cap (monthly_budget_cap_usd: 10.0)
 */

export const DEFAULT_RATE_LIMIT_CONFIG = {
  max_per_hour: 0,
  min_interval_minutes: 0,
  max_per_day: 10,
  max_pro_per_day: 1,
  max_proactive_per_day: 1,
  scene_dedupe_hours: 24,
  monthly_budget_cap_usd: 10.0,
};

const REFUSAL_TEMPLATES = {
  MIN_INTERVAL_COOLDOWN: ['冷却时间尚未结束。'],
  MAX_PER_DAY_REACHED: ['今日图片额度已用完。'],
  PROACTIVE_LIMIT_REACHED: ['今日主动分享已达上限。'],
  SCENE_DUPLICATE_24H: ['近期已经生成过相同场景。'],
  MONTHLY_BUDGET_REACHED: ['已达到本月预算上限。'],
};

function pickRefusal(code) {
  const list = REFUSAL_TEMPLATES[code] || REFUSAL_TEMPLATES.MIN_INTERVAL_COOLDOWN;
  return list[Math.floor(Math.random() * list.length)];
}

export function evaluateRateLimitAndBudget({
  selfieIndex = { items: [] },
  request = {},
  sceneHash = '',
  config = DEFAULT_RATE_LIMIT_CONFIG,
  now = new Date(),
}) {
  const cfg = { ...DEFAULT_RATE_LIMIT_CONFIG, ...config };
  const items = Array.isArray(selfieIndex.items) ? selfieIndex.items : [];
  const nowMs = now.getTime();
  if (isCreateModeActive(nowMs)) {
    return { allowed: true, reasonCode: 'CREATE_MODE_UNLIMITED', countToday: 0, countProToday: 0, monthlySpendUsd: 0 };
  }
  const todayPrefix = now.toISOString().slice(0, 10); // YYYY-MM-DD
  const monthPrefix = now.toISOString().slice(0, 7); // YYYY-MM

  const minIntervalMs = cfg.min_interval_minutes * 60 * 1000;
  const dedupeWindowMs = cfg.scene_dedupe_hours * 3600 * 1000;

  let countLastHour = 0;
  let countToday = 0;
  let countProToday = 0;
  let countProactiveToday = 0;
  let monthlySpendUsd = 0;
  let lastSelfieTs = 0;
  let duplicateSceneFound = false;
  const usedImageHashes = new Set();

  for (const item of items) {
    if (item.image_sha256) {
      usedImageHashes.add(item.image_sha256);
    }
    const ts = Date.parse(item.timestamp);
    if (!Number.isFinite(ts)) continue;

    if (ts > lastSelfieTs) {
      lastSelfieTs = ts;
    }

    const ageMs = nowMs - ts;
    if (ageMs >= 0 && ageMs < 3600 * 1000) {
      countLastHour++;
    }

    const itemDateStr = String(item.timestamp).slice(0, 10);
    const itemMonthStr = String(item.timestamp).slice(0, 7);

    const itemChannel = String(item.channel || item.backend || '');
    const isItemLocal = itemChannel === 'anima_local' || itemChannel === 'stable_diffusion_local';

    if (itemDateStr === todayPrefix && !isItemLocal) {
      countToday++;
      if (
        String(item.model_used || '').includes('pro') ||
        String(item.tier_used || '').includes('pro')
      ) {
        countProToday++;
      }
      if (item.trigger_type === 'proactive_share_trigger') {
        countProactiveToday++;
      }
    }

    if (itemMonthStr === monthPrefix) {
      monthlySpendUsd += Number(item.cost_usd || 0);
    }

    if (
      sceneHash &&
      item.scene_hash === sceneHash &&
      ageMs >= 0 &&
      ageMs < dedupeWindowMs
    ) {
      duplicateSceneFound = true;
    }
  }

  // Allow explicit bypass flag ONLY for administrative / diagnostic verification tests
  if (request.bypassRateLimit === true) {
    return {
      allowed: true,
      bypassed: true,
      effectiveModelTier: request.modelTier || 'nano_banana_2_1',
      monthlySpendUsd,
      countToday,
      countProToday,
      usedImageHashes,
    };
  }

  // 1. Check minimum interval / hourly limit (only when configured > 0)
  if (minIntervalMs > 0 && lastSelfieTs > 0 && nowMs - lastSelfieTs < minIntervalMs) {
    const waitMinutes = Math.ceil((minIntervalMs - (nowMs - lastSelfieTs)) / 60000);
    return {
      allowed: false,
      reasonCode: 'MIN_INTERVAL_COOLDOWN',
      reasonMessage: `Minimum interval of ${cfg.min_interval_minutes}m not met (${waitMinutes}m remaining).`,
      naturalRefusalReply: pickRefusal('MIN_INTERVAL_COOLDOWN'),
      waitMinutes,
      monthlySpendUsd,
      countToday,
      usedImageHashes,
    };
  }

  if (Number.isFinite(cfg.max_per_hour) && cfg.max_per_hour > 0 && countLastHour >= cfg.max_per_hour) {
    return {
      allowed: false,
      reasonCode: 'MAX_PER_HOUR_REACHED',
      reasonMessage: `Hourly limit of ${cfg.max_per_hour} reached.`,
      naturalRefusalReply: pickRefusal('MIN_INTERVAL_COOLDOWN'),
      monthlySpendUsd,
      countToday,
      usedImageHashes,
    };
  }

  // 2. Check daily total limit (local backends do NOT count toward the 10/day cloud cap)
  if (!request.isLocalBackend && countToday >= cfg.max_per_day) {
    return {
      allowed: false,
      reasonCode: 'MAX_PER_DAY_REACHED',
      reasonMessage: `Daily limit of ${cfg.max_per_day} selfies reached (${countToday}/${cfg.max_per_day}).`,
      naturalRefusalReply: pickRefusal('MAX_PER_DAY_REACHED'),
      monthlySpendUsd,
      countToday,
      usedImageHashes,
    };
  }

  // 3. Check proactive daily limit
  if (
    request.triggerType === 'proactive_share_trigger' &&
    countProactiveToday >= cfg.max_proactive_per_day
  ) {
    return {
      allowed: false,
      reasonCode: 'PROACTIVE_LIMIT_REACHED',
      reasonMessage: `Daily proactive selfie limit of ${cfg.max_proactive_per_day} reached.`,
      naturalRefusalReply: pickRefusal('PROACTIVE_LIMIT_REACHED'),
      monthlySpendUsd,
      countToday,
      usedImageHashes,
    };
  }

  // 4. Check 24-hour scene deduplication
  if (duplicateSceneFound && !request.allowDuplicateScene) {
    return {
      allowed: false,
      reasonCode: 'SCENE_DUPLICATE_24H',
      reasonMessage: `Scene hash ${sceneHash} was already generated within the last ${cfg.scene_dedupe_hours} hours.`,
      naturalRefusalReply: pickRefusal('SCENE_DUPLICATE_24H'),
      monthlySpendUsd,
      countToday,
      usedImageHashes,
    };
  }

  // 5. Check monthly budget cap (if budget reached, only free Google Flow channel is allowed)
  const paidApiAllowed = monthlySpendUsd < cfg.monthly_budget_cap_usd;

  // 6. Check Nano Banana Pro daily quota (auto-downgrade to nano_banana_2_1 if Pro quota used)
  let effectiveModelTier = request.modelTier || 'nano_banana_2_1';
  let downgradedFromPro = false;
  if (effectiveModelTier === 'nano_banana_pro' && countProToday >= cfg.max_pro_per_day) {
    effectiveModelTier = 'nano_banana_2_1';
    downgradedFromPro = true;
  }

  return {
    allowed: true,
    paidApiAllowed,
    effectiveModelTier,
    downgradedFromPro,
    monthlySpendUsd: Number(monthlySpendUsd.toFixed(4)),
    remainingBudgetUsd: Number(Math.max(0, cfg.monthly_budget_cap_usd - monthlySpendUsd).toFixed(4)),
    countToday,
    countProToday,
    countProactiveToday,
    usedImageHashes,
    naturalRefusalReply: paidApiAllowed ? null : pickRefusal('MONTHLY_BUDGET_REACHED'),
  };
}
