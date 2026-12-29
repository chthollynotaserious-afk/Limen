// Visual style is independent of any particular character.
const SOFT_WORDS = /不要电影感|柔和一点|柔和光|清新|清透|软一点|日常光|soft light|flat light/i;
export function resolveLookMode(request = {}) {
  if (request.cinematic === false) return 'soft';
  if (request.cinematic === true) return 'cinematic';
  const text = `${request.userMessage || ''} ${request.sceneDescription || ''} ${request.caption || ''}`;
  return SOFT_WORDS.test(text) ? 'soft' : 'cinematic';
}

export function skinToneEn(_eyeState, anchors) {
  return anchors?.skin?.en ? `- Skin: ${anchors.skin.en}` : '';
}

export function skinToneZh(_eyeState, anchors) {
  return anchors?.skin?.zh || '';
}

export const SOFT_DAILY_LIGHT_ZH = '使用柔和的自然光和适中的对比度，保持人物与环境细节清晰。';
