const INELIGIBLE_ACTIVITIES = new Set(['sleep', 'wake_up', 'freshen_up', 'clean']);

/**
 * Deterministic rule-based autonomous photography evaluation (§28, §29).
 * Reads Core emotional context read-only without mutating Core state. Zero LLM calls.
 */
export function evaluatePhotographyDecision({
  activityId = 'rest',
  locationId = 'home_fixture_studio',
  locationScope = 'private_residential',
  locationCategory = 'home_studio',
  emotionContext = null,
  weatherContext = null,
  isNewLocation = false,
  hasRecentDecoration = false,
  recentPhotos = [],
  sceneHash = '',
  nowMs = Date.now(),
  minCooldownMinutes = 90,
  maxPerDay = 3,
} = {}) {
  const act = String(activityId || 'rest');
  if (INELIGIBLE_ACTIVITIES.has(act)) {
    return {
      shouldPhotograph: false,
      score: 0,
      reason: 'activity_not_eligible',
      suggestedComposition: 'half_body_selfie',
      suggestedRenderingMode: 'contextual_scene',
      sceneHash,
    };
  }

  const history = Array.isArray(recentPhotos) ? recentPhotos : [];
  const oneDayAgoMs = nowMs - 24 * 3600_000;
  const cooldownMs = Math.max(1, Number(minCooldownMinutes)) * 60_000;

  if (sceneHash) {
    const dup = history.find((p) => {
      const t = Date.parse(p?.createdAt || p?.created_at || '');
      return p?.sceneHash === sceneHash && (!Number.isFinite(t) || t >= oneDayAgoMs);
    });
    if (dup) {
      return {
        shouldPhotograph: false,
        score: 0,
        reason: 'duplicate_scene_suppressed',
        suggestedComposition: 'half_body_selfie',
        suggestedRenderingMode: locationScope === 'private_residential' ? 'contextual_scene' : 'location_inspired',
        sceneHash,
      };
    }
  }

  let photosToday = 0;
  let lastPhotoMs = -Infinity;
  for (const p of history) {
    const t = Date.parse(p?.createdAt || p?.created_at || '');
    if (Number.isFinite(t)) {
      if (t >= oneDayAgoMs) photosToday += 1;
      if (t > lastPhotoMs) lastPhotoMs = t;
    }
  }

  if (Number.isFinite(lastPhotoMs) && nowMs - lastPhotoMs < cooldownMs) {
    return {
      shouldPhotograph: false,
      score: 0,
      reason: 'cooldown_active',
      suggestedComposition: 'half_body_selfie',
      suggestedRenderingMode: locationScope === 'private_residential' ? 'contextual_scene' : 'location_inspired',
      sceneHash,
    };
  }

  if (photosToday >= Number(maxPerDay)) {
    return {
      shouldPhotograph: false,
      score: 0,
      reason: 'daily_photo_limit_reached',
      suggestedComposition: 'half_body_selfie',
      suggestedRenderingMode: locationScope === 'private_residential' ? 'contextual_scene' : 'location_inspired',
      sceneHash,
    };
  }

  let score = 0.2;
  if (locationScope === 'public_outdoor') score += 0.2;
  if (isNewLocation) score += 0.25;
  if (hasRecentDecoration) score += 0.2;
  if (act === 'sunbathe' || act === 'cook' || act === 'outdoor_outing') score += 0.15;

  const cond = String(weatherContext?.condition || '');
  if (cond === 'clear' || cond === 'snow' || cond === 'storm') {
    score += 0.1;
  }

  const feeling = String(emotionContext?.dominantFeeling || '').toLowerCase();
  const moodProfile = String(emotionContext?.moodProfile || '').toLowerCase();
  let suggestedComposition = locationScope === 'public_outdoor' ? 'wide_angle_travel' : 'half_body_selfie';

  if (feeling.includes('困') || moodProfile === 'sleepy' || moodProfile === 'tired' || feeling.includes('疲')) {
    score -= 0.5;
  } else if (feeling.includes('开心') || feeling.includes('愉') || moodProfile === 'happy' || moodProfile === 'bright') {
    score += 0.25;
  } else if (feeling.includes('兴奋') || moodProfile === 'excited') {
    score += 0.25;
  } else if (feeling.includes('好奇') || moodProfile === 'curious') {
    score += isNewLocation ? 0.3 : 0.2;
  } else if (feeling.includes('松') || feeling.includes('惬意') || moodProfile === 'relaxed' || moodProfile === 'calm') {
    score += 0.1;
    if (locationCategory === 'cafe') suggestedComposition = 'seated_cafe_selfie';
  } else if (feeling.includes('难过') || feeling.includes('低落') || moodProfile === 'sad' || moodProfile === 'low') {
    score -= 0.05;
    suggestedComposition = 'landscape_scenic';
  }

  const roundedScore = Math.round(score * 100) / 100;
  const shouldPhotograph = roundedScore >= 0.55;
  const suggestedRenderingMode =
    locationScope === 'private_residential' ? 'contextual_scene' : 'location_inspired';

  return {
    shouldPhotograph,
    score: roundedScore,
    reason: shouldPhotograph ? 'moment_worth_capturing' : 'ordinary_moment_no_photo',
    suggestedComposition,
    suggestedRenderingMode,
    sceneHash,
    locationId,
  };
}
