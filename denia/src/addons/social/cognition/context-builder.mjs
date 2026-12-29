/**
 * Context Builder: Shared Core + Private/Group Mode Adapter.
 * When disabled or in Private Mode, acts as a zero-overhead pass-through so
 * existing private chat behavior is never altered.
 */

import { trackSpeakers } from './speaker-tracker.mjs';
import { trackTopics } from './topic-tracker.mjs';
import { analyzePragmatics } from './pragmatic-analyzer.mjs';
import { decideResponsePolicy } from './response-policy.mjs';
import { filterGroupMemories, guardGroupText } from './privacy-guard.mjs';
import { updateOfferStateOnUserTurn, buildOfferPromptHint } from './offer-tracker.mjs';
import { selectAdaptiveReasoning } from './adaptive-reasoning.mjs';

/**
 * Build Group Social Cognition context and prompt block.
 * @param {object} input
 * @param {string} input.conversationKey
 * @param {boolean} [input.isGroup]
 * @param {Array<object>} [input.messages]
 * @param {string[]} [input.selfNames]
 * @param {string} [input.selfId]
 * @param {string} [input.ownerQQ]
 * @param {string} [input.speechMode]
 * @param {Array<object>} [input.memoryRecords]
 * @param {Array<object>} [input.privateFacts]
 * @param {object} [input.config]
 */
