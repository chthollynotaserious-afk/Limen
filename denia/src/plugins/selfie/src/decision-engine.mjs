import { getTimeSlotForDate } from './state-storage-manager.mjs';

/**
 * Denia Selfie System (DSS) — Layer 1 & Phase 7: Denia Autonomous Decision Layer
 * ("Denia 自主决策层：决定自拍主题、场景、服装、表情、分享时机")
 */

export const SCENE_CATALOG = {
  cafe_afternoon: {
    location: 'cafe_window',
    sceneDescription:
      'cozy afternoon dessert cafe table by the window, a slice of strawberry shortcake and a warm latte on a wooden table, soft warm sunlight filtering through sheer curtains',
    defaultOutfit: 'casual_knit_cardigan',
    defaultExpression: 'closed_eyes_sweet_smile',
    defaultTimeSlot: 'afternoon',
    weather: 'warm sunny afternoon',
    lighting: 'warm golden afternoon window light and soft cafe pendant lamp glow',
    captionTemplates: ['咖啡馆的午后'],
  },
  bookstore_reading: {
    location: 'old_bookstore',
    sceneDescription:
      'quiet vintage wooden bookstore aisle lined with warm bookshelves, holding an open illustrated artbook, dust motes dancing in soft window light',
    defaultOutfit: 'library_preppy_blouse',
    defaultExpression: 'gentle_smile',
    defaultTimeSlot: 'afternoon',
    weather: 'clear calm day',
    lighting: 'soft warm reading lamp and diffused daylight between bookshelves',
    captionTemplates: ['书店里的阅读时间'],
  },
  sunset_walk: {
    location: 'sunset_promenade',
    sceneDescription:
      'scenic elevated walkway overlooking a pastel pink-and-gold sunset sky with glowing clouds and gentle breeze',
    defaultOutfit: 'default',
    defaultExpression: 'wink_finger_heart',
    defaultTimeSlot: 'sunset_evening',
    weather: 'golden hour sunset breeze',
    lighting: 'warm golden-pink sunset rim light glowing through the scene',
    captionTemplates: ['傍晚散步'],
  },
  night_starry_balcony: {
    location: 'starry_terrace',
    sceneDescription:
      'quiet night terrace under a deep starry sky with soft glowing fairy lights and distant city bokeh',
    defaultOutfit: 'evening_blue',
    defaultExpression: 'coy_hand_to_chin',
    defaultTimeSlot: 'night',
    weather: 'clear starry night',
    lighting: 'cool moonlight mixed with warm bokeh fairy lights',
    captionTemplates: ['夜晚的露台'],
  },
  cozy_home_desk: {
    location: 'bedroom_desk',
    sceneDescription:
      'cozy bedroom study desk at night with a warm desk lamp, a cute notebook with stickers, and a plush pillow in the background',
    defaultOutfit: 'cozy_home_loungewear',
    defaultExpression: 'fond_relaxed_smile',
    defaultTimeSlot: 'night',
    weather: 'calm indoor night',
    lighting: 'warm amber desk lamp glow creating a cozy intimate atmosphere',
    captionTemplates: ['台灯下的书桌'],
  },
};

const EXPLICIT_SELFIE_REGEX =
  /(自拍|拍张照|发张照|看看你|你现在长啥样|你穿什么|拍个照|看你照片|发个图看看|来张照片|selfie|photo of you)/i;

/**
 * Evaluates whether Denia should take/share a selfie and determines the full visual plan.
 */
