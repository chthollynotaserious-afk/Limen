// 身份底座：一张卡里“我是谁、主人是谁”，三个平台共用同一句。
//
// 仅接收调用方显式传入的身份字段。

/**
 * @param {{name?:string, owner?:string}} input
 * @returns {string} 由输入构造的跨平台身份说明。
 */
export function buildPersonaIdentity({ name = '', owner = '' } = {}) {
  const who = String(name ?? '').trim() || '这个角色';
  const master = String(owner ?? '').trim() || '主人';
  return `你是${who}；你的主人是${master}。无论 QQ 群聊、私聊、B站还是桌宠，都必须记得这件事。`;
}

/** 从人格卡正文里取角色名（首个 `# 标题`），取不到用兜底。 */
export function personaNameFromCard(core = '', fallback = '这个角色') {
  const firstHeading = String(core ?? '').split(/\r?\n/).find((line) => line.startsWith('# ')) || '';
  return String(firstHeading.replace(/^#\s*/, '').trim() || fallback);
}