export function buildGroupSocialCognition(input = {}) {
  const cfg = input.config || {};
  const enabled = cfg.enabled !== false;
  const privatePragmaticsEnabled = cfg.privatePragmatics?.enabled === true;
  const casualAckEnabled = cfg.casualAck?.enabled === true;
  const lastOfferTrackingEnabled = cfg.lastOfferTracking?.enabled === true;
  const adaptiveReasoningEnabled = cfg.adaptiveReasoning?.enabled === true;
  const key = String(input.conversationKey ?? '');
  const isGroup = input.isGroup !== undefined ? Boolean(input.isGroup) : key.startsWith('group:');

  // Private Mode: strict pass-through unless privatePragmatics.enabled === true
  if (!isGroup && !privatePragmaticsEnabled) {
    return {
      enabled: false,
      mode: 'private',
      promptBlock: '',
      speakers: null,
      topics: null,
      pragmatics: null,
      policy: null,
      privacy: null,
      offerState: input.lastOfferState ?? null,
      reasoning: null,
    };
  }
  if (isGroup && !enabled) {
    return {
      enabled: false,
      mode: 'group',
      promptBlock: '',
      speakers: null,
      topics: null,
      pragmatics: null,
      policy: null,
      privacy: null,
      offerState: input.lastOfferState ?? null,
      reasoning: null,
    };
  }

  // Lightweight Private Pragmatics Path (no speakerTracker, no topicTracker, no public memory filter)
  if (!isGroup && privatePragmaticsEnabled) {
    const rawMessages = (Array.isArray(input.messages) ? input.messages : []).slice(-10).map((m, idx) => ({
      ...m,
      messageId: m?.messageId || `priv-${idx}`,
      addressedToDenia: !m?.isSelf,
      speakerKey: m?.isSelf ? 'self' : String(m?.userId || 'user'),
      senderName: m?.senderName || m?.sender || '对方',
    }));
    const targetMessage = rawMessages.slice().reverse().find((m) => !m.isSelf) || null;
    const pragmatics = analyzePragmatics({
      messages: rawMessages,
      targetMessage,
      speakers: [],
    });
    const policy = decideResponsePolicy({
      pragmatics,
      topicState: {},
      targetMessage,
      speechMode: 'normal',
      isPrivate: true,
      casualAckEnabled,
    });
    const nextOfferState = lastOfferTrackingEnabled
      ? updateOfferStateOnUserTurn(input.lastOfferState, targetMessage?.plain || targetMessage?.text || '', {
        turnIndex: input.turnIndex || 0,
        now: input.now || Date.now(),
        topicChanged: false,
      })
      : (input.lastOfferState ?? null);
    const offerHint = lastOfferTrackingEnabled ? buildOfferPromptHint(nextOfferState) : '';
    const reasoning = selectAdaptiveReasoning({
      enabled: adaptiveReasoningEnabled,
      scene: input.scene || 'daily',
      pragmatics,
      defaultEffort: input.defaultEffort || 'max',
    });

    const lines = ['【轻量社交语用】'];
    if (pragmatics.labels.length) {
      lines.push(`- 语用识别：${pragmatics.labels.slice(0, 3).map((l) => `${l.label}(${l.confidence})`).join(' + ')}`);
    } else {
      lines.push('- 语用识别：uncertain（自然回应表面内容，勿强行解读潜台词）');
    }
    lines.push(`- 应对建议 [${policy.action}/${policy.stance}]：${policy.instruction}`);
    if (offerHint) lines.push(`- ${offerHint}`);

    return {
      enabled: true,
      mode: 'private',
      promptBlock: `${lines.join('\n')}\n\n`,
      speakers: null,
      topics: null,
      pragmatics,
      policy,
      privacy: null,
      offerState: nextOfferState,
      reasoning,
    };
  }

  const windowSize = Math.max(10, Math.min(50, Number(cfg.windowSize) || 30));
  const rawMessages = (Array.isArray(input.messages) ? input.messages : []).slice(-windowSize);

  const speakerState = trackSpeakers(rawMessages, {
    selfNames: input.selfNames,
    selfId: input.selfId,
    ownerQQ: input.ownerQQ,
  });

  const topicState = trackTopics(speakerState.messages, {
    topicGapMs: cfg.topicGapMs,
  });

  const targetMessage = topicState.messages.slice().reverse().find((m) => !m.isSelf) || null;
  const pragmatics = analyzePragmatics({
    messages: topicState.messages,
    targetMessage,
    speakers: speakerState.speakers,
  });

  const policy = decideResponsePolicy({
    pragmatics,
    topicState,
    targetMessage,
    speechMode: input.speechMode || 'normal',
    isPrivate: false,
    casualAckEnabled,
  });

  const nextOfferState = lastOfferTrackingEnabled
    ? updateOfferStateOnUserTurn(input.lastOfferState, targetMessage?.plain || targetMessage?.text || '', {
      turnIndex: input.turnIndex || 0,
      now: input.now || Date.now(),
      topicChanged: Boolean(topicState.topicSwitch),
    })
    : (input.lastOfferState ?? null);
  const offerHint = lastOfferTrackingEnabled ? buildOfferPromptHint(nextOfferState) : '';
  const reasoning = selectAdaptiveReasoning({
    enabled: adaptiveReasoningEnabled,
    scene: input.scene || 'daily',
    pragmatics,
    defaultEffort: input.defaultEffort || 'max',
  });

  const memoryFilter = filterGroupMemories(input.memoryRecords, { conversationKey: key });
  const privacyCheck = guardGroupText('', input.privateFacts);

  const lines = [];
  lines.push('【群聊社交认知】');
  if (targetMessage) {
    const replyInfo = targetMessage.replyTarget?.senderName
      ? ` -> 回复 ${targetMessage.replyTarget.isSelf ? '你(Denia)' : targetMessage.replyTarget.senderName}`
      : '';
    lines.push(`- 发言人：${targetMessage.senderName}${targetMessage.userId ? `(${targetMessage.userId})` : ''}${replyInfo}｜指向范围：${pragmatics.targetScope}`);
  }
  if (topicState.primaryTopic) {
    const secCount = topicState.secondaryTopics.length;
    const topicFlags = [];
    if (topicState.topicSwitch) topicFlags.push('话题切换');
    if (topicState.reopenedTopic) topicFlags.push('旧话题重提');
    if (secCount > 0) topicFlags.push(`另有 ${secCount} 个并行次话题勿混淆`);
    lines.push(`- 当前主话题：${topicState.primaryTopic.topicId}（参与者 ${topicState.primaryTopic.participants.length} 人${topicFlags.length ? `；${topicFlags.join('、')}` : ''}）`);
  }
  if (pragmatics.labels.length) {
    const labelStr = pragmatics.labels.slice(0, 3).map((l) => `${l.label}(${l.confidence})`).join(' + ');
    lines.push(`- 语用识别：${labelStr}${pragmatics.uncertain ? ' [置信度不足/uncertain]' : ''}`);
  } else {
    lines.push('- 语用识别：uncertain（置信度不足，勿强行脑补潜台词）');
  }
  lines.push(`- 应对建议 [${policy.action}/${policy.stance}]：${policy.instruction}`);
  if (offerHint) lines.push(`- ${offerHint}`);
  lines.push(`- ${privacyCheck.boundaryNotice}`);

  return {
    enabled: true,
    mode: 'group',
    promptBlock: `${lines.join('\n')}\n\n`,
    speakers: speakerState,
    topics: topicState,
    pragmatics,
    policy,
    privacy: {
      allowedMemoryCount: memoryFilter.allowed.length,
      blockedMemoryCount: memoryFilter.blocked.length,
      allowedMemories: memoryFilter.allowed,
      blockedMemories: memoryFilter.blocked,
    },
    offerState: nextOfferState,
    reasoning,
  };
}

export default buildGroupSocialCognition;