export function makeSelfieDecision(input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const timeSlot = input.timeSlot || getTimeSlotForDate(now);
  const text = String(input.userMessage || '').trim();
  const triggerType = input.triggerType || 'explicit_user_request';

  // Detect if user message explicitly asks for a selfie
  const isExplicitRequest =
    triggerType === 'explicit_user_request' || EXPLICIT_SELFIE_REGEX.test(text);

  // Pick base scene preset by keywords, explicit sceneDescription, or timeSlot
  const explicitSceneText = String(input.sceneDescription || input.scene || '').trim();
  let sceneKey = input.sceneKey || '';
  if (!sceneKey) {
    if (/书店|看书|图书馆|画集|学习/.test(text)) sceneKey = 'bookstore_reading';
    else if (/咖啡|蛋糕|甜品|下午茶|吃|奶茶|苹果/.test(text)) sceneKey = 'cafe_afternoon';
    else if (/夕阳|晚霞|黄昏|散步|傍晚/.test(text)) sceneKey = 'sunset_walk';
    else if (/深蓝|夜空|晚风|星星|露台/.test(text)) sceneKey = 'night_starry_balcony';
    else if (/居家|睡衣|房间|手账|晚安|台灯/.test(text)) sceneKey = 'cozy_home_desk';
    else if (/户外|室外|街头|街道|公园|散步|外面|outdoor|street|park|walk/i.test(explicitSceneText)) sceneKey = 'sunset_walk';
    else if (/室内|房间|家里|卧室|书桌|台灯|床|客厅|indoor|home|room|desk|studio/i.test(explicitSceneText)) sceneKey = 'cozy_home_desk';
    else if (timeSlot === 'sunset_evening') sceneKey = 'sunset_walk';
    else if (timeSlot === 'night') sceneKey = 'cozy_home_desk';
    else sceneKey = 'cafe_afternoon';
  }

  const preset = SCENE_CATALOG[sceneKey] || SCENE_CATALOG.cafe_afternoon;

  // Detect requested outfit override
  let outfit = input.outfit || '';
  if (!outfit) {
    if (/深蓝|夜空|第二套/.test(text)) outfit = 'evening_blue';
    else if (/卫衣|耳机|街头/.test(text)) outfit = 'oversized_hoodie_streetwear';
    else if (/马甲|学院|制服|JK|便利店/i.test(text)) outfit = 'preppy_vest_uniform';
    else if (/外套|夹克|运动/.test(text)) outfit = 'sporty_pastel_jacket';
    else if (/针织|开衫|日常/.test(text)) outfit = 'casual_knit_cardigan';
    else if (/衬衫|书店/.test(text)) outfit = 'library_preppy_blouse';
    else if (/居家|睡衣|毛衣/.test(text)) outfit = 'cozy_home_loungewear';
    else if (/原皮|原设|礼裙/.test(text)) outfit = 'default';
    else outfit = preset.defaultOutfit;
  }

  // Detect requested camera angle override
  let cameraAngle = input.cameraAngle || '';
  if (!cameraAngle) {
    if (/远景|远拍|大场景|风景照|环境照/.test(text)) cameraAngle = 'wide_environment_shot';
    else if (/三脚架|定时|倒计时|合影|站远一点|全身照/.test(text)) cameraAngle = 'tripod_timer_shot';
    else if (/仰角|仰拍|从下往上|低角度|蓝天/.test(text)) cameraAngle = 'low_angle_selfie';
    else if (/对镜|镜子|全身镜/.test(text)) cameraAngle = 'mirror_selfie';
    else if (/侧颜|侧面|回眸/.test(text)) cameraAngle = 'side_profile_selfie';
    else if (/平视|正面/.test(text)) cameraAngle = 'front_selfie';

    else {
      // 不必都是第一视角自拍：没指定时按「话+小时」稳定地挑，同一小时内重拍不会来回变
      let h = 0;
      for (const ch of `${text}|${new Date().toISOString().slice(0, 13)}`) h = (h * 31 + ch.codePointAt(0)) >>> 0;
      const r = h % 100;
      cameraAngle = r < 55 ? 'high_angle_selfie' : r < 80 ? 'tripod_timer_shot' : 'wide_environment_shot';
    }
  }

  // Detect requested expression override
  let expression = input.expression || '';
  if (!expression) {
    if (/比心|wink|眨眼/i.test(text)) expression = 'wink_finger_heart';
    else if (/大笑|开心|高兴/.test(text)) expression = 'closed_eyes_open_laugh';
    else if (/吃|苹果|鼓腮|腮帮/.test(text)) expression = 'munching_food_chubby';
    else if (/傲娇|生气|嘟嘴|哼/.test(text)) expression = 'tsundere_puff_pout';
    else if (/戳脸|卖萌|可爱/.test(text)) expression = 'poke_cheeks_cute';
    else if (/委屈|哭|难过|可怜/.test(text)) expression = 'sad_teary_pleading';
    else if (/尴尬|流汗|心虚/.test(text)) expression = 'awkward_sweatdrop';
    else if (/惊讶|呆萌|慌/.test(text)) expression = 'surprised_flustered';
    else if (/害羞|脸红/.test(text)) expression = 'bashful_shy';
    else if (/得意|秘密|嘘/.test(text)) expression = 'finger_to_lip_playful';
    else expression = preset.defaultExpression;
  }

  // Determine model tier: use nano_banana_pro only when high-detail / explicit Pro requested
  const usePro =
    Boolean(input.forcePro) ||
    /高清|特写|精修|pro|写真/i.test(text);
  const modelTier = usePro ? 'nano_banana_pro' : 'nano_banana_2_1';

  // Do not fabricate template captions or imaginary experiences when caller did not provide one (B05/B08).
  const caption = String(input.caption || '').trim();

  const resolvedLocation = input.location || preset.location;
  const resolvedScene = explicitSceneText || preset.sceneDescription;
  const indoorOutdoor = /户外|室外|街头|公园|露台|阳台|散步|outdoor|street|park|balcony|walk/i.test(`${resolvedLocation} ${resolvedScene}`)
    ? 'outdoor'
    : 'indoor';
  const sceneSnapshot = {
    capturedAt: now.toISOString(),
    sceneKey,
    location: resolvedLocation,
    activity: String(input.activity || '').trim() || null,
    indoorOutdoor,
    source: explicitSceneText ? 'explicit_scene' : 'preset',
  };

  const explicitTransition =
    Boolean(input.explicitTransition) ||
    /换|去|到了|穿/.test(text);

  return {
    shouldGenerate: true,
    triggerType: isExplicitRequest ? 'explicit_user_request' : triggerType,
    userMessage: text,
    customHairstyle: input.customHairstyle || null,
    hairstyleId: input.hairstyleId || null,
    outfitId: input.outfitId || null,
    visualPresetId: input.visualPresetId || null,
    accessories: Array.isArray(input.accessories) ? input.accessories : undefined,
    sceneKey,
    scene: resolvedScene,
    sceneDescription: resolvedScene,
    location: resolvedLocation,
    sceneSnapshot,
    timeSlot,
    weather: input.weather || preset.weather,
    lighting: input.lighting || preset.lighting,
    outfit,
    customOutfit: input.customOutfit || null,
    expression,
    customExpression: input.customExpression || null,
    customPose: input.customPose || input.pose || null,
    cameraAngle,
    modelTier,
    caption,
    explicitTransition,
  };
}
