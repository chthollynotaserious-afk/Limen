/**
 * 送达结果三态：`sent` / `failed` / `unknown` —— 全仓唯一判定处。
 *
 *
 *   · 缺失回执、超时无回执、结果解析不出 → 一律 `unknown`；
 *   · `unknown` 不计入成功，也不再冒充失败（两种冒充都会让事后复盘失真）；
 *   · 只有拿到**明确回执**（`delivered === true` 或 messageId）才算 `sent`。
 *
 * 起因（有据）：
 *   · `communication-service.js` 曾经 `delivered: result?.delivered !== false`，
 *     适配器没给这个字段时默认算「已送达」；
 *   · `运行时` 目的回合 20 分钟没回执时写成 `'failed'`，与真失败混在一起。
 *
 * 边界：本模块是纯函数，不读写文件、不发消息、不碰时间。
 */

export const DELIVERY_OUTCOMES = Object.freeze(['sent', 'failed', 'unknown']);

/** 视为「明确回执」的字段名（OneBot / 内部适配器两种写法）。 */
const RECEIPT_KEYS = Object.freeze(['messageId', 'message_id', 'msgId', 'msg_id']);

function receiptOf(result) {
  for (const key of RECEIPT_KEYS) {
    const value = result?.[key];
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return String(value);
  }
  return '';
}

/**
 * 把任意发送结果折算成三态。
 * @param {object|null|undefined} result 适配器/发送函数返回的结构
 * @returns {{outcome:'sent'|'failed'|'unknown', code:string, receiptId:string}}
 */
export function classifyDelivery(result) {
  if (!result || typeof result !== 'object') {
    return { outcome: 'unknown', code: 'no-receipt', receiptId: '' };
  }
  const code = String(result.code ?? '');
  const status = String(result.status ?? '');
  const receiptId = receiptOf(result);

  // 1) 有明确回执 = 已送达（唯一能证明「发出去了」的证据）。
  if (result.delivered === true || receiptId) {
    return { outcome: 'sent', code, receiptId };
  }
  // 2) 已知「还没有结果」的情况：排队中、超时、演练、外部链路 —— 都不是失败。
  if (result.queued === true || status === 'queued') {
    return { outcome: 'unknown', code: code || 'queued', receiptId: '' };
  }
  if (status === 'timeout' || /timed?\s*out/i.test(code) || /timed?\s*out/i.test(status)) {
    return { outcome: 'unknown', code: code || 'timeout', receiptId: '' };
  }
  if (result.dryRun === true || status === 'dry_run' || status === 'external') {
    return { outcome: 'unknown', code: code || status || 'dry-run', receiptId: '' };
  }
  // 3) 明确失败（适配器说了没发成，且不是「不知道」类）。
  if (result.ok === false || result.delivered === false || result.error) {
    return { outcome: 'failed', code: code || 'failed', receiptId: '' };
  }
  // 4) 什么都没说 = 不知道，不是成功。
  return { outcome: 'unknown', code: code || 'no-receipt', receiptId: '' };
}

/** 只有 `sent` 才算送达；`unknown` 与 `failed` 都不算。 */
export function isDelivered(result) {
  return classifyDelivery(result).outcome === 'sent';
}
