import { readWorldState } from '../world/state-source.mjs';
import crypto from 'node:crypto';
import { HOME_PUBLIC_AREA_LABEL, assertNoResidentialLeak } from '../security/privacy-guard.mjs';

export const EVENT_SHARING_POLICY = Object.freeze({
  never: [
    'browse_phone',
    'eat',
    'drink',
    'sleep',
    'wake_up',
    'rest',
    'lie_down',
    'daydream',
    'freshen_up',
    'clean',
    'organize',
    'work_at_computer',
    'gaming',
    'virtual_purchase',
    'room_decorated',
    'room_object_moved',
    'room_object_removed',
    'room_object_replaced',
    'home_config_restored',
    'activity_triggered',
    'activity_completed',
    'dream_sleep_synced',
    'real_payment_blocked',
  ],
  optional: [
    'cook',
    'outing_completed',
    'interesting_discovery',
    'significant_emotional_event',
    'photo_captured',
  ],
  adminAlert: ['critical_system_error'],
});

const MEANINGFUL_SUMMARY_EVENT_TYPES = new Set([
  'outing_completed',
  'room_decorated',
  'room_object_replaced',
  'home_config_restored',
  'virtual_purchase',
  'photo_captured',
  'interesting_discovery',
  'significant_emotional_event',
  'outing_interrupted_restart',
  'real_payment_blocked',
  'critical_system_error',
]);

/**
 * Evaluate whether a LifeSim event should be queued for sharing per §12 policy.
 */
export function evaluateEventShareability({
  eventType,
  socialWillingness = 0.5,
  focusActive = false,
  recentOptionalCountInWindow = 0,
  dailyOptionalCount = 0,
  maxPerDay = 3,
} = {}) {
  if (EVENT_SHARING_POLICY.adminAlert.includes(eventType)) {
    return {
      share: true,
      priority: 'admin_alert',
      reason: 'critical_system_error',
    };
  }
  if (!EVENT_SHARING_POLICY.optional.includes(eventType)) {
    return {
      share: false,
      priority: 'none',
      reason: 'ordinary_activity_internal_only',
    };
  }
  if (focusActive === true) {
    return {
      share: false,
      priority: 'none',
      reason: 'suppressed_focus_mode',
    };
  }
  if (Number(recentOptionalCountInWindow) >= 1) {
    return {
      share: false,
      priority: 'none',
      reason: 'rate_limited_window',
    };
  }
  if (Number(dailyOptionalCount) >= Number(maxPerDay)) {
    return {
      share: false,
      priority: 'none',
      reason: 'rate_limited_daily',
    };
  }
  if (Number(socialWillingness) < 0.35) {
    return {
      share: false,
      priority: 'none',
      reason: 'low_social_willingness',
    };
  }
  return {
    share: true,
    priority: 'optional',
    reason: 'selected_by_policy',
  };
}

/**
 * Stage 6 Sharing Policy & Optional Daily Summary Engine (zero background LLM calls).
 */
