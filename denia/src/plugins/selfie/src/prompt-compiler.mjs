import { dataPath } from '../../../paths.mjs';
import { planShot, identityOnly } from './shot-plan.mjs';
import fs from 'node:fs';
import { buildRoomLine } from './home-scene.mjs';
import { resolveEyeState, eyesLine, eyeExpressionSuffix } from './eye-state.mjs';
import { resolveLookMode, skinToneEn, skinToneZh } from './look.mjs';
import {
  parsePromptIntent,
  applyBodyProportionOverride,
  buildHandClauseEn,
} from './prompt-intent-parser.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AssetRegistry } from '../v2/core/asset-registry.mjs';
import { compileVisualIntent } from '../v2/core/appearance-compiler.mjs';
import { planSelfieOffline } from '../v2/core/qwen_planner.mjs';
import { mapVisualArtToBackend } from '../v2/core/visual_art_mapper.mjs';

/**
 * Denia Selfie System (DSS) — Phase 3: Structured Prompt Compiler
 * Assembles:
 * [Identity Core] + [Reference Pack Mapping] + [Outfit & Continuity] +
 * [Scene & Time & Weather] + [Camera & Composition] + [Mood & Expression] +
 * [Style Constraints] + [Negative Constraints]
 */

export const REMOTE_ANGLES = new Set(['tripod_timer_shot', 'wide_environment_shot']);
const REMOTE_POSES = {
  tripod_timer_shot: 'standing or sitting naturally with relaxed hands (resting, holding a cup or a book, or touching her hair), a timer-triggered shot with no phone in her hand and no selfie arm',
  wide_environment_shot: 'a small full-body figure in the scene, a natural candid pose such as walking, leaning on a railing or sitting, with no phone and no selfie arm',
};
export const CAMERA_ANGLE_DESCRIPTIONS = {
  high_angle_selfie: {
    en: 'authentic 15-to-25 degree high-angle handheld smartphone selfie perspective (camera held slightly above head level tilted downward), natural close-up to waist-up vertical 3:4 portrait framing',
    zh: '经典微俯拍（15~25度斜上方）手持手机前置自拍视角，镜头略高于视线向下拍，单手向镜头方向自然伸出握持手机（手机在画外）',
  },
  low_angle_selfie: {
    en: 'low-angle composition with the camera tilted 25–35 degrees upward',
    zh: '低机位拍摄，镜头向上倾斜约 25 至 35 度',
  },
  front_selfie: {
    en: 'eye-level straight-on front smartphone camera selfie shot, intimate close-up head-and-shoulders framing',
    zh: '平视正对镜头近距离手机前置自拍视角，亲密半身/胸像构图',
  },
  side_profile_selfie: {
    en: 'three-quarter view, looking over one shoulder',
    zh: '侧身回望镜头',
  },
  mirror_selfie: {
    en: 'aesthetic indoor half-body mirror selfie, holding a cute smartphone with a pastel case in front of a clean mirror, looking warmly at the mirror reflection',
    zh: '室内半身对镜自拍视角，手里拿着带有可爱手机壳的智能手机对着干净的镜子自拍',
  },
  tripod_timer_shot: {
    en: 'timer-triggered photo taken by a camera on a tripod two to three metres away (NOT a handheld selfie): medium shot from the knees or waist up, she stands or sits naturally in the scene, no selfie arm, no phone in her hand, looking at the camera or slightly away',
    zh: '三脚架定时拍摄（不是手持自拍）：相机放在两三米外，膝盖或腰部以上的中景，她自然地站着或坐在场景里，没有自拍伸出的手臂，手里不拿手机，看向镜头或微微看向别处',
  },
  wide_environment_shot: {
    en: 'distant wide environment shot of her in the scene (NOT a selfie): the whole figure is visible and occupies roughly one third of the frame height, the surroundings and light are the main subject, candid natural pose, no phone and no selfie arm',
    zh: '远景环境照（不是自拍）：能看到她的全身，约占画面高度三分之一，周围环境与光线是主体，自然抓拍的姿态，没有手机也没有自拍手臂',
  },
};

export function loadReferencePackConfig(referenceDir) {
  const profilePath = path.join(referenceDir, 'identity-profile.json');
  const stylePath = path.join(referenceDir, 'style-guide.json');
  const negativePath = path.join(referenceDir, 'negative-rules.json');

  const identityProfile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const styleGuide = JSON.parse(fs.readFileSync(stylePath, 'utf8'));
  const negativeRules = JSON.parse(fs.readFileSync(negativePath, 'utf8'));

  return { identityProfile, styleGuide, negativeRules };
}

