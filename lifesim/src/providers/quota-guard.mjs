import {lifeAsset} from '../paths.mjs';
import fs from 'node:fs';

export const DEFAULT_QUOTA_CONFIG_PATH = lifeAsset('quota.json');
export const FREE_METADATA_SKU = 'street_view_metadata';
const MAX_ALLOWED_QUOTA_RATIO = 0.75;

export function loadQuotaConfig(configPath = DEFAULT_QUOTA_CONFIG_PATH) {
  const raw = fs.readFileSync(configPath, 'utf8');
  return JSON.parse(raw);
}

/**
 * Compute DST-aware local date/month keys and calendar days in month for the configured home timezone.
 */
export function getLocalDateParts(nowMs, timeZone = 'Europe/London') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const dateKey = `${map.year}-${map.month}-${map.day}`;
  const monthKey = `${map.year}-${map.month}`;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  return { dateKey, monthKey, year, month, day, daysInMonth };
}

/**
 * Compute strict 3/4 (<=75%) monthly ceiling and uniform daily slice with zero rollover.
 */
export function computeSkuLimits(skuConfig = {}, policy = {}, daysInMonth = 30) {
  const rawRatio = Number(policy?.monthlyQuotaRatio);
  const ratio = Number.isFinite(rawRatio)
    ? Math.min(MAX_ALLOWED_QUOTA_RATIO, Math.max(0.01, rawRatio))
    : MAX_ALLOWED_QUOTA_RATIO;

  const freeCap = Math.max(0, Number(skuConfig?.googleFreeMonthlyCap ?? 0));
  const googleThreeQuarterCap = Math.floor(freeCap * ratio);
  const configuredMonthly = Number.isFinite(Number(skuConfig?.monthlyCeiling))
    ? Math.floor(Number(skuConfig.monthlyCeiling))
    : googleThreeQuarterCap;

  const monthlyCap = Math.max(0, Math.min(configuredMonthly, googleThreeQuarterCap));
  const safeDays = Math.max(1, Math.floor(Number(daysInMonth) || 30));

  let dailyCap = 0;
  if (monthlyCap > 0) {
    if (monthlyCap <= 5) {
      const fallback = Math.max(1, Math.floor(Number(skuConfig?.dailyFallbackCap ?? 1)));
      dailyCap = Math.min(fallback, monthlyCap);
    } else {
      dailyCap = Math.max(1, Math.floor(monthlyCap / safeDays));
    }
  }

  return { monthlyCap, dailyCap, ratio, daysInMonth: safeDays };
}

/**
 * Lock FieldMask to whitelisted fields so Places/Routes calls cannot accidentally trigger Enterprise SKUs.
 */
export function validateFieldMask(sku, requestedFieldMask, skuConfig = {}) {
  const lock = String(skuConfig?.fieldMaskLock ?? '').trim();
  if (!lock) return { ok: true };

  const allowedSet = new Set(
    lock.split(',').map((s) => s.trim()).filter(Boolean),
  );
  const requestedRaw = typeof requestedFieldMask === 'string' ? requestedFieldMask.trim() : '';
  if (!requestedRaw) {
    return { ok: false, code: 'FIELD_MASK_FORBIDDEN', sku, forbiddenFields: ['<missing>'] };
  }
  if (requestedRaw.includes('*')) {
    return { ok: false, code: 'FIELD_MASK_FORBIDDEN', sku, forbiddenFields: ['*'] };
  }

  const fields = requestedRaw.split(',').map((s) => s.trim()).filter(Boolean);
  if (fields.length === 0) {
    return { ok: false, code: 'FIELD_MASK_FORBIDDEN', sku, forbiddenFields: ['<empty>'] };
  }

  const forbiddenFields = fields.filter((f) => !allowedSet.has(f));
  if (forbiddenFields.length > 0) {
    return { ok: false, code: 'FIELD_MASK_FORBIDDEN', sku, forbiddenFields };
  }
  return { ok: true };
}

