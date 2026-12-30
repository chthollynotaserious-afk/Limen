/**
 * 最小侵入式回合适配器。
 * 执行顺序严格保证：
 *   ① c0/c1 对比重排（仅当 tasteEngine 启用且守门通过）
 *   ② 若未启用重排且传入 nlrFallback，则兼容走旧 NLR
 *   ③ safetyNet 兜底筛选始终在重排 / 旧 NLR 之后执行
 */
export async function maybeRunTasteRerankTurn({
  messages = [],
  c0Text = '',
  callDsFn = null,
  candidates = null,
  scene = 'daily',
  requestId = null,
  conversationKey = null,
  tasteEngine = null,
  safetyNet = null,
  isOwner = false,
  isPrivate = false,
  userMessage = '',
  nlrFallback = null,
} = {}) {
  const original = typeof c0Text === 'string' ? c0Text : String(c0Text ?? '');
  let workingText = original;
  let stage = 'passthrough';
  let tasteResult = null;
  let nlrResult = null;
  let safetyResult = null;

  const tasteEnabled = Boolean(
    tasteEngine &&
    typeof tasteEngine.rerank === 'function' &&
    tasteEngine.config?.enabled === true &&
    tasteEngine.config?.mode !== 'off',
  );

  // ① c0/c1 候选对比重排（若 enabled 且非 off；守门在引擎内部完成）
  if (tasteEnabled) {
    try {
      tasteResult = await tasteEngine.rerank({
        messages,
        c0Text: original,
        candidates,
        callDsFn,
        scene,
        requestId,
        conversationKey,
      });
      if (tasteResult && typeof tasteResult.text === 'string' && tasteResult.text.trim()) {
        workingText = tasteResult.text;
        stage = tasteResult.flipped ? 'taste_rerank_flipped' : `taste_rerank_${tasteResult.decision}`;
      } else {
        stage = 'taste_rerank_fallback';
      }
    } catch {
      workingText = original;
      stage = 'taste_rerank_error_fallback';
    }
  } else if (typeof nlrFallback === 'function') {
    // ② 未启用对比重排时兼容走旧 NLR
    try {
      nlrResult = await nlrFallback(workingText, { scene, requestId, conversationKey });
      const fbText = typeof nlrResult === 'string' ? nlrResult : nlrResult?.text;
      if (typeof fbText === 'string' && fbText.trim()) {
        workingText = fbText;
        stage = 'nlr_fallback';
      } else {
        stage = 'nlr_fallback_unchanged';
      }
    } catch {
      workingText = original;
      stage = 'nlr_fallback_error';
    }
  }

  // ③ safetyNet 高危兜底始终在重排 / 旧 NLR 之后执行，确保任何翻转后的文本均受拦截保护。
  if (safetyNet && typeof safetyNet.screen === 'function') {
    try {
      safetyResult = safetyNet.screen({
        userMessage,
        reply: workingText,
        isOwner,
        isPrivate,
        requestId: requestId ?? conversationKey ?? null,
      });
      if (safetyResult?.action === 'replace' && typeof safetyResult.text === 'string' && safetyResult.text.trim()) {
        workingText = safetyResult.text;
        stage = 'safety_net_replaced';
      }
    } catch {
      // safetyNet 异常一律放行当前 workingText，不阻断主对话。
    }
  }

  if (original.trim() && (!workingText || !workingText.trim())) {
    workingText = original;
  }

  return {
    text: workingText,
    stage,
    tasteResult,
    nlrResult,
    safetyResult,
    notifyOwner: Boolean(safetyResult?.notifyOwner),
    ownerNotice: safetyResult?.ownerNotice ?? null,
  };
}
