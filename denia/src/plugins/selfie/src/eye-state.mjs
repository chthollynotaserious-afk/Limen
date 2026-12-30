// Keep expressions consistent across reference selection and prompt rendering.

export function resolveEyeState({ exprKey = '', customExpression = '' } = {}) {
  const text = `${exprKey} ${customExpression}`;
  if (/closed[_ ]eyes|闭眼|闭着眼|闭上眼/i.test(text)) return 'closed';
  if (/wink|眨眼/i.test(text)) return 'wink';
  return 'open';
}

/** 英文身份锚点里的 Eyes 行。 */
export function eyesLine(eyeState, anchors) {
  const iris = anchors?.eyes?.iris_color_primary || 'as configured';
  const shape = anchors?.eyes?.eye_shape || 'natural';
  if (eyeState === 'closed') {
    return '- Eyes: both eyes gently closed.';
  }
  if (eyeState === 'wink') {
    return `- Eyes: one eye open (${iris}; ${shape}), the other eye gently closed in a wink.`;
  }
  return `- Eyes: ${iris}; ${shape}.`;
}

/** 表情描述后缀：只用正向描述，不用「不要……」（否定句会让模型更关注被否定的东西）。 */
export function eyeExpressionSuffix(eyeState) {
  if (eyeState === 'closed') return ' — both eyes gently closed with lashes curving down, relaxed lids, a loose natural soft smile with the mouth gently curved and no tension in the cheeks, calm contented face';
  if (eyeState === 'wink') return ' — one eye open and one eye gently closed';
  return '';
}

// 给 Qwen 中文提示词用：按状态重写与眼睛有关的短语。open 不改。
const CLOSED_RULES = [
  [/眼睛虹膜[^；。]*[；。]/g, '双眼闭合，睫毛弧线清晰，不画眼珠与高光；'],
  [/双眼处于同一条与头部倾角一致的水平轴线（[^）]*）/g, '两道闭眼弧线左右对称，处于同一条与头部倾角一致的水平轴线'],
  [/两只眼睛必须严格处在同一条与头部倾角一致的水平透视轴线上（[^）]*）/g, '两道闭眼弧线必须左右对称，处在同一条与头部倾角一致的水平透视轴线上'],
  [/视线看向镜头，?/g, '双眼闭合，'],
];
const WINK_RULES = [
  [/眼睛虹膜[^；。]*[；。]/g, '一只眼睛睁开，另一只眼自然闭合；'],
];
const OPEN_RULES = [
  // 睁眼时，眨眼对齐说明只会把模型往眨眼上带：去掉
  [/（Wink时闭眼弧线与睁眼中上部等高）/g, ''],
  [/（若为Wink闭眼，[^）]*）/g, ''],
];

export function rewriteForEyeState(text, eyeState) {
  const rules = eyeState === 'closed' ? CLOSED_RULES : eyeState === 'wink' ? WINK_RULES : OPEN_RULES;
  let out = String(text ?? '');
  for (const [re, to] of rules) out = out.replace(re, to);
  return out;
}