export function computeSceneHash({ scene, location, outfit, timeSlot, mood, cameraAngle }) {
  const normalized = [
    String(scene || 'default').trim().toLowerCase(),
    String(location || 'default').trim().toLowerCase(),
    String(outfit || 'default').trim().toLowerCase(),
    String(timeSlot || 'day').trim().toLowerCase(),
    String(mood || 'gentle_smile').trim().toLowerCase(),
    String(cameraAngle || 'high_angle_selfie').trim().toLowerCase(),
  ].join('|');
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

// A profile may opt into local references. There are no bundled filenames.
function references(names, directory) {
  const selected = [];
  for (const filename of new Set(names)) {
    if (typeof filename !== 'string' || !filename || path.basename(filename) !== filename) continue;
    const absPath = path.join(directory, filename);
    if (!fs.lstatSync(absPath, {throwIfNoEntry: false})?.isFile()) continue;
    selected.push({filename, absPath});
    if (selected.length === 2) break;
  }
  return selected;
}

export function selectReferenceImages(request, profile, directory) {
  const includeOutfit = !request.customOutfit && !request.customExpression && !request.customPose &&
    !['low_angle_selfie', 'mirror_selfie'].includes(request.cameraAngle);
  const outfit = profile.outfit_presets?.[request.outfit || 'default'];
  return references([
    profile.primary_headshot_anchor,
    profile.expression_headshots?.[request.expression || 'gentle_smile'],
    ...(includeOutfit && Array.isArray(outfit?.reference_files) ? outfit.reference_files : []),
  ], directory);
}
// A stable seed keeps alternate selections consistent during a retry.
export function pickAlternateHairstyle(visualAssetsDir, seed) {
  try {
    const cat = JSON.parse(fs.readFileSync(path.join(visualAssetsDir, 'hairstyles', 'catalog.json'), 'utf8'));
    const list = (Array.isArray(cat) ? cat : (cat.items || cat.hairstyles || Object.values(cat)))
      .filter((h) => h && h.id && h.id !== 'default' && (h.prompt_zh || h.prompt_en));
    if (!list.length) return null;
    let hash = 0;
    for (const ch of String(seed)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    return list[hash % list.length];
  } catch { return null; }
}
export function stripSignatureAccessoryClause(text) {
  return String(text || '')
    .replace(/\s*\(?\s*(completely replacing any default dress )?(while )?keeping her signature[^.)]*\)?/gi, '')
    .replace(/,\s*\./g, '.').replace(/\s+\./g, '.').trim();
}
export const CANONICAL_HAIRSTYLE_ID = 'default';
export function selectFaceOnlyReferences(profile, directory, expression = '') {
  const names = Array.isArray(profile.face_only_headshots) ? profile.face_only_headshots : [];
  return references([profile.face_only_expressions?.[expression], ...names], directory);
}

/**
 * Compiles a structured selfie generation request into a deterministic multimodal prompt
 * and selects the matching reference images.
 */
export function compileSelfiePrompt(request = {}, options = {}) {
  const referenceDir = options.referenceDir || dataPath('selfies/reference');
  const { identityProfile, styleGuide, negativeRules } =
    options.configs || loadReferencePackConfig(referenceDir);

  const anchors = identityProfile.immutable_identity_anchors ?? {};

  // 结构化解析本次自由文本要求（手部 / 头身比 / 构图）。解析不到时全部为 null，
  // 后续仍走原有默认值。
  const promptIntent = parsePromptIntent({
    userMessage: request.userMessage,
    customPose: request.customPose || request.pose,
    sceneDescription: request.sceneDescription || request.scene,
  });
  const shot = planShot(request, promptIntent);
  if (shot.conflict) throw new Error('SELFIE_HAND_CONFLICT');
  const bodyProportionsText = applyBodyProportionOverride(
    identityOnly(anchors.age_and_proportions?.body_proportions) || 'natural adult proportions',
    promptIntent
  );
  const bodyGuardEnText = applyBodyProportionOverride(
    identityOnly(anchors.body_guard?.en) ||
      'natural adult proportions',
    promptIntent
  );
  const bodyGuardZhCalibration = applyBodyProportionOverride(
    identityOnly(anchors.body_guard?.zh_calibration) || null,
    promptIntent
  );
  const bodyGuardZhLine = applyBodyProportionOverride(
    identityOnly(anchors.body_guard?.zh_line) || null,
    promptIntent
  );

  const outfitKey = request.customOutfit ? 'custom_outfit' : request.outfit || 'default';
  const outfitPreset =
    identityProfile.outfit_presets?.[outfitKey] ||
    identityProfile.outfit_presets?.default;

  const outfitNameZh = request.customOutfit
    ? request.customOutfit
    : outfitPreset?.name_zh || outfitKey;
  const outfitDescription = request.customOutfit
    ? request.customOutfit
    : outfitPreset?.description || outfitNameZh;

  const exprKey = request.customExpression ? 'custom_expression' : request.expression || 'gentle_smile';
  const exprEntry =
    identityProfile.expression_map?.[exprKey] ||
    identityProfile.expression_map?.gentle_smile;
  // 眼睛状态是眼睛相关文字与参考图的唯一事实来源（见 eye-state.mjs）。
  const eyeState = resolveEyeState({ exprKey, customExpression: request.customExpression });
  const expressionPromptDesc = (request.customExpression
    ? request.customExpression
    : exprEntry?.prompt_desc || 'soft gentle warm smile') + eyeExpressionSuffix(eyeState);

  const sceneDesc =
    request.sceneDescription ||
    request.scene ||
    'cozy afternoon cafe table by the window with warm sunlight and a cup of tea';
  const location = request.location || 'cafe_window';
  const timeSlot = request.timeSlot || 'afternoon';
  const weather = request.weather || 'clear soft sunlight';
  const lighting =
    request.lighting ||
    'soft natural ambient lighting wrapping gently around hair and shoulders';

  const cameraAngleKey = shot.camera;
  const angleInfo = shot.remote && cameraAngleKey === 'tripod_timer_shot' && (shot.reclining || shot.fixedPose)
    ? shot.original === 'high_angle_selfie'
      ? { en: 'Fixed timer camera slightly above the subject, tilted down 15-25 degrees', zh: '固定机位定时拍摄，从人物上方微俯拍15至25度，按姿势自然取景' }
      : { en: 'Fixed timer camera, follow the requested pose', zh: '固定机位定时拍摄，按姿势自然取景' }
    : shot.eyeLevel
    ? { en: 'Eye-level tripod timer, seated or standing as requested', zh: '平视三脚架定时拍摄，按动作取景' }
    : CAMERA_ANGLE_DESCRIPTIONS[cameraAngleKey] || CAMERA_ANGLE_DESCRIPTIONS.high_angle_selfie;

  const pose = shot.pose ||
    (shot.mirror ? 'holding the phone towards the mirror' : null) ||
    (shot.busy ? '双手按动作要求摆放，看向固定镜头' : null) ||
    (REMOTE_ANGLES.has(cameraAngleKey)
      ? REMOTE_POSES[cameraAngleKey]
      : cameraAngleKey === 'low_angle_selfie'
      ? 'holding smartphone below chest level tilted upward for a low-angle selfie, looking down warmly into the camera lens'
      : 'holding smartphone with one arm extended toward the camera lens (phone out of frame), looking warmly into the lens');

  let selectedRefs = selectReferenceImages({ ...request, cameraAngle: cameraAngleKey }, identityProfile, referenceDir);

  const hairHintText = `${request.customHairstyle || ''} ${request.userMessage || ''}`;
  const wantsNoBangs = /(无刘海|没有刘海|不留刘海|不要刘海|露额头|中分|no\s*bangs|bangs[- ]?free|open\s*forehead|完全.*放下来|全放下来)/i.test(hairHintText);
  const wantsNoHeadwear = /(不戴头饰|摘掉头饰|去掉头饰|没有头饰|无头饰|不要头饰|no\s*headwear|without\s*headwear|no\s*bow|no\s*hairpin|完全.*放下来|全放下来)|((发卡|发带|发夹|发饰|头饰|蝴蝶结|羽翼|发箍).{0,6}(摘|取下|取掉|去掉|拿掉|卸掉|不要|不戴))|((摘|取下|取掉|去掉|拿掉|卸掉|不要|不戴).{0,4}(发卡|发带|发夹|发饰|头饰|蝴蝶结|羽翼|发箍))/i.test(hairHintText);
  // Hair bun / updo loosened by request (e.g. "发团散开", "把头发放下来") without an explicit custom hairstyle.
  const wantsLoosenBun = /((发团|丸子|团子|发包|发髻|盘发).{0,6}(散|放下|放开|拆|解|松开|不要|去掉|取消))|((散开|散下|放下|披下|披散|拆开).{0,6}(发团|丸子|团子|发包|发髻|盘发|头发|长发))|((头发|长发).{0,3}(放下|散开|散下|披下|披散))/.test(hairHintText);
  const autoHairstyle = !request.customHairstyle && wantsLoosenBun
    ? '头发自然披下，不盘发'
    : null;
  const vagueHairChange = !request.customHairstyle && !request.hairstyleId && !autoHairstyle &&
    /((换|改|变)(个|一个|一下|成别的|种)?(新)?(发型|造型|头发))|新发型|别的发型|不同的?发型/.test(hairHintText);
  const pickedHairstyle = vagueHairChange
    ? pickAlternateHairstyle(options.visualAssetsDir || dataPath('selfies/visual_assets'), `${request.userMessage || ''}|${new Date().toISOString().slice(0, 13)}`)
    : null;
  const customHair = request.customHairstyle || autoHairstyle || pickedHairstyle?.prompt_zh || null;

  const hairStyleDesc = customHair
    ? customHair + (wantsNoBangs ? ' (no bangs)' : '')
    : anchors.hair?.hairstyle || 'as configured';
  const palette = anchors.hair?.color_palette || 'as configured';
  const headwear = anchors.signature_headwear;
  const appearance = [
    anchors.age_and_proportions?.face_shape,
    `- Body & Stature: ${bodyProportionsText}.`,
    `- Body Proportion Guard: ${bodyGuardEnText}.`,
    `- Hair: ${palette}; ${hairStyleDesc}.`,
    eyesLine(eyeState, anchors),
    wantsNoHeadwear ? '- Headwear: NONE' : [headwear?.forehead_band, headwear?.side_ornament].filter(Boolean).join(', '),
    anchors.signature_accessories?.neck,
  ].filter(Boolean).join('\n');

  const identityCoreBlock = [
    '[Character]',
    `- Adult subject: ${identityProfile.character_name?.zh || identityProfile.character_id || 'original character'}.`,
    appearance,
  ].join('\n');

  const outfitBlock = [
    `[Outfit & Continuity State]`,
    `- Outfit (${outfitNameZh}): ${outfitDescription}`,
    request.accessoryNotes ? `- Additional Continuity Detail: ${request.accessoryNotes}` : null,
    `- Prop Rule: Daily life selfie — DO NOT include any magic staff, wand, or weapon.`,
  ]
    .filter(Boolean)
    .join('\n');

  const roomLine = buildRoomLine({ location, sceneDesc, sceneKey: request.sceneKey || '', userMessage: request.userMessage || '' });
  const sceneBlock = [
    `[Scene, Time & Lighting]`,
    `- Location & Environment: ${sceneDesc} (location tag: ${location}).`,
    roomLine ? `- ${roomLine}` : null,
    `- Time of Day & Weather: ${timeSlot}, ${weather}.`,
    `- Lighting: ${lighting}.`,
  ].filter(Boolean).join('\n');

  const cameraAndMoodBlock = [
    `[Camera Perspective, Pose & Facial Expression]`,
    '- Framing Guard: ' + shot.framing[1],
    `- Camera Framing (${cameraAngleKey}): ${angleInfo.en}.`,
    `- Camera Framing ZH: ${angleInfo.zh}.`,
    `- Pose: ${pose}.`,
    `- Facial Expression (${exprKey}): ${expressionPromptDesc}.`,
  ].join('\n');

  const handClauseEn = buildHandClauseEn(promptIntent);
  const requestIntentLines = [];
  if (promptIntent.bodyProportion) {
    const details = promptIntent.bodyProportion.detailsZh?.length
      ? ` (本次要求：${promptIntent.bodyProportion.detailsZh.join('；')})`
      : '';
    requestIntentLines.push(
      `- Body Proportion (requested this time, overrides the ratio in the identity anchor): ${promptIntent.bodyProportion.textEn}${details}.`
    );
  }
  if (handClauseEn) {
    requestIntentLines.push(`- Hands: ${handClauseEn}.`);
  }
  if (promptIntent.compositionHintZh) {
    requestIntentLines.push(`- Framing: ${promptIntent.compositionHintZh}.`);
  }
  const requestIntentBlock = requestIntentLines.length
    ? [`[Requested Pose, Hands & Proportion — FOLLOW THESE]`, ...requestIntentLines].join('\n')
    : null;

  const styleBlock = [
    `[Visual Style & Output Constraints]`,
    `- Medium: ${styleGuide.visual_medium}.`,
    `- Depth of Field: ${styleGuide.selfie_composition_rules.depth_of_field}.`,
    `- Aspect Ratio: Vertical 3:4 portrait (${styleGuide.output_specs.target_width}x${styleGuide.output_specs.target_height}).`,
  ].join('\n');

  const negativeList = [
    ...(Array.isArray(negativeRules.negative_rules) ? negativeRules.negative_rules : []),
    ...(wantsNoBangs ? ['front bangs, wispy bangs, hair covering forehead (严禁刘海遮挡额头)'] : []),
    ...(wantsNoHeadwear ? ['forehead band, hairpins, bows, hair clips, headwear (严禁头饰、发夹、蝴蝶结)'] : []),
    ...(promptIntent.handQualityHints?.negative?.length
      ? [`${promptIntent.handQualityHints.negative.join(', ')} (手部结构错误：严禁手指粘连、融合、多指或少指、手腕扭曲)`]
      : []),
    ...(promptIntent.avoidCloseUp ? ['extreme close-up face framing (不要怼脸大特写)'] : []),
  ];
  const negativePromptText = negativeList.join('; ');

  const negativeBlock = [
    `[Strict Negative Rules — DO NOT GENERATE]`,
    ...negativeList.map((r) => `- Avoid: ${r}`),
  ].join('\n');

  const promptText = [
    'Vertical 3:4 illustration of an original adult character. Use only the provided character details.',
    '',
    identityCoreBlock,
    '',
    outfitBlock,
    '',
    sceneBlock,
    '',
    cameraAndMoodBlock,
    '',
    ...(requestIntentBlock ? [requestIntentBlock, ''] : []),
    styleBlock,
    '',
    negativeBlock,
  ].join('\n');

  const sceneHash = computeSceneHash({
    scene: `${sceneDesc}${roomLine ? ' | ' + roomLine : ''}`,
    location,
    outfit: outfitNameZh,
    timeSlot,
    mood: exprKey,
    cameraAngle: cameraAngleKey,
  });

  let v2Compiled = null;
  const visualAssetsDir = options.visualAssetsDir || dataPath('selfies/visual_assets');
  if (fs.existsSync(visualAssetsDir)) {
    const registry = new AssetRegistry(visualAssetsDir);
    const offlinePlan = planSelfieOffline(request.userMessage || sceneDesc || '', registry);
    const jobInput = {
      ...offlinePlan,
      appearance: {
        ...(offlinePlan.appearance || {}),
        ...(request.hairstyleId ? { hairstyle_id: request.hairstyleId } : {}),
        ...(request.outfitId ? { outfit_id: request.outfitId } : {}),
        ...(customHair ? { custom_hairstyle: customHair } : {}),
        ...(request.customOutfit ? { custom_outfit: request.customOutfit } : {}),
        ...(Array.isArray(request.accessories) ? { accessories: request.accessories } : {}),
        ...(wantsNoHeadwear ? { accessories: [] } : {}),
      },
      visual_style: {
        ...(offlinePlan.visual_style || {}),
        ...(request.visualPresetId ? { preset_id: request.visualPresetId } : {}),
      },
    };
    const intent = compileVisualIntent(jobInput, registry);
    const qwenVisual = mapVisualArtToBackend(intent, 'qwen_image');
    const animaVisual = mapVisualArtToBackend(intent, 'anima_local');
    const sdVisual = mapVisualArtToBackend(intent, 'stable_diffusion_local');
    v2Compiled = {
      intent,
      hairstyle: registry.getHairstyle(intent.hairstyle_id),
      outfit: registry.getOutfit(intent.outfit_id),
      visualPreset: registry.getVisualPreset(intent.visual_preset_id),
      activeAccessories: intent.active_accessories.map((id) => registry.getAccessory(id)).filter(Boolean),
      removedSignatureAccessories: intent.removed_signature_accessories,
      dynamicNegativeRules: intent.dynamic_negative_rules,
      qwenVisual,
      animaVisual,
      sdVisual,
    };
  }

  // 发型或头饰只要有一处变化（自由文字发型、发型库 id、自动散发、去头饰、移除标志配饰），
  // 就不再给模型看带原发型/头饰的头像。之前只认 customHairstyle，发型库那条路完全不生效。
  const v2HairId = v2Compiled?.intent?.hairstyle_id || null;
  // 注意：v2 默认解析结果里标志配饰本来就列为「已移除」，不能拿来判断；只认明确的配饰选择。
  const explicitAccessories = Array.isArray(request.accessories);
  const hairOrHeadwearChanged = Boolean(customHair) || wantsNoHeadwear || explicitAccessories ||
    Boolean(v2HairId && v2HairId !== CANONICAL_HAIRSTYLE_ID);
  let faceOnlyReferences = false;
  let finalPromptText = promptText;
  let finalOutfitDescription = outfitDescription;
  let finalOutfitNameZh = outfitNameZh;
  let finalOutfitKey = outfitKey;
  // 此前衣橱目录（v2）里的 outfitId 只进了 v2 意图，不进出图提示词，只有 8 个预设穿搭会生效。
  // 现在显式传 outfitId 且在衣橱里找得到时，用衣橱的名称和英文描述。
  if (!request.customOutfit && request.outfitId && v2Compiled?.outfit?.prompt_en) {
    const co = v2Compiled.outfit;
    if (outfitDescription) finalPromptText = finalPromptText.split(outfitDescription).join(co.prompt_en);
    finalPromptText = finalPromptText.replace(`- Outfit (${outfitNameZh}):`, `- Outfit (${co.name_zh || request.outfitId}):`);
    finalOutfitDescription = co.prompt_en;
    finalOutfitNameZh = co.name_zh || request.outfitId;
    finalOutfitKey = request.outfitId;
  }
  if (hairOrHeadwearChanged) {
    const faceOnly = selectFaceOnlyReferences(identityProfile, referenceDir, exprKey);
    if (faceOnly.length) { selectedRefs = faceOnly; faceOnlyReferences = true; }
    finalOutfitDescription = stripSignatureAccessoryClause(outfitDescription);
    if (finalOutfitDescription && finalOutfitDescription !== outfitDescription) {
      finalPromptText = finalPromptText.split(outfitDescription).join(finalOutfitDescription);
    }
    const catalogHair = !customHair && v2Compiled?.hairstyle?.prompt_en ? v2Compiled.hairstyle.prompt_en : null;
    if (catalogHair) {
      finalPromptText = finalPromptText.replace(`- Hair: ${palette}; ${hairStyleDesc}.`,
        `- Hair: ${palette}; ${catalogHair}.`);
    }
  }

  // Apply optional lighting and skin tone from the chosen profile.
  const lookMode = resolveLookMode(request);
  {
    const eyes = eyesLine(eyeState, anchors);
    if (finalPromptText.includes(eyes)) {
      finalPromptText = finalPromptText.replace(eyes, `${eyes}\n${skinToneEn(eyeState, anchors)}`);
    }
  }

  if (eyeState === 'closed') {
    const profile = hairOrHeadwearChanged ? identityProfile.face_only_expressions : identityProfile.expression_headshots;
    const closed = references([profile?.[exprKey], profile?.closed_eyes], referenceDir);
    if (closed.length) selectedRefs = closed;
  }

  return {
    promptText: finalPromptText,
    negativePromptText,
    selectedReferences: selectedRefs,
    sceneHash,
    compiledMetadata: {
      characterId: identityProfile.character_id,
      identityCriteria: identityCoreBlock,
      // Send visual attributes only. Keep character names and IDs local.
      appearance,
      outfit: finalOutfitKey,
      outfitNameZh: finalOutfitNameZh,
      outfitDescription: finalOutfitDescription,
      pickedHairstyleId: pickedHairstyle?.id || null,
      customHairstyle: customHair || null,
      hairOrHeadwearChanged,
      faceOnlyReferences,
      eyeState,
      lookMode,
      skinToneZh: skinToneZh(eyeState, anchors),
      framingGuardZh: shot.framing[0],
      shotPlan: shot,
      bodyGuardZh: {
        calibration: bodyGuardZhCalibration || null,
        line: bodyGuardZhLine || null,
      },
      promptIntent,
      expression: exprKey,
      expressionPromptDesc,
      pose,
      location,
      scene: sceneDesc,
      timeSlot,
      weather,
      lighting,
      cameraAngle: cameraAngleKey,
      cameraAngleZh: angleInfo.zh,
      aspectRatio: '3:4',
      referenceFilenames: selectedRefs.map((r) => r.filename),
      sceneHash,
      v2Compiled,
    },
  };
}
