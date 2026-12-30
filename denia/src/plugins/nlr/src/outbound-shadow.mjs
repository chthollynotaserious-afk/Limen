/**
 * NLR Outbound Shadow Coordinator (V1 Stage 4).
 * Evaluates Level 0 (pass-through), Level 1 (context-safe deterministic lead-in trim),
 * and Level 2 (reserved A-V4 hook, disabled in V1) in strict shadow mode.
 * Never alters the actual outbound message; never modifies guard.mjs question protection.
 */

import { guard } from './guard.mjs';
import { hanCount } from './detector.mjs';

const LEAD_FILLERS = [
  { id: 'lead_honestly', re: /^(?:先说实话|老实说|说实话)[，,：:\s]+/ },
  { id: 'lead_remind', re: /^(?:提醒一句|温馨提示|顺便提醒一句)[，,：:\s]+/ },
];

/**
 * Evaluate an outbound candidate reply in shadow mode.
 * @param {string} rawText
 * @param {{ enabled?: boolean, scene?: string, recentReplies?: string[], level2Hook?: Function }} opts
 */
export async function evaluateOutboundShadow(rawText, opts = {}) {
  const t0 = Date.now();
  const original = String(rawText ?? '');
  if (opts.enabled !== true) {
    return {
      enabled: false,
      level: 0,
      originalText: original,
      shadowText: original,
      finalOutput: original,
      changed: false,
      reason: 'outbound_shadow_disabled',
      semanticPreserved: true,
      latencyMs: Date.now() - t0,
    };
  }

  const scene = opts.scene || 'daily';
  // Protect serious/dev/learning/short/list outputs at Level 0
  if (
    !original.trim()
    || scene === 'dev'
    || scene === 'learning'
    || scene === 'serious'
    || original.length > 220
    || /^\s*(?:[-*•]|\d+[.)、]|#{1,6})\s/m.test(original)
  ) {
    return {
      enabled: true,
      level: 0,
      originalText: original,
      shadowText: original,
      finalOutput: original,
      changed: false,
      reason: 'level0_protected_or_serious',
      semanticPreserved: true,
      latencyMs: Date.now() - t0,
    };
  }

  // Level 1: deterministic context-safe lead-in trim
  for (const rule of LEAD_FILLERS) {
    const m = rule.re.exec(original);
    if (m) {
      const candidate = original.slice(m[0].length).trim();
      // Preserve personality if remaining text is too short or loses semantic/polarity invariants
      if (hanCount(candidate) >= 8) {
        const syntheticDet = { score: 1, hits: [{ id: rule.id, start: 0, end: m[0].length, weight: 1 }] };
        const g = guard(original, candidate, { det: syntheticDet, ctx: { scene }, kind: 'rule' });
        if (g.pass) {
          return {
            enabled: true,
            level: 1,
            originalText: original,
            shadowText: candidate,
            finalOutput: original, // Shadow mode: always send original
            changed: true,
            reason: `level1_trim:${rule.id}`,
            semanticPreserved: true,
            latencyMs: Date.now() - t0,
          };
        }
      }
    }
  }

  // Level 2: reserved offline/future hook (requires an injected function)
  if (typeof opts.level2Hook === 'function') {
    try {
      const cand = await opts.level2Hook(original, { scene });
      if (cand && cand !== original) {
        const g = guard(original, cand, { ctx: { scene }, kind: 'model' });
        if (g.pass) {
          return {
            enabled: true,
            level: 2,
            originalText: original,
            shadowText: cand,
            finalOutput: original,
            changed: true,
            reason: 'level2_hook_pass',
            semanticPreserved: true,
            latencyMs: Date.now() - t0,
          };
        }
      }
    } catch {
      // Fallback to original
    }
  }

  return {
    enabled: true,
    level: 0,
    originalText: original,
    shadowText: original,
    finalOutput: original,
    changed: false,
    reason: 'level0_natural_passthrough',
    semanticPreserved: true,
    latencyMs: Date.now() - t0,
  };
}