export function createSharingJournalEngine({
  db,
  timeZone = 'Europe/London',
  now = Date.now,
} = {}) {
  if (!db) {
    throw new Error('createSharingJournalEngine requires an open SQLite db');
  }

  let savepointSeq = 0;

  function withSavepoint(fn) {
    savepointSeq += 1;
    const spName = `sp_share_${savepointSeq}`;
    db.exec(`SAVEPOINT ${spName}`);
    try {
      const res = fn();
      db.exec(`RELEASE SAVEPOINT ${spName}`);
      return res;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
      } catch {}
      throw err;
    }
  }

  function formatLocalDate(ms) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ms));
  }

  const publicFacts = Object.freeze({
    outing_completed: '我刚散了一会儿步，已经回来了。',
    weather_refreshed: '刚看了一眼天气。',
  });
  const lifeDayFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const lifeHourFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', hour: 'numeric', hourCycle: 'h23',
  });

  function lifeSharingHours(ms) {
    const hour = Number(lifeHourFormatter.format(ms));
    return hour >= 9 && hour < 22;
  }

  function listPublicLifeCandidates({ nowMs = Number(now()) } = {}) {
    return db.prepare(`
      SELECT event_id, event_type, occurred_at FROM life_events
      WHERE event_type IN ('outing_completed','weather_refreshed') AND occurred_at>? AND occurred_at<=?
      ORDER BY occurred_at DESC LIMIT 10
    `).all(new Date(nowMs - 120 * 60_000).toISOString(), new Date(nowMs).toISOString()).map(row => ({
      eventId: row.event_id, eventType: row.event_type, occurredAt: row.occurred_at,
      source: row.event_type === 'outing_completed' ? 'lifesim_simulated' : 'external_weather_observation',
      text: publicFacts[row.event_type],
    }));
  }

  function permittedLifeTarget(targetKey, validateTarget, nowMs) {
    if (!/^(private|group):[1-9]\d*$/.test(targetKey) || typeof validateTarget !== 'function') return false;
    const policy = validateTarget(targetKey, nowMs);
    if (policy?.allowed !== true || policy.busy === true) return false;
    if (targetKey.startsWith('group:')) {
      return policy.atOnly === false && policy.related === true
        && Number.isFinite(policy.lastRelevantAt) && nowMs >= policy.lastRelevantAt
        && nowMs - policy.lastRelevantAt <= 15 * 60_000;
    }
    return policy.kind === 'owner' || policy.kind === 'allowed_friend';
  }

  function reserveLifeShare({ intent, targets = [], validateTarget, mode = 'off' } = {}) {
    if (mode !== 'live' || intent?.action !== 'share') return { queued: false, reason: 'not_requested' };
    const target = targets.find(item => item.id === intent.candidateId);
    const nowMs = Number(now());
    if (!target || !lifeSharingHours(nowMs) || !permittedLifeTarget(target.key, validateTarget, nowMs)) {
      return { queued: false, reason: 'target_or_time_denied' };
    }
    const event = listPublicLifeCandidates({ nowMs }).find(candidate => candidate.eventId === intent.eventId);
    if (!event) return { queued: false, reason: 'event_unavailable' };
    const nowIso = new Date(nowMs).toISOString();
    return withSavepoint(() => {
      // Obtain the write lock before checking reservations, including on a second SQLite connection.
      db.prepare(`
        UPDATE share_queue SET status='expired', reason='delivery_expired'
        WHERE channel='life-social' AND status='pending' AND expires_at<=?
      `).run(nowIso);
      const shareId = `life-share:${event.eventId}`;
      if (db.prepare('SELECT 1 FROM share_queue WHERE share_id=?').get(shareId)) {
        return { queued: false, reason: 'event_already_reserved' };
      }
      const recent = db.prepare(`
        SELECT COALESCE(dispatched_at, attempted_at, created_at) AS counted_at,
          json_extract(payload_json,'$.targetKey') AS target_key FROM share_queue
        WHERE channel='life-social' AND status IN ('pending','sending','dispatched','unknown')
          AND COALESCE(dispatched_at, attempted_at, created_at)>=?
      `).all(new Date(nowMs - 26 * 60 * 60_000).toISOString());
      const today = lifeDayFormatter.format(nowMs);
      const usedToday = recent.filter(item => lifeDayFormatter.format(Date.parse(item.counted_at)) === today);
      if (usedToday.length >= 4) return { queued: false, reason: 'global_daily_limit' };
      for (const item of recent) {
        const gap = nowMs - Date.parse(item.counted_at);
        if (gap < (item.target_key === target.key ? 180 : 120) * 60_000) {
          return { queued: false, reason: 'cooldown' };
        }
      }
      const expiresAt = new Date(Date.parse(event.occurredAt) + 120 * 60_000).toISOString();
      db.prepare(`
        INSERT INTO share_queue (share_id,event_id,channel,event_type,payload_json,created_at,expires_at)
        VALUES (?,?,'life-social',?,?,?,?)
      `).run(shareId, event.eventId, event.eventType, JSON.stringify({ targetKey: target.key }), nowIso, expiresAt);
      return { queued: true, shareId };
    });
  }

  function dispatchLifeShares({ mode = 'off', validateTarget, qqDispatcher, qqAvailable = false } = {}) {
    if (mode !== 'live' || typeof qqDispatcher !== 'function') return { ok: true, dispatched: 0, disabled: true };
    return dispatchPendingShares({
      channel: 'life-social', qqAvailable, requireMessageId: true,
      qqDispatcher(item) {
        function canDeliver() {
          const nowMs = Number(now());
          return lifeSharingHours(nowMs) && permittedLifeTarget(item.payload.targetKey, validateTarget, nowMs)
            && lifeDayFormatter.format(nowMs) === lifeDayFormatter.format(Date.parse(item.createdAt))
            && Date.parse(item.expiresAt) > nowMs && Object.hasOwn(publicFacts, item.eventType);
        }
        if (!canDeliver()) return { ok: false, suppressed: true };
        return qqDispatcher({ target: item.payload.targetKey, text: publicFacts[item.eventType], eventId: item.eventId, canDeliver });
      },
    });
  }

  function considerEventForSharing({
    eventId = '',
    eventType,
    payload = {},
    socialWillingness = 0.5,
    focusActive = false,
    channel = 'qq',
    windowHours = 4,
    maxPerDay = 3,
  } = {}) {
    assertNoResidentialLeak(JSON.stringify(payload), 'sharing.payload');

    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const resolvedEventId =
      String(eventId || '').trim() ||
      `evt_${eventType || 'unknown'}_${nowMs}_${crypto.randomBytes(2).toString('hex')}`;
    const safeChannel = String(channel || 'qq').trim() || 'qq';

    return withSavepoint(() => {
      const directExisting = db
        .prepare('SELECT share_id, status FROM share_queue WHERE event_id = ? LIMIT 1')
        .get(resolvedEventId);
      if (directExisting) {
        return {
          ok: true,
          deduplicated: true,
          share: false,
          queued: false,
          shareId: directExisting.share_id,
          status: directExisting.status,
        };
      }

      const pendingOptional = db
        .prepare(`
          SELECT share_id, payload_json
          FROM share_queue
          WHERE channel = ? AND priority = 'optional' AND status = 'pending'
          ORDER BY created_at DESC
          LIMIT 5
        `)
        .all(safeChannel);

      for (const row of pendingOptional) {
        try {
          const parsed = JSON.parse(row.payload_json || '{}');
          if (
            Array.isArray(parsed.aggregatedEventIds) &&
            parsed.aggregatedEventIds.includes(resolvedEventId)
          ) {
            return {
              ok: true,
              deduplicated: true,
              aggregated: true,
              share: false,
              queued: false,
              shareId: row.share_id,
            };
          }
        } catch {}
      }

      const isAdminAlert = EVENT_SHARING_POLICY.adminAlert.includes(eventType);

      if (!isAdminAlert) {
        if (!EVENT_SHARING_POLICY.optional.includes(eventType)) {
          return {
            ok: true,
            share: false,
            queued: false,
            priority: 'none',
            reason: 'ordinary_activity_internal_only',
          };
        }
        if (focusActive === true) {
          return {
            ok: true,
            share: false,
            queued: false,
            priority: 'none',
            reason: 'suppressed_focus_mode',
          };
        }
        if (Number(socialWillingness) < 0.35) {
          return {
            ok: true,
            share: false,
            queued: false,
            priority: 'none',
            reason: 'low_social_willingness',
          };
        }

        // Aggregate multiple optional events queued before dispatch into a single digest message.
        if (pendingOptional.length > 0) {
          const target = pendingOptional[0];
          let existingPayload = {};
          try {
            existingPayload = JSON.parse(target.payload_json || '{}');
          } catch {}
          const aggregatedEvents = Array.isArray(existingPayload.aggregatedEvents)
            ? [...existingPayload.aggregatedEvents]
            : [
                {
                  eventId: existingPayload.primaryEventId || null,
                  eventType: existingPayload.primaryEventType || 'optional',
                  payload: existingPayload.data ?? existingPayload,
                  recordedAt: existingPayload.recordedAt || nowIso,
                },
              ];
          aggregatedEvents.push({
            eventId: resolvedEventId,
            eventType,
            payload,
            recordedAt: nowIso,
          });
          const aggregatedIds = Array.isArray(existingPayload.aggregatedEventIds)
            ? [...existingPayload.aggregatedEventIds, resolvedEventId]
            : [existingPayload.primaryEventId, resolvedEventId].filter(Boolean);

          const updatedPayload = {
            areaLabel: HOME_PUBLIC_AREA_LABEL,
            aggregated: true,
            primaryEventId: existingPayload.primaryEventId || resolvedEventId,
            primaryEventType: existingPayload.primaryEventType || eventType,
            aggregatedEventIds: aggregatedIds,
            aggregatedEvents,
            recordedAt: existingPayload.recordedAt || nowIso,
            updatedAt: nowIso,
          };
          assertNoResidentialLeak(JSON.stringify(updatedPayload), 'sharing.aggregatedPayload');

          db.prepare('UPDATE share_queue SET payload_json = ? WHERE share_id = ?').run(
            JSON.stringify(updatedPayload),
            target.share_id,
          );

          return {
            ok: true,
            share: true,
            queued: true,
            aggregated: true,
            shareId: target.share_id,
            priority: 'optional',
            reason: 'aggregated_into_pending_share',
          };
        }

        const windowStartIso = new Date(nowMs - Math.max(1, Number(windowHours)) * 3600_000).toISOString();
        const recentWindowCount = Number(
          db
            .prepare(`
              SELECT COUNT(*) AS cnt FROM share_queue
              WHERE channel = ? AND priority = 'optional' AND status = 'dispatched'
                AND dispatched_at >= ?
            `)
            .get(safeChannel, windowStartIso)?.cnt ?? 0,
        );

        const todayLocal = formatLocalDate(nowMs);
        const recentCandidateRows = db
          .prepare(`
            SELECT created_at FROM share_queue
            WHERE channel = ? AND priority = 'optional' AND created_at >= ?
          `)
          .all(safeChannel, new Date(nowMs - 36 * 3600_000).toISOString());
        const dailyOptionalCount = recentCandidateRows.filter(
          (r) => formatLocalDate(Date.parse(r.created_at)) === todayLocal,
        ).length;

        const decision = evaluateEventShareability({
          eventType,
          socialWillingness,
          focusActive,
          recentOptionalCountInWindow: recentWindowCount,
          dailyOptionalCount,
          maxPerDay,
        });
        if (!decision.share) {
          return {
            ok: true,
            share: false,
            queued: false,
            priority: decision.priority,
            reason: decision.reason,
          };
        }
      }

      const priority = isAdminAlert ? 'admin_alert' : 'optional';
      const reason = isAdminAlert ? 'critical_system_error' : 'selected_by_policy';
      const shareId = `shr_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;
      const storedPayload = {
        areaLabel: HOME_PUBLIC_AREA_LABEL,
        primaryEventId: resolvedEventId,
        primaryEventType: eventType,
        aggregated: false,
        aggregatedEventIds: [resolvedEventId],
        data: payload,
        recordedAt: nowIso,
      };
      assertNoResidentialLeak(JSON.stringify(storedPayload), 'sharing.storedPayload');

      db.prepare(`
        INSERT INTO share_queue (
          share_id, event_id, channel, event_type, priority, payload_json, status, reason, created_at, dispatched_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)
      `).run(
        shareId,
        resolvedEventId,
        safeChannel,
        String(eventType || 'unknown'),
        priority,
        JSON.stringify(storedPayload),
        reason,
        nowIso,
      );

      return {
        ok: true,
        deduplicated: false,
        aggregated: false,
        share: true,
        queued: true,
        shareId,
        priority,
        reason,
      };
    });
  }

  function listPendingShares({ channel = 'qq', limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
    const rows = db
      .prepare(`
        SELECT share_id, event_id, channel, event_type, priority, payload_json, status, reason, created_at,
               attempted_at, attempt_count, expires_at
        FROM share_queue
        WHERE channel = ? AND status = 'pending'
        ORDER BY CASE WHEN priority = 'admin_alert' THEN 0 ELSE 1 END, created_at ASC
        LIMIT ?
      `)
      .all(String(channel || 'qq'), safeLimit);
    return rows.map((r) => ({
      shareId: r.share_id,
      eventId: r.event_id,
      channel: r.channel,
      eventType: r.event_type,
      priority: r.priority,
      payload: JSON.parse(r.payload_json || '{}'),
      status: r.status,
      reason: r.reason,
      createdAt: r.created_at,
      attemptedAt: r.attempted_at,
      attemptCount: r.attempt_count,
      expiresAt: r.expires_at,
    }));
  }

  async function dispatchPendingShares({
    qqDispatcher = null,
    qqAvailable = false,
    channel = 'qq',
    requireMessageId = false,
  } = {}) {
    const currentMs = Number(now());
    const currentIso = new Date(currentMs).toISOString();
    db.prepare(`
      UPDATE share_queue SET status='unknown', reason='claim_confirmation_lost'
      WHERE channel=? AND status='sending' AND attempted_at<=?
    `).run(channel, new Date(currentMs - 120_000).toISOString());
    db.prepare(`
      UPDATE share_queue SET status='expired', reason='delivery_expired'
      WHERE channel=? AND status='pending' AND expires_at<=?
    `).run(channel, currentIso);
    const pending = listPendingShares({ channel, limit: 100 });
    if (!qqAvailable || typeof qqDispatcher !== 'function') {
      return {
        ok: true,
        qqAvailable: false,
        dispatched: 0,
        failed: 0,
        deferred: pending.length,
      };
    }

    let dispatched = 0;
    let failed = 0;
    let unknown = 0;
    let deferred = 0;
    const claim = db.prepare(`
      UPDATE share_queue SET status='sending', attempted_at=?, attempt_count=attempt_count+1
      WHERE share_id=? AND attempt_count=? AND status='pending' AND (expires_at IS NULL OR expires_at>?)
    `);
    const finish = db.prepare(`
      UPDATE share_queue SET status=?, reason=?, dispatched_at=?, transport_message_id=?
      WHERE share_id=? AND status='sending'
    `);
    for (const item of pending) {
      const dispatchMs = Number(now());
      if (item.attemptedAt && dispatchMs - Date.parse(item.attemptedAt) < 15_000 * item.attemptCount) {
        deferred++;
        continue;
      }
      const dispatchIso = new Date(dispatchMs).toISOString();
      if (!claim.run(dispatchIso, item.shareId, item.attemptCount, dispatchIso).changes) continue;
      let result;
      try {
        result = await qqDispatcher(item);
      } catch {
        result = null;
      }
      const messageId = result?.messageId;
      const hasReceipt = (typeof messageId === 'string' && messageId.trim())
        || Number.isSafeInteger(messageId);
      if (result?.ok === true && (!requireMessageId || hasReceipt)) {
        const acceptedAt = new Date(Number(now())).toISOString();
        dispatched += Number(finish.run('dispatched', '', acceptedAt, hasReceipt ? String(messageId) : null, item.shareId).changes);
      } else if (result?.ok === false && result.accepted !== 'unknown') {
        const retry = result.accepted === false && result.retryable === true && item.attemptCount < 2;
        const status = result.suppressed === true ? 'suppressed' : retry ? 'pending' : 'failed';
        const changed = Number(finish.run(status, 'dispatcher_rejected', null, null, item.shareId).changes);
        if (status === 'pending') deferred += changed;
        else failed += changed;
      } else {
        unknown += Number(finish.run('unknown', 'confirmation_missing', null, null, item.shareId).changes);
      }
    }

    return {
      ok: true,
      qqAvailable: true,
      dispatched,
      failed,
      deferred,
      unknown,
    };
  }

  function dispatchOwnerReports({ resolveOwnerTarget, qqDispatcher, qqAvailable = false, worldAuthorityEnabled = false } = {}) {
    if (typeof resolveOwnerTarget !== 'function' || typeof qqDispatcher !== 'function') {
      return { ok: false, code: 'OWNER_REPORT_TRANSPORT_REQUIRED', hint: 'Attach the existing authorized owner transport' };
    }
    return dispatchPendingShares({
      channel: 'life-owner', qqAvailable, requireMessageId: true,
      qqDispatcher(item) {
        const owner = resolveOwnerTarget();
        if (owner?.allowed !== true || !/^private:[1-9]\d*$/.test(owner.key)) {
          return { ok: false, suppressed: true };
        }
        function canDeliver() {
          const currentOwner = resolveOwnerTarget();
          if (currentOwner?.allowed !== true || currentOwner.key !== owner.key
            || Date.parse(item.expiresAt) <= Number(now())) return false;
          if (worldAuthorityEnabled) {
            const world = readWorldState(db);
            if (!world.localPosition || world.positionUncertain) return false;
          }
          const state = db.prepare('SELECT current_zone, active_outing_json, position_uncertain FROM life_state WHERE id=1').get();
          if (!state || state.position_uncertain) return false;
          const active = JSON.parse(state.active_outing_json);
          if (item.eventType === 'departure') {
            return active?.outingId === item.payload.outingId && active.status === 'pre_departure';
          }
          const latest = db.prepare('SELECT outing_id, status FROM outing_sessions ORDER BY rowid DESC LIMIT 1').get();
          return !active && state.current_zone !== 'outdoor' && latest?.outing_id === item.payload.outingId
            && ((item.eventType === 'home' && latest.status === 'completed')
              || (item.eventType === 'cancelled' && latest.status === 'cancelled'));
        }
        if (!canDeliver()) return { ok: false, suppressed: true };
        const texts = {
          departure: '我准备出门走一圈，晚点回来。',
          home: '我散步回来了，已经到家啦。',
          cancelled: '刚才那一趟先不去了，我还在家。',
        };
        return qqDispatcher({ target: owner.key, text: texts[item.eventType], outingId: item.payload.outingId,
          kind: item.eventType, canDeliver });
      },
    });
  }

  function generateDailySummary({ localDate = null, force = false } = {}) {
    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const targetDate = String(localDate || '').trim() || formatLocalDate(nowMs);

    const anchorMs = Date.parse(`${targetDate}T12:00:00Z`);
    const minUtcIso = new Date((Number.isFinite(anchorMs) ? anchorMs : nowMs) - 36 * 3600_000).toISOString();
    const maxUtcIso = new Date((Number.isFinite(anchorMs) ? anchorMs : nowMs) + 36 * 3600_000).toISOString();

    const candidateEvents = db
      .prepare(`
        SELECT event_id, event_type, zone_id, activity_id, payload_json, shareable, occurred_at
        FROM life_events
        WHERE occurred_at >= ? AND occurred_at <= ?
        ORDER BY occurred_at ASC
      `)
      .all(minUtcIso, maxUtcIso);

    const dayEvents = candidateEvents.filter(
      (ev) => formatLocalDate(Date.parse(ev.occurred_at)) === targetDate,
    );
    const meaningfulEvents = dayEvents.filter((ev) => MEANINGFUL_SUMMARY_EVENT_TYPES.has(ev.event_type));

    const candidateActivities = db
      .prepare(`
        SELECT activity_id, zone_id, started_at, ended_at, duration_minutes, completion_status
        FROM activity_history
        WHERE ended_at >= ? AND ended_at <= ?
        ORDER BY ended_at ASC
      `)
      .all(minUtcIso, maxUtcIso);
    const dayActivities = candidateActivities.filter(
      (a) => formatLocalDate(Date.parse(a.ended_at)) === targetDate,
    );

    if (meaningfulEvents.length === 0 && !force) {
      return {
        ok: true,
        generated: false,
        reason: 'no_meaningful_events',
        localDate: targetDate,
        totalEventCount: dayEvents.length,
        meaningfulCount: 0,
      };
    }

    const highlights = meaningfulEvents.map((ev) => {
      let parsed = {};
      try {
        parsed = JSON.parse(ev.payload_json || '{}');
      } catch {}
      return {
        eventId: ev.event_id,
        eventType: ev.event_type,
        zoneId: ev.zone_id || null,
        activityId: ev.activity_id || null,
        occurredAt: ev.occurred_at,
        summaryNote:
          parsed.destinationName ||
          parsed.label ||
          parsed.itemId ||
          ev.event_type,
      };
    });

    const uniqueZones = [...new Set(dayActivities.map((a) => a.zone_id).filter(Boolean))];
    const summary = {
      summaryDate: targetDate,
      timeZone,
      areaLabel: HOME_PUBLIC_AREA_LABEL,
      generatedBy: 'rules',
      llmCalls: 0,
      totalEventCount: dayEvents.length,
      meaningfulCount: meaningfulEvents.length,
      completedActivitiesCount: dayActivities.length,
      visitedZones: uniqueZones,
      highlights,
      generatedAt: nowIso,
    };
    assertNoResidentialLeak(JSON.stringify(summary), 'dailySummary');

    withSavepoint(() => {
      db.prepare(`
        INSERT INTO daily_summaries (
          summary_date, summary_json, event_count, meaningful_count, generated_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'rules', ?, ?)
        ON CONFLICT (summary_date) DO UPDATE SET
          summary_json = excluded.summary_json,
          event_count = excluded.event_count,
          meaningful_count = excluded.meaningful_count,
          generated_by = 'rules',
          updated_at = excluded.updated_at
      `).run(
        targetDate,
        JSON.stringify(summary),
        dayEvents.length,
        meaningfulEvents.length,
        nowIso,
        nowIso,
      );
    });

    return {
      ok: true,
      generated: true,
      localDate: targetDate,
      summary,
    };
  }

  function getDailySummary(localDate) {
    const row = db
      .prepare('SELECT summary_date, summary_json, event_count, meaningful_count, generated_by, created_at, updated_at FROM daily_summaries WHERE summary_date = ?')
      .get(String(localDate || ''));
    if (!row) return null;
    return {
      summaryDate: row.summary_date,
      ...JSON.parse(row.summary_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function listDailySummaries({ limit = 14 } = {}) {
    const safeLimit = Math.max(1, Math.min(90, Math.floor(Number(limit) || 14)));
    const rows = db
      .prepare('SELECT summary_date, summary_json, created_at, updated_at FROM daily_summaries ORDER BY summary_date DESC LIMIT ?')
      .all(safeLimit);
    return rows.map((r) => ({
      summaryDate: r.summary_date,
      ...JSON.parse(r.summary_json),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  return {
    listPublicLifeCandidates,
    reserveLifeShare,
    dispatchLifeShares,
    dispatchOwnerReports,
    considerEventForSharing,
    listPendingShares,
    dispatchPendingShares,
    generateDailySummary,
    getDailySummary,
    listDailySummaries,
  };
}
