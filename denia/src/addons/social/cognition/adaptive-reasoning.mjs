export const REASONING_LEVELS = Object.freeze(['low', 'high', 'max']);

export function selectAdaptiveReasoning({
  enabled = false,
  scene = 'daily',
  pragmatics = null,
  defaultEffort = 'max',
  minConfidence = 0.65,
} = {}) {
  const fallback = REASONING_LEVELS.includes(defaultEffort) ? defaultEffort : 'max';
  if (!enabled) {
    return {
      enabled: false,
      selectedEffort: fallback,
      reason: 'adaptive_reasoning_disabled',
      fallbackUsed: true,
    };
  }

  const normalizedScene = String(scene || 'daily').trim().toLowerCase();
  // Learning, dev, serious always keep max/high
  if (normalizedScene === 'dev' || normalizedScene === 'learning' || normalizedScene === 'serious') {
    return {
      enabled: true,
      selectedEffort: 'max',
      reason: `scene_${normalizedScene}_requires_max`,
      fallbackUsed: false,
    };
  }

  const labels = pragmatics?.labels || [];
  const top = labels[0] || null;
  const uncertain = Boolean(pragmatics?.uncertain) || !top || top.confidence < minConfidence;

  if (uncertain) {
    return {
      enabled: true,
      selectedEffort: fallback,
      reason: 'uncertain_pragmatics_fallback',
      fallbackUsed: true,
    };
  }

  const has = (name) => labels.some((l) => l.label === name && l.confidence >= minConfidence);

  if (has('explicit_help_request') || has('implicit_help_request') || has('seeking_support') || has('serious_statement')) {
    return {
      enabled: true,
      selectedEffort: 'high',
      reason: 'help_or_serious_intent',
      fallbackUsed: false,
    };
  }

  if (has('emotional_venting') || has('self_deprecation')) {
    return {
      enabled: true,
      selectedEffort: 'high',
      reason: 'emotional_or_self_deprecation',
      fallbackUsed: false,
    };
  }

  if (has('casual_sharing') || has('banter') || has('joking')) {
    return {
      enabled: true,
      selectedEffort: 'low',
      reason: `lightweight_intent_${top.label}`,
      fallbackUsed: false,
    };
  }

  return {
    enabled: true,
    selectedEffort: fallback,
    reason: 'default_fallback',
    fallbackUsed: true,
  };
}
