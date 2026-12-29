import { randomUUID } from 'node:crypto';

const actions = new Set(['stay_home', 'defer', 'existing_action', 'start_outing']);
const types = new Set(['park', 'cafe', 'book_store', 'bakery']);

// The caller is a host scheduler. Only the activity intent comes from the model.
export async function applyActivityDecision({
  db, controller, window, modelId, intent, destinations = [], mode = 'off', executionEnabled = false,
  now = Date.now,
} = {}) {
  if (mode !== 'shadow' && mode !== 'live') return { accepted: false, reason: 'disabled' };
  if (window?.kind !== 'scheduled_autonomous' || window.parentTaskId != null || window.causalUserMessageId != null
    || !window.id || !modelId || !Number.isFinite(window.expiresAt) || Number(now()) >= window.expiresAt) {
    return { accepted: false, reason: 'window_invalid' };
  }
  const decisionId = randomUUID();
  const recognized = actions.has(intent?.action);
  const action = recognized ? intent.action : 'invalid';
  const destination = action === 'start_outing' ? destinations.find(item => item.id === intent.candidateId) : null;
  const placeAllowed = !intent?.candidateId || (typeof destination?.placeId === 'string' && destination.placeId.length > 0);
  const valid = recognized && (action !== 'start_outing' || (types.has(intent.destinationType) && placeAllowed));
  const canExecute = mode === 'live' && executionEnabled && valid && action === 'start_outing';
  const initial = !valid ? 'invalid_intent' : canExecute ? 'claimed' : mode === 'shadow' ? 'shadow' : 'no_action';
  const claim = db.prepare(`
    INSERT INTO autonomous_decisions (decision_id,window_id,model_id,trigger_kind,action,created_at,outcome)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(window_id) DO NOTHING
  `).run(decisionId, window.id, String(modelId), window.kind, action, new Date(Number(now())).toISOString(), initial);
  if (!claim.changes) return { accepted: false, reason: 'window_already_processed' };
  if (!canExecute) return { accepted: valid, decisionId, reason: initial };
  try {
    const result = await controller.planAndStartOuting({
      preferredTypes: [intent.destinationType], placeId: destination?.placeId,
      origin: 'autonomous', decisionId, notAfterMs: window.expiresAt,
    });
    const reason = result.ok ? 'outing_created' : result.code || 'blocked';
    db.prepare('UPDATE autonomous_decisions SET outcome=?, outing_id=? WHERE decision_id=?')
      .run(reason, result.outingId ?? null, decisionId);
    return { accepted: result.ok, decisionId, outingId: result.outingId, reason };
  } catch {
    // Fail closed. A previously claimed window is never retried automatically after an ambiguous outcome.
    db.prepare("UPDATE autonomous_decisions SET outcome='execution_unconfirmed' WHERE decision_id=? AND outcome='claimed'")
      .run(decisionId);
    return { accepted: false, decisionId, reason: 'execution_unconfirmed' };
  }
}
