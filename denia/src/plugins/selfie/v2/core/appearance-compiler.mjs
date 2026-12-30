// Build visual instructions from the active local catalogue.

import {
  compileEffectsAndLightingPrompts,
  resolveEffects,
  resolveLighting,
} from './visual_art_mapper.mjs';

export function compileVisualIntent(jobInput = {}, registry) {
  const SIGNATURE_REMOVABLE_IDS = [...registry.accessories.keys()];
  const appearance = jobInput.appearance || {};
  const scene = jobInput.scene || {};
  const visualStyleInput = jobInput.visual_style || {};

  const hairstyle =
    registry.getHairstyle(appearance.hairstyle_id) ||
    registry.getHairstyle(registry.identity.default_hairstyle || 'default') || registry.hairstyles.values().next().value;

  const outfit =
    registry.getOutfit(appearance.outfit_id) ||
    registry.getOutfit('casual_knit_cardigan') || registry.wardrobe.values().next().value;

  const preset =
    registry.getVisualPreset(visualStyleInput.preset_id) ||
    registry.getVisualPreset('warm_daylight') || registry.visualPresets.values().next().value;

  // Determine accessories: explicit list overrides hairstyle defaults; remove_accessories explicitly strips items
  const requestedAccessories = Array.isArray(appearance.accessories)
    ? appearance.accessories
    : (hairstyle.default_accessories || []);
  const removeSet = new Set(Array.isArray(appearance.remove_accessories) ? appearance.remove_accessories : []);
  const activeAccessoryIds = requestedAccessories.filter((id) => !removeSet.has(id));

  const activeAccessories = activeAccessoryIds
    .map((id) => registry.getAccessory(id))
    .filter(Boolean);

  // Build dynamic negative rules (no hardcoded short-hair ban or forced headwear lock)
  const dynamicNegativeRules = [...(registry.identity.base_negative_rules || [])];

  if (hairstyle.bangs === 'none') {
    dynamicNegativeRules.push('front bangs, wispy bangs, hair covering forehead');
  }

  for (const sigId of SIGNATURE_REMOVABLE_IDS) {
    if (!activeAccessoryIds.includes(sigId)) {
      const acc = registry.getAccessory(sigId);
      if (acc?.negative_if_removed) {
        dynamicNegativeRules.push(acc.negative_if_removed);
      }
    }
  }

  // Reference image selection:
  // Attach outfit references only in the default style.
  const isCanonicalHair = hairstyle.id === (registry.identity.default_hairstyle || 'default');
  const selectedReferences = [];
  const primaryHeadshot = registry.identity.primary_headshot_anchor;
  const primaryPath = registry.resolveReferencePath(primaryHeadshot);
  if (primaryPath) {
    selectedReferences.push({
      filename: primaryHeadshot,
      absPath: primaryPath,
      role: 'identity_face_anchor',
    });
  }


  if (isCanonicalHair && Array.isArray(outfit.reference_files)) {
    for (const refFile of outfit.reference_files) {
      const abs = registry.resolveReferencePath(refFile);
      if (abs && !selectedReferences.some((r) => r.filename === refFile)) {
        selectedReferences.push({
          filename: refFile,
          absPath: abs,
          role: 'outfit_reference',
        });
      }
    }
  }

  const body = registry.identity.immutable_identity.body_identity_profile;
  const identityBlock = [
    `[Immutable Identity Core]`,
    `- Face: ${registry.identity.immutable_identity.face_shape}`,
    `- Eyes: ${registry.identity.immutable_identity.eyes}`,
    `- Hair Color: ${registry.identity.immutable_identity.hair_color_gradient}`,
    `- Body${body.height_cm ? ` (${body.height_cm}cm)` : ''}: ${body.physique}, ${body.build}. Keep fixed proportions (${body.fixed_proportions.join(', ')}).`,
  ].join('\n');

  const hairstylePrompt = appearance.custom_hairstyle
    ? appearance.custom_hairstyle
    : hairstyle.prompt_en;

  const outfitPrompt = appearance.custom_outfit || outfit.prompt_en;
  const accessoryPrompt = activeAccessories.length > 0
    ? activeAccessories.map((a) => a.prompt_en).join('; ')
    : 'No accessories.';

  const renderingStyle = visualStyleInput.rendering_style || preset.rendering_style;
  const stylePrompt = preset.prompt_en;

  const resolvedEffects = resolveEffects(jobInput.effects || [], scene);
  const resolvedLighting = resolveLighting(jobInput.lighting || {}, preset.lighting || {});
  const { posTags: effectPosTags, negTags: effectNegTags } = compileEffectsAndLightingPrompts(
    resolvedEffects,
    resolvedLighting
  );

  for (const neg of effectNegTags) {
    dynamicNegativeRules.push(neg);
  }

  return {
    identity_profile: registry.identity.character_id,
    hairstyle_id: hairstyle.id,
    outfit_id: outfit.id,
    active_accessories: activeAccessoryIds,
    removed_signature_accessories: SIGNATURE_REMOVABLE_IDS.filter((id) => !activeAccessoryIds.includes(id)),
    visual_preset_id: preset.id,
    rendering_style: renderingStyle,
    watercolor: visualStyleInput.watercolor || preset.watercolor || { enabled: false },
    lighting: resolvedLighting,
    effects: resolvedEffects,
    scene,
    selected_references: selectedReferences,
    dynamic_negative_rules: dynamicNegativeRules,
    compiled_sections: {
      identity: identityBlock,
      hairstyle: hairstylePrompt,
      outfit: outfitPrompt,
      accessories: accessoryPrompt,
      style: stylePrompt,
      effects_and_lighting: effectPosTags.join(', '),
    },
  };
}
