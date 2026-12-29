import crypto from 'node:crypto';
import { redactStreetNumbers } from '../security/privacy-guard.mjs';
import { CORE_MOOD_FEELINGS } from './core-emotion-adapter.mjs';

const VALID_TRENDS = new Set(['easing', 'accumulating', 'neutral']);

function scrubProposalText(raw, maxLen = 140) {
  return redactStreetNumbers(String(raw ?? ''))
    .replace(/\bgroup:\d{5,15}\b/gi, '[某个群]')
    .replace(/\bprivate:\d{5,15}\b/gi, '[某人]')
    .replace(/\b[1-9]\d{4,11}\b/g, '[某人]')
    .replace(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi, '[某地]')
    .replace(/\b(?:flat|apt|apartment|unit|room)\s*\d+[a-z]?\b/gi, '[某处]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function createEmotionEffectQueue({
  db,
  maxProposalsPerDay = 6,
  dedupeWindowMs = 60 * 60_000,
  submitter = null,
  now = Date.now,
} = {}) {
  if (!db) throw new Error('createEmotionEffectQueue requires an open SQLite db');

  const stmtById = db.prepare('SELECT effect_id, status FROM emotion_effects WHERE effect_id = ?');
  const stmtRecentSame = db.prepare(`
    SELECT effect_id, created_at
    FROM emotion_effects
    WHERE event_type = ? AND trigger_text = ? AND proposed_feeling = ?
    ORDER BY created_at DESC
    LIMIT 1
  `);
  const stmtCountDay = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM emotion_effects
    WHERE substr(created_at, 1, 10) = ?
  `);
  const stmtInsert = db.prepare(`
    INSERT INTO emotion_effects (
      effect_id, source, event_type, trigger_text, proposed_feeling,
      proposed_aftertaste, proposed_trend, status, created_at, delivered_at
    ) VALUES (?, 'lifesim', ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUpdateStatus = db.prepare(`
    UPDATE emotion_effects SET status = ?, delivered_at = ? WHERE effect_id = ?
  `);
  const stmtClaimForDelivery = db.prepare(`
    UPDATE emotion_effects SET status = 'delivering' WHERE effect_id = ? AND status = 'queued'
  `);
  const stmtExpireQueued = db.prepare(`
    UPDATE emotion_effects SET status = 'expired_before_delivery', delivered_at = NULL WHERE effect_id = ? AND status = 'queued'
  `);

  function propose({
    effectId = '',
    eventType,
    triggerText,
    proposedFeeling,
    proposedAftertaste = '',
    proposedTrend = 'neutral',
  } = {}) {
    const cleanFeeling = String(proposedFeeling ?? '').trim();
    if (!CORE_MOOD_FEELINGS.includes(cleanFeeling)) {
      return {
        ok: false,
        code: 'INVALID_FEELING',
        error: `proposedFeeling must be one of ${CORE_MOOD_FEELINGS.join('/')}`,
      };
    }

    const cleanEventType = scrubProposalText(eventType || 'life_event', 64);
    const cleanTrigger = scrubProposalText(triggerText, 140);
    if (!cleanTrigger) {
      return { ok: false, code: 'EMPTY_TRIGGER', error: 'triggerText cannot be empty' };
    }

    const cleanAftertaste = scrubProposalText(proposedAftertaste, 50);
    const cleanTrend = VALID_TRENDS.has(String(proposedTrend)) ? String(proposedTrend) : 'neutral';
    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const resolvedId = String(effectId || `eff_${cleanEventType}_${nowMs}_${crypto.randomBytes(2).toString('hex')}`);

    const existingId = stmtById.get(resolvedId);
    if (existingId) {
      return { ok: true, deduplicated: true, effectId: existingId.effect_id, status: existingId.status };
    }

    const recent = stmtRecentSame.get(cleanEventType, cleanTrigger, cleanFeeling);
    if (recent) {
      const recentMs = Date.parse(recent.created_at);
      if (Number.isFinite(recentMs) && nowMs - recentMs < dedupeWindowMs) {
        return { ok: true, deduplicated: true, effectId: recent.effect_id };
      }
    }

    const utcDay = nowIso.slice(0, 10);
    const dayCount = Number(stmtCountDay.get(utcDay)?.cnt ?? 0);
    if (dayCount >= maxProposalsPerDay) {
      return { ok: false, code: 'DAILY_PROPOSAL_BOUND_REACHED', dailyCount: dayCount, maxProposalsPerDay };
    }

    let status = 'queued';
    let deliveredAt = null;
    stmtInsert.run(
      resolvedId,
      cleanEventType,
      cleanTrigger,
      cleanFeeling,
      cleanAftertaste,
      cleanTrend,
      status,
      nowIso,
      deliveredAt,
    );

    if (typeof submitter === 'function') {
      try {
        const res = submitter({
          effectId: resolvedId,
          source: 'lifesim',
          eventType: cleanEventType,
          trigger: cleanTrigger,
          feeling: cleanFeeling,
          aftertaste: cleanAftertaste,
          trend: cleanTrend,
          occurredAt: nowIso,
          timestamp: nowIso,
          deliveredAt: nowIso,
        });
        if (res && typeof res.then === 'function') {
          res
            .then((resolved) => {
              try {
                if (resolved?.ok) {
                  stmtUpdateStatus.run('delivered', new Date(Number(now())).toISOString(), resolvedId);
                } else {
                  stmtUpdateStatus.run('skipped_core_unavailable', null, resolvedId);
                }
              } catch {}
            })
            .catch(() => {
              try { stmtUpdateStatus.run('skipped_core_unavailable', null, resolvedId); } catch {}
            });
        } else if (res?.ok) {
          status = 'delivered';
          deliveredAt = nowIso;
          stmtUpdateStatus.run(status, deliveredAt, resolvedId);
        } else {
          status = 'skipped_core_unavailable';
          stmtUpdateStatus.run(status, null, resolvedId);
        }
      } catch {
        status = 'skipped_core_unavailable';
        stmtUpdateStatus.run(status, null, resolvedId);
      }
    }

    return {
      ok: true,
      deduplicated: false,
      effectId: resolvedId,
      status,
      triggerText: cleanTrigger,
      proposedFeeling: cleanFeeling,
    };
  }

  function listProposals({ status = null, limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
    if (status) {
      return db
        .prepare('SELECT * FROM emotion_effects WHERE status = ? ORDER BY created_at DESC LIMIT ?')
        .all(status, safeLimit);
    }
    return db
      .prepare('SELECT * FROM emotion_effects ORDER BY created_at DESC LIMIT ?')
      .all(safeLimit);
  }

  function countPending() {
    return Number(db.prepare("SELECT COUNT(*) AS cnt FROM emotion_effects WHERE status = 'queued'").get()?.cnt ?? 0);
  }

  function drainQueuedEffects({ limit = 5, eventTypes = null, maxAgeMs = 4 * 3600000 } = {}) {
    if (typeof submitter !== 'function') {
      return { drained: 0, delivered: 0, expired: 0, skipped: 0 };
    }
    const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 5)));
    const safeMaxAgeMs = Math.max(60000, Number(maxAgeMs) || 4 * 3600000);
    const cleanTypes = Array.isArray(eventTypes)
      ? eventTypes.map((t) => String(t ?? '').trim()).filter(Boolean)
      : null;
    if (Array.isArray(eventTypes) && cleanTypes.length === 0) {
      return { drained: 0, delivered: 0, expired: 0, skipped: 0 };
    }
    const rows = cleanTypes && cleanTypes.length > 0
      ? db
          .prepare(
            `SELECT * FROM emotion_effects WHERE status = 'queued' AND event_type IN (${cleanTypes.map(() => '?').join(',')}) ORDER BY created_at ASC LIMIT ?`,
          )
          .all(...cleanTypes, safeLimit)
      : db
          .prepare("SELECT * FROM emotion_effects WHERE status = 'queued' ORDER BY created_at ASC LIMIT ?")
          .all(safeLimit);
    let delivered = 0;
    let expired = 0;
    let skipped = 0;
    for (const row of rows) {
      const nowMs = Number(now());
      const nowIso = new Date(nowMs).toISOString();
      const createdMs = Date.parse(row.created_at);
      if (!Number.isFinite(createdMs) || nowMs - createdMs >= safeMaxAgeMs) {
        const expRes = stmtExpireQueued.run(row.effect_id);
        if (expRes?.changes === 1) expired++;
        continue;
      }
      const claimRes = stmtClaimForDelivery.run(row.effect_id);
      if (claimRes?.changes !== 1) continue;
      try {
        const res = submitter({
          effectId: row.effect_id,
          source: 'lifesim',
          eventType: row.event_type,
          trigger: row.trigger_text,
          feeling: row.proposed_feeling,
          aftertaste: row.proposed_aftertaste,
          trend: row.proposed_trend,
          occurredAt: row.created_at,
          timestamp: row.created_at,
          deliveredAt: nowIso,
        });
        if (res && typeof res.then === 'function') {
          res
            .then((resolved) => {
              try {
                if (resolved?.ok) {
                  stmtUpdateStatus.run('delivered', new Date(Number(now())).toISOString(), row.effect_id);
                } else if (resolved?.expired) {
                  stmtUpdateStatus.run('expired_before_delivery', null, row.effect_id);
                } else if (!resolved?.retryable) {
                  stmtUpdateStatus.run('skipped_core_unavailable', null, row.effect_id);
                } else {
                  stmtUpdateStatus.run('queued', null, row.effect_id);
                }
              } catch {}
            })
            .catch(() => {
              try { stmtUpdateStatus.run('queued', null, row.effect_id); } catch {}
            });
        } else if (res?.ok) {
          stmtUpdateStatus.run('delivered', nowIso, row.effect_id);
          delivered++;
        } else if (res?.expired) {
          stmtUpdateStatus.run('expired_before_delivery', null, row.effect_id);
          expired++;
        } else if (!res?.retryable) {
          stmtUpdateStatus.run('skipped_core_unavailable', null, row.effect_id);
          skipped++;
        } else {
          stmtUpdateStatus.run('queued', null, row.effect_id);
        }
      } catch {
        try { stmtUpdateStatus.run('queued', null, row.effect_id); } catch {}
      }
    }
    return { drained: rows.length, delivered, expired, skipped };
  }

  return {
    propose,
    listProposals,
    countPending,
    drainQueuedEffects,
  };
}
