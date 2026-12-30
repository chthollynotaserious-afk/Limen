/**
 * Qwen3.8 Structured Visual Planner — Phase 4
 *
 * Role: Scene understanding, appearance planning, and structured visual parameter generation.
 * Model: `qwen3.8-flash` (DashScope OpenAI-compatible /chat/completions).
 * NEVER used for image generation; NEVER uses Gemini.
 * Includes a deterministic offline parser fallback for unit testing & offline operation.
 */

const PLANNER_SYSTEM_PROMPT = `Plan a scene for the configured adult character.
Convert the user's natural-language selfie request into a strict JSON plan.
Rules:
1. User explicit instructions ALWAYS override autonomous choices.
2. Unknown environmental values (weather, humidity, temperature) MUST be "unknown" if not stated or clearly implied.
3. Only enable breath_vapor when temperature is cold/winter outdoors.
4. Keep identity_profile = "default". Do NOT invent body measurements.
Return ONLY valid JSON matching:
{
  "task_type": "selfie_generation",
  "scene": { "location": "...", "time": "...", "weather": "...", "temperature": "...", "humidity": "unknown" },
  "identity_profile": "default",
  "appearance": { "hairstyle_id": "...", "outfit_id": "...", "accessories": [], "remove_accessories": [] },
  "visual_style": { "preset_id": "...", "rendering_style": "..." },
  "effects": [],
  "lighting": { "key_light": "...", "fill": "...", "rim_light": "...", "bloom": 0.25, "contrast": 0.55 },
  "generation_constraints": { "preserve_identity": true, "allow_hairstyle_change": true, "allow_outfit_change": true, "face_detail_priority": "high" }
}`;

export function planSelfieOffline(userPrompt = '', registry) {
  const text = String(userPrompt || '').trim();

  // Hairstyle matching
  let hairstyleId = registry?.identity?.default_hairstyle || 'default';
  if (/侧编发|侧麻花/.test(text)) hairstyleId = 'side_braid_01';
  else if (/高马尾/.test(text)) hairstyleId = 'high_ponytail_airy';
  else if (/低双马尾/.test(text)) hairstyleId = 'low_twintails_ribbon';
  else if (/短发|波波头|无刘海/.test(text)) hairstyleId = 'short_bob_nobangs';
  else if (/丸子头/.test(text)) hairstyleId = 'high_messy_bun';

  // Outfit matching
  let outfitId = 'casual_knit_cardigan';
  let customOutfit = null;
  if (/大衣|冬夜|河边/.test(text) && !/白色针织毛衣|白毛衣/.test(text)) {
    outfitId = 'winter_riverside_coat';
  } else if (/白色针织毛衣|白毛衣|绞花/.test(text)) {
    outfitId = 'white_cable_knit_winter';
  } else if (/开衫/.test(text)) {
    outfitId = 'casual_knit_cardigan';
  } else if (/卫衣/.test(text)) {
    outfitId = 'oversized_hoodie_streetwear';
  } else if (/水手服/.test(text)) {
    outfitId = 'classic_navy_sailor_uniform';
  }

  // Visual preset matching
  let presetId = 'warm_daylight';
  if (/水彩/.test(text)) presetId = 'dreamy_watercolor';
  else if (/夜景|夜|路灯|电影/.test(text)) presetId = 'cinematic_night';
  else if (/赛璐璐/.test(text)) presetId = 'clean_anime';
  else if (/厚涂/.test(text)) presetId = 'painterly_illustration';

  // Scene & temperature
  const isWinterOrCold = /冬|冷|寒|雪/.test(text);
  const isWarm = /暖|夏|阳光|午后|咖啡/.test(text) && !isWinterOrCold;
  const temperature = isWinterOrCold ? 'cold' : isWarm ? 'warm' : 'unknown';
  const time = /夜|晚/.test(text) ? 'night' : /傍晚|夕阳/.test(text) ? 'sunset_evening' : /午|白|晴/.test(text) ? 'day' : 'unknown';
  const location = /河边|河畔/.test(text) ? 'riverside' : /咖啡/.test(text) ? 'cafe_window' : /书店/.test(text) ? 'old_bookstore' : 'outdoor';

  const effects = [];
  if (/白雾|哈气|呼吸雾|雾气/.test(text)) {
    effects.push({ type: 'breath_vapor', enabled: true });
  }

  const lighting = {
    key_light: /路灯.*暖|暖光/.test(text) ? 'warm_street_lamp' : (presetId === 'cinematic_night' ? 'warm_street_lamp' : 'soft_natural_light'),
    fill: time === 'night' ? 'soft_cool_ambient' : 'soft_ambient',
    rim_light: 'subtle',
    bloom: 0.28,
    contrast: presetId === 'dreamy_watercolor' ? 0.45 : 0.6,
  };

  const presetObj = registry?.getVisualPreset(presetId);

  return {
    planner_model: 'offline-deterministic-fallback',
    task_type: 'selfie_generation',
    scene: {
      location,
      time,
      weather: /雨/.test(text) ? 'light_rain' : /雪/.test(text) ? 'snow' : 'unknown',
      temperature,
      humidity: 'unknown',
    },
    identity_profile: 'default',
    appearance: {
      hairstyle_id: hairstyleId,
      outfit_id: outfitId,
      custom_outfit: customOutfit,
      accessories: [],
      remove_accessories: /摘.*头饰|无头饰|不戴/.test(text)
        ? Array.from(registry?.accessories?.keys() || [])
        : [],
    },
    visual_style: {
      preset_id: presetId,
      rendering_style: presetObj?.rendering_style || 'soft_anime_illustration',
      watercolor: presetObj?.watercolor || { enabled: presetId === 'dreamy_watercolor' },
    },
    effects,
    lighting,
    generation_constraints: {
      preserve_identity: true,
      allow_hairstyle_change: true,
      allow_outfit_change: true,
      face_detail_priority: 'high',
    },
  };
}

export async function planSelfieWithQwen38(userPrompt, registry, options = {}) {
  const apiKey = options.apiKey || '';
  if (!apiKey || options.offline === true) {
    return planSelfieOffline(userPrompt, registry);
  }

  const baseUrl = (options.baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, '');
  const model = options.model || 'qwen3.8-flash';

  try {
    const selectedModel = model;
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',redirect:'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: PLANNER_SYSTEM_PROMPT },
          { role: 'user', content: String(userPrompt) },
        ],
        temperature: 0.2,
        max_tokens: 700,
      }),
      signal: AbortSignal.timeout(options.timeoutMs || 15000),
    });


    if (!res.ok) {
      return planSelfieOffline(userPrompt, registry);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content || '';
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) {
      return planSelfieOffline(userPrompt, registry);
    }
    const parsed = JSON.parse(match[0]);
    return { ...parsed, planner_model: selectedModel };
  } catch {
    return planSelfieOffline(userPrompt, registry);
  }
}
