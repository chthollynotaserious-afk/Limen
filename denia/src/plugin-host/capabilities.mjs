/**
 * 插件最小权限 capability 模型与受限能力端口构造器。
 *
 * 原则：
 *   1. 默认最小权限：插件只能获得 manifest 声明且获宿主批准的能力；
 *   2. 高敏能力（secrets / chat:history / owner:identity / fs:outside-state）默认禁止，
 *      必须由 manifest 显式声明且宿主在 allowSensitiveCapabilities 中显式放行；
 *   3. 未知 capability 一律 fail-closed 拒绝；
 *   4. 核心权限、限额与隐私过滤（claude-wake-privacy 等）留在宿主核心，不向插件暴露旁路。
 */
export {createLocalInferencePort,createOwnStatePort} from '../ports/state.mjs';

const standard = new Set([
  'state:own',
  'http:routes',
  'mcp:tools',
  'commands:owner',
  'help:section',
  'prompt:hook',
  'inbound:hook',
  'outbound:transform',
  'status:hook',
]);

const sensitive = new Set([
  'secrets',
  'llm:local-inference',
  'materials:self-diary',
  'materials:self-lifesim',
  'chat:history',
  'inbound:peer',
  'inbound:media',
  'calls:owner',
  'rooms:outreach',
  'reply:media',
  'media:read',
  'model:text',
  'answer:owner',
  'session:owner',
  'session:rooms',
  'owner:identity',
  'fs:outside-state',
]);

// Public Set copies are for inspection. Mutating them cannot alter policy.
export const STANDARD_CAPABILITIES=new Set(standard);
export const SENSITIVE_CAPABILITIES=new Set(sensitive);

/**
 * 校验插件申请的 capabilities。
 * 返回 { ok, granted: Set<string>, denied: Array<{ cap, reason }> }
 */
export function evaluateCapabilities(requested, { allowSensitive = [] } = {}) {
  if (!Array.isArray(requested)) {
    return {
      ok: false,
      granted: new Set(),
      denied: [{ cap: '<invalid>', reason: 'capabilities 必须是字符串数组' }],
    };
  }
  const allowedSensitiveSet = new Set(Array.isArray(allowSensitive) ? allowSensitive : []);
  const granted = new Set();
  const denied = [];

  for (const rawCap of requested) {
    if (typeof rawCap !== 'string' || !rawCap.trim()) {
      denied.push({ cap: String(rawCap), reason: 'capability 必须是非空字符串' });
      continue;
    }
    const cap = rawCap.trim();
    if (standard.has(cap)) {
      granted.add(cap);
      continue;
    }
    if (sensitive.has(cap)) {
      if (allowedSensitiveSet.has(cap)) {
        granted.add(cap);
      } else {
        denied.push({
          cap,
          reason: `高敏能力 "${cap}" 默认禁止，需宿主显式放行`,
        });
      }
      continue;
    }
    denied.push({ cap, reason: `未知能力 "${cap}"（fail-closed 拒绝）` });
  }

  return { ok: denied.length === 0, granted, denied };
}
