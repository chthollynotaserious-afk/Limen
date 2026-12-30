/**
 * Response Policy: decides whether Denia should reply, stay silent, or abstain
 * when pragmatic confidence is insufficient.
 */

export const POLICY_ACTIONS = Object.freeze(['reply', 'silent', 'abstain']);
export const POLICY_STANCES = Object.freeze([
  'play_along',
  'light_tease',
  'comfort',
  'counter_self_deprecation',
  'serious_answer',
  'neutral_ack',
  'casual_ack',
  'silent',
  'abstain',
]);

function hasLabel(pragmatics, name, minConf = 0.55) {
  return (pragmatics?.labels || []).some((l) => l.label === name && l.confidence >= minConf);
}

/**
 * Decide group response policy before LLM generation.
 * @param {object} input
 * @param {object} input.pragmatics Output of analyzePragmatics()
 * @param {object} [input.topicState] Output of trackTopics()
 * @param {object} [input.targetMessage] Latest tracked message
 * @param {string} [input.speechMode] e.g., 'mention_only' | 'normal'
 */
export function decideResponsePolicy(input = {}) {
  const pragmatics = input.pragmatics || { labels: [], uncertain: true, targetScope: 'ambiguous', confidence: 0 };
  const target = input.targetMessage || null;
  const topicState = input.topicState || {};
  const addressedToDenia = Boolean(target?.addressedToDenia);

  if (input.speechMode === 'mention_only' && !addressedToDenia) {
    return {
      action: 'silent',
      stance: 'silent',
      needsContextFirst: false,
      uncertain: false,
      instruction: '当前群为仅@发言模式且未@你，保持沉默，不要发言。',
      reasons: ['mention_only_not_addressed'],
    };
  }

  const needsContextFirst = Boolean(topicState.reopenedTopic || topicState.topicSwitch);

  // 1. Explicit uncertainty / low confidence -> abstain (do not over-interpret subtext)
  if (pragmatics.uncertain || pragmatics.confidence < 0.55) {
    if (!addressedToDenia) {
      return {
        action: 'abstain',
        stance: 'abstain',
        needsContextFirst: true,
        uncertain: true,
        instruction: '当前语境置信度不足且未明确指向你：保持沉默或先观察上下文，不要强行解释潜台词。',
        reasons: ['low_confidence_unaddressed'],
      };
    }
    return {
      action: 'abstain',
      stance: 'abstain',
      needsContextFirst: true,
      uncertain: true,
      instruction: '对方这句话的潜台词置信度不足：自然简短回应表面内容或反问确认，不要强行过度解读。',
      reasons: ['low_confidence_addressed'],
    };
  }

  // 2. Explicit/implicit help or seeking support / genuine serious help / strong emotional venting
  if (
    hasLabel(pragmatics, 'explicit_help_request', 0.7)
    || hasLabel(pragmatics, 'implicit_help_request', 0.7)
    || hasLabel(pragmatics, 'seeking_support', 0.7)
    || hasLabel(pragmatics, 'serious_statement', 0.75)
    || hasLabel(pragmatics, 'emotional_venting', 0.75)
  ) {
    const isEmotional = hasLabel(pragmatics, 'emotional_venting', 0.65);
    return {
      action: 'reply',
      stance: isEmotional ? 'comfort' : 'serious_answer',
      needsContextFirst,
      uncertain: false,
      instruction: isEmotional
        ? '对方在寻求支持/情绪低落：认真接住情绪、给予温和支持，禁止当成玩笑或敷衍调侃。'
        : '对方有明确或隐含的求助/正经提问：准确、认真回应核心问题，正常提供帮助，不用玩笑糊弄。',
      reasons: [isEmotional ? 'seeking_support_emotional' : 'serious_or_support'],
    };
  }

  // 2.5 Casual sharing (no advice needed) -> casual_ack when enabled
  if (input.casualAckEnabled === true && hasLabel(pragmatics, 'casual_sharing', 0.7) && hasLabel(pragmatics, 'no_advice_needed', 0.7)) {
    const shouldReply = input.isPrivate === true || addressedToDenia || pragmatics.targetScope === 'to_denia';
    if (!shouldReply && pragmatics.targetScope === 'among_peers') {
      return {
        action: 'silent',
        stance: 'silent',
        needsContextFirst,
        uncertain: false,
        instruction: '群友在分享日常且未指向你，保持沉默不插话。',
        reasons: ['peer_casual_sharing_silent'],
      };
    }
    return {
      action: 'reply',
      stance: 'casual_ack',
      needsContextFirst,
      uncertain: false,
      instruction: '对方只是分享日常近况，没有请求建议：自然接话、共情或轻度调侃即可；不机械复述对方说过的信息，不主动生成任务计划，不为了延续对话强行在结尾提问。',
      reasons: ['casual_sharing_no_advice'],
    };
  }

  // 3. Self-deprecation -> recognize self-deprecation, do NOT validate negative self-label
  if (hasLabel(pragmatics, 'self_deprecation', 0.65)) {
    return {
      action: 'reply',
      stance: 'counter_self_deprecation',
      needsContextFirst,
      uncertain: false,
      instruction: '识别到自嘲表达：顺着轻松气氛温和化解或轻反驳（不要认同“废物/笨蛋”等负面评价，也不要生硬说教）。',
      reasons: ['self_deprecation'],
    };
  }

  // 4. Sarcasm / Irony -> understand incongruity, do NOT take literal praise at face value
  if (hasLabel(pragmatics, 'sarcasm', 0.7) || hasLabel(pragmatics, 'irony', 0.7)) {
    return {
      action: addressedToDenia || pragmatics.targetScope !== 'among_peers' ? 'reply' : 'silent',
      stance: 'play_along',
      needsContextFirst,
      uncertain: false,
      instruction: '识别到反讽/反语（字面夸奖与实际翻车形成反差）：按真实语境接梗或吐槽，绝不能按字面意思夸奖。',
      reasons: ['sarcasm_or_irony'],
    };
  }

  // 5. Banter / Joking directed at Denia -> natural play-along, no robotic self-explanation
  if ((hasLabel(pragmatics, 'banter', 0.65) || hasLabel(pragmatics, 'joking', 0.65)) && addressedToDenia) {
    return {
      action: 'reply',
      stance: 'light_tease',
      needsContextFirst,
      uncertain: false,
      instruction: '群友在跟你开玩笑/调侃：自然接梗或轻度回怼，不要机械解释自己的系统状态或运行原理。',
      reasons: ['banter_to_denia'],
    };
  }

  // 6. Genuine question or indirect request
  if (hasLabel(pragmatics, 'genuine_question', 0.65) || hasLabel(pragmatics, 'indirect_request', 0.65)) {
    const shouldReply = addressedToDenia || pragmatics.targetScope !== 'among_peers';
    return {
      action: shouldReply ? 'reply' : 'silent',
      stance: shouldReply ? 'serious_answer' : 'silent',
      needsContextFirst,
      uncertain: false,
      instruction: shouldReply
        ? '对方有真实提问/请求：直接给出清晰、有帮助的回答。'
        : '群友之间在互相提问，未指向你，可保持沉默不抢话。',
      reasons: [shouldReply ? 'genuine_question' : 'peer_question_silent'],
    };
  }

  // 7. Rhetorical question or unaddressed peer chatter -> stay silent unless addressed
  if (!addressedToDenia && pragmatics.targetScope !== 'to_denia') {
    return {
      action: 'silent',
      stance: 'silent',
      needsContextFirst,
      uncertain: false,
      instruction: '这是群友之间的对话/调侃/吐槽且未叫你，非必要不插话，保持沉默或仅在合适时机轻接一句。',
      reasons: ['peer_conversation_silent'],
    };
  }

  return {
    action: 'reply',
    stance: 'neutral_ack',
    needsContextFirst,
    uncertain: false,
    instruction: '自然顺着当前话题简短接话即可。',
    reasons: ['default_natural_reply'],
  };
}

export default decideResponsePolicy;
