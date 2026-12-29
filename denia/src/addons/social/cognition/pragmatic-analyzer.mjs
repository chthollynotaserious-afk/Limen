/**
 * Pragmatic Analyzer: multi-label pragmatic act recognition using cross-turn topic context,
 * incongruity/contrast signals, structural question analysis, and speaker target scope.
 * Never forces a single exclusive label and supports explicit uncertainty.
 */

export const PRAGMATIC_LABELS = Object.freeze([
  'self_deprecation',
  'sarcasm',
  'irony',
  'joking',
  'rhetorical_question',
  'genuine_question',
  'emotional_venting',
  'seeking_support',
  'indirect_request',
  'serious_statement',
  'banter',
  'casual_sharing',
  'no_advice_needed',
  'explicit_help_request',
  'implicit_help_request',
]);

const POSITIVE_PRAISE_RE = /(太完美|完美|真棒|真厉害|厉害了|真行|好一个|不愧是|大师|神作|天才|太强了|优雅|绝了|真是谢谢|多亏了|真会说话|说得真好)/;
const NEGATIVE_REALITY_RE = /(崩了|崩溃|炸了|挂了|报错|失败|翻车|全错|完蛋|寄了|废了|卡死|超时|拉胯|离谱|烂|糟|出事|三秒就崩|打不开|跑不通)/;
const HYPERBOLIC_IRONY_RE = /(可真行|可真棒|可真厉害|呵呵|行行行|真是谢谢|多亏了你|好一个|真有你的|不愧是你)/;

const SELF_DEPRECATION_RE = /(我真是个?废物|我好菜|我太菜|我好蠢|我真笨|我是笨蛋|我真是傻|小丑竟是我|我配吗|我就是个弟弟|我废了|我太难了|手残|脑子瓦特)/;
const LAUGH_PLAYFUL_RE = /(哈哈|笑死|草|蚌|绷|乐了|滑稽|doge|狗头|旺柴|菜就多练|摸鱼|偷懒|整活|玩梗)/i;
const DISTRESS_RE = /(不知道该怎么办|不知道怎么办|好崩溃|撑不住|好难受|好委屈|想哭|哭了|救救|帮帮我|求求|太绝望|受不了了|心态炸了|焦虑|失眠|真的好累)/;
const SUPPORT_SEEK_RE = /(怎么办|咋办|求安慰|求抱抱|有人吗|能聊聊吗|帮帮|救救|教教我|给点建议|发生什么)/;

const RHETORICAL_RE = /(这还用问|难道不是|难道还|谁不知道|这合理吗|像话吗|还能说什么|不就是.*吗|不是.*吗[？?]|有这么.*的吗|至于吗|凭什么.*[？?]|怎么可能.*[？?])/;
const GENUINE_Q_RE = /(怎么(?:办|做|改|写|弄|解决|回事)|为什么|为啥|几点|哪里|哪个|谁知道|有没有人|发生什么|是什么|能不能|可以吗|是不是.*[？?])/;
const INDIRECT_REQ_RE = /(能不能帮|可以帮|帮我看|帮我看看|顺便帮|要是能.*就好了|麻烦|有人会.*吗|谁能帮|求指路|求带)/;
const BANTER_TEASE_RE = /(偷懒|摸鱼|划水|摆烂|又忘了|不是第一次|嘴硬|你小子|菜啊|鸽了|咕咕|就这|行不行)/;
const SERIOUS_FACT_RE = /(通知|公告|决定|合同|面试|生病|医院|考试|截止|deadline|事故|故障|确认一下|正式|严肃)/i;
const FORMAL_SERIOUS_RE = /(?:系统通知|正式通知|官方公告|发布公告|合同|事故|故障|确认一下|正式|严肃)/i;
const EXPLICIT_HELP_RE = /(?:帮我(?:看|查|搜|找|比|比较|选|列|整理|写|改|分析|规划|算)|能不能帮我|可以帮我|请帮我|教教我|给我出个主意|给点建议|帮我想想|怎么选比较|哪[个家份]更好|帮我决定|继续刚才)/;
const IMPLICIT_HELP_RE = /(?:好纠结|不知道选哪[个家份]|不知道该不该|拿不定主意|有点迷茫|咋办才好|怎么办才好|要怎么安排)/;
const CASUAL_SHARING_RE = /(?:今天(?:看到|遇到|去了|买了|吃了|碰到)|刚刚(?:看到|刷到|收到)|最近(?:看到|发现|在看)|下周(?:要|有|得|既要)|本来还以为|好赶啊|挺不错|还行吧|随便看看|分享一下|跟你说个事|顺便一提)/;

function getText(msg) {
  return String(msg?.plain || msg?.text || msg?.message_content || '').trim();
}

function addLabel(map, label, confidence, evidence) {
  const clamped = Math.max(0, Math.min(1, Number(confidence) || 0));
  if (clamped <= 0) return;
  const prev = map.get(label);
  if (!prev || clamped > prev.confidence) {
    map.set(label, { label, confidence: Number(clamped.toFixed(3)), evidence });
  }
}