export function createQuotaGuard({
  db,
  config = null,
  configPath = DEFAULT_QUOTA_CONFIG_PATH,
  timeZone = 'Europe/London',
  now = Date.now,
} = {}) {
  if (!db) throw new Error('createQuotaGuard requires an open SQLite db');
  const cfg = config || loadQuotaConfig(configPath);
  const policy = cfg.policy ?? {};
  const rateLimits = cfg.rateLimits ?? {};
  const skus = cfg.skus ?? {};

  const stmtGetUsage = db.prepare(`
    SELECT request_count, blocked_count, last_request_at_ms
    FROM api_usage
    WHERE sku = ? AND period_type = ? AND period_key = ?
  `);

  const stmtIncRequest = db.prepare(`
    INSERT INTO api_usage (sku, period_type, period_key, request_count, blocked_count, last_request_at_ms, updated_at)
    VALUES (?, ?, ?, 1, 0, ?, ?)
    ON CONFLICT (sku, period_type, period_key) DO UPDATE SET
      request_count = request_count + 1,
      last_request_at_ms = excluded.last_request_at_ms,
      updated_at = excluded.updated_at
  `);

  const stmtIncBlocked = db.prepare(`
    INSERT INTO api_usage (sku, period_type, period_key, request_count, blocked_count, last_request_at_ms, updated_at)
    VALUES (?, ?, ?, 0, 1, 0, ?)
    ON CONFLICT (sku, period_type, period_key) DO UPDATE SET
      blocked_count = blocked_count + 1,
      updated_at = excluded.updated_at
  `);

  const stmtLogRequest = db.prepare(`
    INSERT INTO api_request_log (sku, billable, allowed, reason, requested_at_ms, local_date, local_month)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtLastAllowedAt = db.prepare(`
    SELECT MAX(requested_at_ms) AS last_at
    FROM api_request_log
    WHERE allowed = 1
  `);

  const stmtCountAllowedSince = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM api_request_log
    WHERE allowed = 1 AND requested_at_ms > ?
  `);

  function checkAndConsume({ sku, fieldMask = null, billable = undefined, dryRun = false } = {}) {
    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const { dateKey, monthKey, daysInMonth } = getLocalDateParts(nowMs, timeZone);
    const isFreeMetadata = sku === FREE_METADATA_SKU && billable !== true;
    const skuConfig = skus[sku];

    if (!isFreeMetadata && !skuConfig) {
      return { allowed: false, code: 'UNKNOWN_SKU', sku: String(sku ?? '') };
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      // 1. FieldMask lock check
      const fmCheck = validateFieldMask(sku, fieldMask, skuConfig);
      if (!fmCheck.ok) {
        if (!dryRun) {
          stmtLogRequest.run(sku, isFreeMetadata ? 0 : 1, 0, 'FIELD_MASK_FORBIDDEN', nowMs, dateKey, monthKey);
        }
        db.exec('COMMIT');
        return {
          allowed: false,
          code: 'FIELD_MASK_FORBIDDEN',
          sku,
          forbiddenFields: fmCheck.forbiddenFields,
        };
      }

      // 2. Frequency / rate-limit checks across allowed outbound requests
      const minSpacingMs = Math.max(0, Number(rateLimits.minSpacingMs ?? 5000));
      const maxPerMinute = Math.max(0, Number(rateLimits.maxPerMinute ?? 2));
      const maxPerHour = Math.max(0, Number(rateLimits.maxPerHour ?? 15));

      const lastRow = stmtLastAllowedAt.get();
      const lastAt = Number(lastRow?.last_at ?? 0);
      if (minSpacingMs > 0 && lastAt > 0 && nowMs - lastAt < minSpacingMs) {
        const retryAfterMs = minSpacingMs - (nowMs - lastAt);
        if (!dryRun) {
          stmtLogRequest.run(sku, isFreeMetadata ? 0 : 1, 0, 'RATE_LIMIT_MIN_SPACING', nowMs, dateKey, monthKey);
        }
        db.exec('COMMIT');
        return { allowed: false, code: 'RATE_LIMIT_MIN_SPACING', sku, retryAfterMs };
      }

      if (maxPerMinute > 0) {
        const minRow = stmtCountAllowedSince.get(nowMs - 60_000);
        if (Number(minRow?.cnt ?? 0) >= maxPerMinute) {
          if (!dryRun) {
            stmtLogRequest.run(sku, isFreeMetadata ? 0 : 1, 0, 'RATE_LIMIT_PER_MINUTE', nowMs, dateKey, monthKey);
          }
          db.exec('COMMIT');
          return { allowed: false, code: 'RATE_LIMIT_PER_MINUTE', sku };
        }
      }

      if (maxPerHour > 0) {
        const hourRow = stmtCountAllowedSince.get(nowMs - 3_600_000);
        if (Number(hourRow?.cnt ?? 0) >= maxPerHour) {
          if (!dryRun) {
            stmtLogRequest.run(sku, isFreeMetadata ? 0 : 1, 0, 'RATE_LIMIT_PER_HOUR', nowMs, dateKey, monthKey);
          }
          db.exec('COMMIT');
          return { allowed: false, code: 'RATE_LIMIT_PER_HOUR', sku };
        }
      }

      // 3. Free unlimited metadata exemption (still subject to rate limits above)
      if (isFreeMetadata) {
        if (!dryRun) {
          stmtLogRequest.run(sku, 0, 1, 'ok_free_metadata', nowMs, dateKey, monthKey);
        }
        db.exec('COMMIT');
        return {
          allowed: true,
          code: 'OK_FREE_METADATA',
          sku,
          billable: false,
          dateKey,
          monthKey,
        };
      }

      // 4. Strict 3/4 monthly ceiling & uniform daily slice circuit breaker (no rollover)
      const { monthlyCap, dailyCap } = computeSkuLimits(skuConfig, policy, daysInMonth);
      const dailyRow = stmtGetUsage.get(sku, 'daily', dateKey);
      const monthlyRow = stmtGetUsage.get(sku, 'monthly', monthKey);
      const dailyUsed = Number(dailyRow?.request_count ?? 0);
      const monthlyUsed = Number(monthlyRow?.request_count ?? 0);

      if (dailyUsed >= dailyCap) {
        if (!dryRun) {
          stmtIncBlocked.run(sku, 'daily', dateKey, nowIso);
          stmtLogRequest.run(sku, 1, 0, 'CIRCUIT_BREAKER_DAILY', nowMs, dateKey, monthKey);
        }
        db.exec('COMMIT');
        return {
          allowed: false,
          code: 'CIRCUIT_BREAKER_TRIPPED',
          scope: 'daily',
          sku,
          dailyUsed,
          dailyCap,
          monthlyUsed,
          monthlyCap,
          dateKey,
          monthKey,
        };
      }

      if (monthlyUsed >= monthlyCap) {
        if (!dryRun) {
          stmtIncBlocked.run(sku, 'monthly', monthKey, nowIso);
          stmtLogRequest.run(sku, 1, 0, 'CIRCUIT_BREAKER_MONTHLY', nowMs, dateKey, monthKey);
        }
        db.exec('COMMIT');
        return {
          allowed: false,
          code: 'CIRCUIT_BREAKER_TRIPPED',
          scope: 'monthly',
          sku,
          dailyUsed,
          dailyCap,
          monthlyUsed,
          monthlyCap,
          dateKey,
          monthKey,
        };
      }

      // 5. Consume quota atomically
      if (!dryRun) {
        stmtIncRequest.run(sku, 'daily', dateKey, nowMs, nowIso);
        stmtIncRequest.run(sku, 'monthly', monthKey, nowMs, nowIso);
        stmtLogRequest.run(sku, 1, 1, 'ok', nowMs, dateKey, monthKey);
      }

      db.exec('COMMIT');

      const newDaily = dryRun ? dailyUsed : dailyUsed + 1;
      const newMonthly = dryRun ? monthlyUsed : monthlyUsed + 1;
      const alertRatio = Number(policy.alertThresholdRatio ?? 0.8);
      const alert =
        (dailyCap > 0 && newDaily / dailyCap >= alertRatio) ||
        (monthlyCap > 0 && newMonthly / monthlyCap >= alertRatio);

      return {
        allowed: true,
        code: 'OK',
        sku,
        billable: true,
        dailyUsed: newDaily,
        dailyCap,
        dailyRemaining: Math.max(0, dailyCap - newDaily),
        monthlyUsed: newMonthly,
        monthlyCap,
        monthlyRemaining: Math.max(0, monthlyCap - newMonthly),
        alert,
        dateKey,
        monthKey,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function canRequest(opts = {}) {
    return checkAndConsume({ ...opts, dryRun: true });
  }

  function getStatus() {
    const nowMs = Number(now());
    const { dateKey, monthKey, daysInMonth } = getLocalDateParts(nowMs, timeZone);
    const lastMinute = Number(stmtCountAllowedSince.get(nowMs - 60_000)?.cnt ?? 0);
    const lastHour = Number(stmtCountAllowedSince.get(nowMs - 3_600_000)?.cnt ?? 0);

    const skuStatus = {};
    for (const [sku, skuConfig] of Object.entries(skus)) {
      const { monthlyCap, dailyCap } = computeSkuLimits(skuConfig, policy, daysInMonth);
      const dailyRow = stmtGetUsage.get(sku, 'daily', dateKey);
      const monthlyRow = stmtGetUsage.get(sku, 'monthly', monthKey);
      const dailyUsed = Number(dailyRow?.request_count ?? 0);
      const monthlyUsed = Number(monthlyRow?.request_count ?? 0);
      skuStatus[sku] = {
        dailyUsed,
        dailyCap,
        dailyBlocked: Number(dailyRow?.blocked_count ?? 0),
        monthlyUsed,
        monthlyCap,
        monthlyBlocked: Number(monthlyRow?.blocked_count ?? 0),
        dailyTripped: dailyUsed >= dailyCap,
        monthlyTripped: monthlyUsed >= monthlyCap,
      };
    }

    return {
      timeZone,
      dateKey,
      monthKey,
      daysInMonth,
      rateWindow: { lastMinute, lastHour },
      skus: skuStatus,
    };
  }

  return {
    checkAndConsume,
    canRequest,
    getStatus,
  };
}
