/**
 * VisualArtMapper — Phase 4 Atmospheric Effects, Lighting & Style Mapping
 *
 * Separates visual intent from backend-specific prompt/parameter translation:
 * - Physical gating for breath_vapor (cold scenes only; never in warm scenes).
 * - Bloom clamping (<= 0.45) to protect facial details.
 * - Independent watercolor dimensions mapped per backend (qwen_image, anima_local, stable_diffusion_local).
 */

const COLD_HINTS = /(cold|freezing|chilly|winter|snow|frost|冬|冷|寒|雪|冰)/i;
const WARM_HINTS = /(warm|hot|sunny|summer|tropical|cafe_afternoon|室内暖|夏|热|暖|晴)/i;

export function resolveEffects(rawEffects = [], scene = {}) {
  const temp = String(scene.temperature || 'unknown').toLowerCase();
  const weather = String(scene.weather || 'unknown').toLowerCase();
  const time = String(scene.time || 'unknown').toLowerCase();
  const contextStr = `${temp} ${weather} ${time} ${scene.location || ''}`;

  const isCold = COLD_HINTS.test(contextStr) && !WARM_HINTS.test(temp);
  const isWarm = WARM_HINTS.test(temp) || (WARM_HINTS.test(contextStr) && !COLD_HINTS.test(contextStr));

  const resolved = [];
  for (const eff of rawEffects) {
    if (!eff || !eff.type) continue;
    if (eff.type === 'breath_vapor') {
      if (!isCold || isWarm) {
        // Physical gate: suppress breath vapor in warm or non-cold scenes
        resolved.push({
          ...eff,
          enabled: false,
          suppressed_reason: isWarm
            ? 'Suppressed: breath vapor is physically invalid in warm scenes.'
            : 'Suppressed: scene temperature is not cold/unknown.',
        });
        continue;
      }
      resolved.push({
        type: 'breath_vapor',
        enabled: eff.enabled !== false,
        origin: 'directly_in_front_of_lips',
        direction: eff.direction || 'slightly_outward_and_upward',
        opacity: eff.opacity || 'low',
        texture: 'soft_translucent_condensation',
        dissipation: 'gradual',
        constraints: [
          'do_not_obscure_face',
          'do_not_look_like_smoke',
          'must_remain_connected_to_exhalation',
        ],
      });
    } else {
      resolved.push({ ...eff, enabled: eff.enabled !== false });
    }
  }
  return resolved;
}

export function resolveLighting(rawLighting = {}, presetLighting = {}) {
  const merged = {
    key_light: rawLighting.key_light || presetLighting.key_light || 'soft_natural_light',
    fill: rawLighting.fill || presetLighting.fill || 'soft_ambient',
    rim_light: rawLighting.rim_light || presetLighting.rim_light || 'subtle',
    bloom: Number.isFinite(Number(rawLighting.bloom))
      ? Number(rawLighting.bloom)
      : Number(presetLighting.bloom ?? 0.2),
    contrast: Number.isFinite(Number(rawLighting.contrast))
      ? Number(rawLighting.contrast)
      : Number(presetLighting.contrast ?? 0.5),
  };
  // Clamp bloom to protect facial features & prevent blown-out highlights
  merged.bloom = Math.max(0, Math.min(0.45, merged.bloom));
  merged.contrast = Math.max(0.1, Math.min(0.9, merged.contrast));
  return merged;
}

export function compileEffectsAndLightingPrompts(effects = [], lighting = {}) {
  const posTags = [];
  const negTags = [];

  for (const eff of effects) {
    if (!eff.enabled) continue;
    if (eff.type === 'breath_vapor') {
      posTags.push(
        'faint delicate translucent cold-air breath vapor originating directly in front of her lips and gradually dissipating into the cold night air'
      );
      negTags.push(
        'thick white smoke, cigarette smoke, hard-edged cartoon cloud, opaque steam blocking lips or nose, detached floating fog blob near cheek'
      );
    } else if (eff.type === 'steam') {
      posTags.push('soft rising warm steam from hot drink');
    } else if (eff.type === 'snow') {
      posTags.push('gentle falling snowflakes with soft depth-of-field bokeh');
    } else if (eff.type === 'rain_mist') {
      posTags.push('fine atmospheric rain mist and subtle wet surface reflections');
    }
  }

  if (lighting.key_light) {
    posTags.push(`lighting: ${String(lighting.key_light).replace(/_/g, ' ')} key light`);
  }
  if (lighting.fill) {
    posTags.push(`${String(lighting.fill).replace(/_/g, ' ')} fill`);
  }
  if (lighting.rim_light && lighting.rim_light !== 'none') {
    posTags.push(`${String(lighting.rim_light).replace(/_/g, ' ')} rim light`);
  }
  if (lighting.bloom > 0.05) {
    posTags.push('subtle controlled highlight glow preserving crisp facial features');
    negTags.push('excessive bloom, overexposed washed-out face, blown-out highlights obscuring eyes');
  }

  return { posTags, negTags };
}

export function mapVisualArtToBackend(compiledIntent, backend) {
  const wc = compiledIntent.watercolor || { enabled: false };
  const lighting = compiledIntent.lighting || {};

  if (backend === 'anima_local') {
    return {
      backend: 'anima_local',
      cfg: wc.enabled ? 4.2 : 4.5,
      steps: 22,
      sampler: 'euler',
      scheduler: 'simple',
      style_tokens: wc.enabled
        ? `watercolor medium, paper_texture:${wc.paper_texture ?? 0.35}, pigment_bleed:${wc.pigment_bleed ?? 0.45}, crisp face protection`
        : compiledIntent.rendering_style,
      bloom_clamped: lighting.bloom,
    };
  }

  if (backend === 'stable_diffusion_local') {
    return {
      backend: 'stable_diffusion_local',
      cfg: wc.enabled ? 5.5 : 6.5,
      steps: 24,
      sampler: 'euler_ancestral',
      scheduler: 'normal',
      style_tokens: wc.enabled
        ? `(watercolor:1.15), (traditional media paper texture:${(0.8 + (wc.paper_texture ?? 0.35) * 0.6).toFixed(2)}), soft pigment wash, sharp detailed eyes`
        : compiledIntent.rendering_style,
      bloom_clamped: lighting.bloom,
    };
  }

  // qwen_image (cloud)
  return {
    backend: 'qwen_image',
    size: '960*1280',
    style_instruction_zh: wc.enabled
      ? `柔和水彩插画质感（纸张纹理强度 ${wc.paper_texture ?? 0.35}，颜料微晕染，同时严格保护五官与眼部清晰度）`
      : `画风：${compiledIntent.rendering_style}`,
    bloom_clamped: lighting.bloom,
  };
}