/**
 * Analyze pragmatic acts of the target message within its topic-segmented group context.
 * @param {object} input
 * @param {Array<object>} input.messages Topic-annotated messages (from trackTopics)
 * @param {object} [input.targetMessage] Defaults to latest non-self message
 * @param {Array<object>} [input.speakers] Speaker summaries (from trackSpeakers)
 */
export function analyzePragmatics(input = {}) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const target = input.targetMessage || [...messages].reverse().find((m) => !m.isSelf) || null;
  if (!target) {
    return {
      labels: [],
      primaryIntent: 'none',
      targetScope: 'ambiguous',
      confidence: 0,
      uncertain: true,
      reasons: ['无有效目标消息'],
    };
  }

  const text = getText(target);
  const topicMsgs = target.topicId
    ? messages.filter((m) => m.topicId === target.topicId)
    : messages.slice(-6);
  const targetIdx = messages.findIndex((m) => m.messageId === target.messageId);
  const immediatePrev = targetIdx > 0 ? messages[targetIdx - 1] : null;
  const recentSameWindow = immediatePrev
    && (!target.timestamp || !immediatePrev.timestamp || Math.abs(target.timestamp - immediatePrev.timestamp) <= 15_000)
    ? [immediatePrev]
    : [];
  const otherTopicMsgs = topicMsgs.filter((m) => m.messageId !== target.messageId);
  const contrastMsgs = otherTopicMsgs.length ? otherTopicMsgs : recentSameWindow;
  const hasLaughterInTopic = contrastMsgs.some((m) => LAUGH_PLAYFUL_RE.test(getText(m)));
  const hasConcernInTopic = contrastMsgs.some((m) => /(怎么了|发生什么|还好吗|别难过|抱抱)/.test(getText(m)));
  const hasNegativeInTopic = contrastMsgs.some((m) => NEGATIVE_REALITY_RE.test(getText(m)));
  const hasPositiveInTopic = contrastMsgs.some((m) => POSITIVE_PRAISE_RE.test(getText(m)));

  const labelMap = new Map();

  // 1. Target scope: is this directed at Denia, self-directed, or among peers?
  let targetScope = 'among_peers';
  if (target.addressedToDenia) {
    targetScope = 'to_denia';
  } else if (SELF_DEPRECATION_RE.test(text) || DISTRESS_RE.test(text)) {
    targetScope = 'self_directed';
  } else if (!target.replyTarget && !target.atTargets?.length && topicMsgs.some((m) => m.isSelf)) {
    targetScope = 'to_denia';
  } else if (!target.replyTarget && !target.atTargets?.length && topicMsgs.length <= 1) {
    targetScope = 'ambiguous';
  }

  // 2. Self-deprecation vs genuine distress/support-seeking
  const selfDepMatch = SELF_DEPRECATION_RE.test(text);
  const distressMatch = DISTRESS_RE.test(text);
  const supportMatch = SUPPORT_SEEK_RE.test(text);
  const playfulMatch = LAUGH_PLAYFUL_RE.test(text);

  if (selfDepMatch) {
    if (distressMatch && !playfulMatch && !hasLaughterInTopic) {
      addLabel(labelMap, 'emotional_venting', 0.85, '自我否定伴随明显求助/痛苦信号');
      addLabel(labelMap, 'seeking_support', 0.78, '需要情绪承接而非调侃');
    } else {
      addLabel(labelMap, 'self_deprecation', hasLaughterInTopic || playfulMatch ? 0.92 : 0.82, '自嘲表达（语境非真实危机）');
      if (playfulMatch || hasLaughterInTopic) {
        addLabel(labelMap, 'joking', 0.74, '同话题伴随玩笑/笑声');
      }
    }
  }

  if (distressMatch && !selfDepMatch) {
    addLabel(labelMap, 'emotional_venting', 0.88, '明显情绪痛苦或宣泄');
    if (supportMatch || hasConcernInTopic || /[?？]/.test(text)) {
      addLabel(labelMap, 'seeking_support', 0.86, '表达无助或寻求回应');
    }
  } else if (!distressMatch && !selfDepMatch && /(烦死|气死|无语|服了|累死|破需求|受不了)/.test(text)) {
    addLabel(labelMap, 'emotional_venting', 0.78, '日常吐槽/情绪宣泄');
  }

  // 3. Sarcasm & Irony via contextual incongruity (same-message or cross-turn in same topic)
  const selfPositive = POSITIVE_PRAISE_RE.test(text);
  const selfNegative = NEGATIVE_REALITY_RE.test(text);
  if (selfPositive && (selfNegative || hasNegativeInTopic)) {
    addLabel(labelMap, 'sarcasm', 0.9, '正面评价与同话题失败/崩溃事实形成反差');
    addLabel(labelMap, 'irony', 0.85, '语境反差构成反语');
  } else if (selfNegative && hasPositiveInTopic) {
    addLabel(labelMap, 'sarcasm', 0.88, '用崩溃事实反衬前句正面夸奖');
    addLabel(labelMap, 'irony', 0.82, '跨轮反讽呼应');
  } else if (HYPERBOLIC_IRONY_RE.test(text)) {
    addLabel(labelMap, 'irony', 0.78, '典型反语/反话结构');
    if (selfNegative || hasNegativeInTopic) {
      addLabel(labelMap, 'sarcasm', 0.82, '反语配合负面语境');
    }
  }

  // 4. Rhetorical question vs genuine question
  const hasQuestionMark = /[?？]/.test(text);
  const rhetorical = RHETORICAL_RE.test(text);
  const genuineQ = GENUINE_Q_RE.test(text);

  if (rhetorical) {
    addLabel(labelMap, 'rhetorical_question', 0.86, '反问句式，预设立场而非求答');
  } else if (genuineQ || (hasQuestionMark && !playfulMatch && !HYPERBOLIC_IRONY_RE.test(text) && !BANTER_TEASE_RE.test(text))) {
    // Distinguish teasing question ("Denia 你是不是又偷懒了？") from genuine question ("发生什么了？")
    addLabel(labelMap, 'genuine_question', supportMatch || SERIOUS_FACT_RE.test(text) ? 0.88 : 0.76, '存在明确信息缺口的真实提问');
  } else if (hasQuestionMark && BANTER_TEASE_RE.test(text)) {
    addLabel(labelMap, 'banter', 0.84, '问句形式但内容为熟人调侃');
    addLabel(labelMap, 'joking', 0.72, '带玩笑性质的调侃');
  }

  // 5. Indirect request
  if (INDIRECT_REQ_RE.test(text)) {
    addLabel(labelMap, 'indirect_request', 0.84, '包含委婉请求或求助信号');
    if (!labelMap.has('genuine_question') && hasQuestionMark) {
      addLabel(labelMap, 'genuine_question', 0.65, '请求伴随询问');
    }
  }

  // 6. Banter & Joking
  if (BANTER_TEASE_RE.test(text) && !distressMatch) {
    const speaker = (input.speakers || []).find((s) => s.speakerKey === target.speakerKey);
    const familiar = Boolean(target.isOwner || (speaker && speaker.messageCount >= 2));
    addLabel(labelMap, 'banter', familiar || topicMsgs.length >= 2 ? 0.84 : 0.72, '群内调侃/接梗语境');
    addLabel(labelMap, 'joking', 0.7, '轻度玩笑语气');
  } else if (playfulMatch && !distressMatch && !selfPositive) {
    addLabel(labelMap, 'joking', 0.76, '玩笑/起哄表达');
  }

  // 7. Explicit / Implicit help vs Casual sharing (no advice needed) vs Serious statement
  const explicitHelp = EXPLICIT_HELP_RE.test(text);
  const implicitHelp = !explicitHelp && (IMPLICIT_HELP_RE.test(text) || INDIRECT_REQ_RE.test(text) || (supportMatch && !playfulMatch));
  const looksLikeCasualSharing = !explicitHelp
    && !implicitHelp
    && !distressMatch
    && !selfDepMatch
    && !hasQuestionMark
    && !genuineQ
    && !rhetorical
    && !FORMAL_SERIOUS_RE.test(text)
    && !labelMap.has('sarcasm')
    && !labelMap.has('irony')
    && !labelMap.has('banter')
    && !labelMap.has('joking')
    && (CASUAL_SHARING_RE.test(text) || (labelMap.size === 0 && text.replace(/[\s，。！？,.!?~～…]+/g, '').length >= 4));

  if (explicitHelp) {
    addLabel(labelMap, 'explicit_help_request', 0.9, '明确请求协助或给方案');
    addLabel(labelMap, 'seeking_support', 0.85, '明确求助信号');
  } else if (implicitHelp) {
    addLabel(labelMap, 'implicit_help_request', 0.82, '存在较明确的隐含求助/纠结信号');
  } else if (looksLikeCasualSharing) {
    addLabel(labelMap, 'casual_sharing', 0.86, '纯粹分享日常近况，无求助或提问');
    addLabel(labelMap, 'no_advice_needed', 0.82, '未请求建议或任务拆解');
  }

  if (SERIOUS_FACT_RE.test(text) && !looksLikeCasualSharing && !labelMap.has('sarcasm') && !labelMap.has('irony') && !labelMap.has('joking')) {
    addLabel(labelMap, 'serious_statement', 0.82, '包含正式事实/事件陈述');
  } else if (supportMatch && !playfulMatch && !labelMap.has('seeking_support')) {
    addLabel(labelMap, 'seeking_support', 0.76, '明确寻求帮助或说明');
  }

  const labels = [...labelMap.values()].sort((a, b) => b.confidence - a.confidence);
  const topConfidence = labels[0]?.confidence ?? 0;
  const uncertain = labels.length === 0 || topConfidence < 0.55;

  return {
    labels,
    primaryIntent: labels[0]?.label || 'uncertain',
    targetScope,
    confidence: topConfidence,
    uncertain,
    reasons: labels.length
      ? labels.slice(0, 3).map((l) => `${l.label}(${l.confidence}): ${l.evidence}`)
      : ['语用特征不显著，置信度不足'],
  };
}

export default analyzePragmatics;
