/**
 * Topic Tracker: segments concurrent group chat messages into distinct short-term
 * topic threads using reply chains, time proximity, participant overlap, and lexical cues.
 * Prevents unrelated concurrent conversations from being merged into a single context.
 */

const DEFAULT_TOPIC_GAP_MS = 10 * 60 * 1000;
const CLOSURE_RE = /^(?:嗯+|哦+|好+|行+|收到|晚安|下了|拜拜|再见|睡了|先这样|散了)[。.!！~～]*$/;

const STOP_BIGRAMS = new Set([
  '什么', '怎么', '这个', '那个', '就是', '不是', '没有', '可以', '真的', '觉得',
  '哈哈', '你们', '我们', '他们', '自己', '现在', '今天', '明天', '昨天', '一下',
]);

function extractKeywords(text) {
  const clean = String(text ?? '')
    .replace(/\[引用[^\]]*\]/g, ' ')
    .replace(/@[^\s@，。！？,!?：:]+/g, ' ')
    .toLowerCase();
  const tokens = new Set();
  const ascii = clean.match(/[a-z0-9_]{2,}/g) || [];
  for (const w of ascii) tokens.add(w);

  const cjkRuns = clean.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    if (run.length <= 4) tokens.add(run);
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      if (!STOP_BIGRAMS.has(bg)) tokens.add(bg);
    }
  }
  return tokens;
}

function overlapSimilarity(msgKeywords, topicKeywords) {
  if (!msgKeywords.size || !topicKeywords.size) return 0;
  let inter = 0;
  for (const item of msgKeywords) {
    if (topicKeywords.has(item)) inter += 1;
  }
  return inter / Math.min(msgKeywords.size, topicKeywords.size);
}

/**
 * Segment speaker-tracked messages into topic threads.
 * @param {Array<object>} trackedMessages Output of trackSpeakers().messages
 * @param {object} [opts]
 * @param {number} [opts.topicGapMs]
 */
export function trackTopics(trackedMessages, opts = {}) {
  const list = Array.isArray(trackedMessages) ? trackedMessages : [];
  const topicGapMs = Math.max(60_000, Number(opts.topicGapMs) || DEFAULT_TOPIC_GAP_MS);

  const topics = [];
  const msgToTopic = new Map();
  let previousPrimaryTopicId = null;

  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    const keywords = extractKeywords(msg.plain || msg.text);
    const ts = Number(msg.timestamp) || 0;

    let assignedTopic = null;
    let reopened = false;

    // 1. Explicit reply chain binds directly to the replied message's topic.
    if (msg.replyTarget?.messageId && msgToTopic.has(msg.replyTarget.messageId)) {
      const targetTopicId = msgToTopic.get(msg.replyTarget.messageId);
      assignedTopic = topics.find((t) => t.topicId === targetTopicId) || null;
      if (assignedTopic && assignedTopic.closed) {
        assignedTopic.closed = false;
        reopened = true;
      }
    }

    // 2. Explicit @ target to another participant binds to their most recent active topic if lexically compatible.
    if (!assignedTopic && msg.atTargets?.length) {
      for (const at of msg.atTargets) {
        if (at.isSelf) continue;
        const targetKey = at.userId ? `uid:${at.userId}` : `name:${at.name}`;
        const candidate = [...topics].reverse().find(
          (t) => t.participants.has(targetKey) && (!ts || !t.lastTimestamp || ts - t.lastTimestamp <= topicGapMs)
        );
        if (candidate) {
          const sim = overlapSimilarity(keywords, candidate.keywords);
          if (sim >= 0.15 || keywords.size <= 2) {
            assignedTopic = candidate;
            break;
          }
        }
      }
    }

    // 3. Score against active (and recently closed) topics by lexical overlap + participant continuity + time proximity.
    if (!assignedTopic) {
      let bestTopic = null;
      let bestScore = 0;
      for (let ti = topics.length - 1; ti >= 0; ti -= 1) {
        const topic = topics[ti];
        const gap = ts && topic.lastTimestamp ? Math.max(0, ts - topic.lastTimestamp) : 0;
        if (gap > topicGapMs * 3) continue;

        const sim = overlapSimilarity(keywords, topic.keywords);
        const sameParticipant = topic.participants.has(msg.speakerKey);
        const isImmediatePrev = i > 0 && msgToTopic.get(list[i - 1].messageId) === topic.topicId;

        let score = sim * 1.0;
        if (!topic.closed && gap <= topicGapMs) {
          if (sameParticipant && isImmediatePrev && gap <= 120_000 && sim >= 0.1) score += 0.25;
          // Short conversational backchannels ("哈哈", "真的吗") attach to the immediately preceding active topic.
          if (isImmediatePrev && keywords.size <= 2 && gap <= 120_000) score += 0.35;
          // Reply to Denia without explicit quote attaches to latest topic where Denia participated.
          if (msg.addressedToDenia && topic.participants.has('self') && gap <= 180_000) score += 0.25;
        }
        if (sim >= 0.35 && topic.closed) {
          score += 0.2;
        }

        if (score > bestScore) {
          bestScore = score;
          bestTopic = topic;
        }
      }

      if (bestTopic && bestScore >= 0.25) {
        assignedTopic = bestTopic;
        if (assignedTopic.closed) {
          assignedTopic.closed = false;
          reopened = true;
        }
      }
    }

    // 4. Start a new topic thread if no match.
    if (!assignedTopic) {
      const topicId = `topic_${topics.length + 1}`;
      assignedTopic = {
        topicId,
        label: (msg.plain || msg.text || '').slice(0, 24) || '新话题',
        participants: new Set(),
        keywords: new Set(),
        messageIds: [],
        firstTimestamp: ts,
        lastTimestamp: ts,
        closed: false,
        reopenCount: 0,
      };
      topics.push(assignedTopic);
    }

    if (reopened) assignedTopic.reopenCount += 1;
    assignedTopic.participants.add(msg.speakerKey);
    for (const kw of keywords) assignedTopic.keywords.add(kw);
    assignedTopic.messageIds.push(msg.messageId);
    if (ts) assignedTopic.lastTimestamp = Math.max(assignedTopic.lastTimestamp, ts);
    if (CLOSURE_RE.test(String(msg.plain || '').trim()) && assignedTopic.messageIds.length >= 2) {
      assignedTopic.closed = true;
    }

    msgToTopic.set(msg.messageId, assignedTopic.topicId);
    msg.topicId = assignedTopic.topicId;
    msg.reopenedTopic = reopened;

    if (i < list.length - 1) {
      previousPrimaryTopicId = assignedTopic.topicId;
    }
  }

  const latestMsg = list[list.length - 1] || null;
  const primaryTopicId = latestMsg?.topicId || (topics[topics.length - 1]?.topicId ?? null);
  const topicSwitch = Boolean(
    primaryTopicId && previousPrimaryTopicId && primaryTopicId !== previousPrimaryTopicId && !latestMsg?.reopenedTopic
  );

  const serializedTopics = topics.map((t) => ({
    topicId: t.topicId,
    label: t.label,
    participants: [...t.participants],
    messageIds: t.messageIds,
    messageCount: t.messageIds.length,
    firstTimestamp: t.firstTimestamp,
    lastTimestamp: t.lastTimestamp,
    closed: t.closed,
    reopened: t.reopenCount > 0,
  }));

  const primaryTopic = serializedTopics.find((t) => t.topicId === primaryTopicId) || null;
  const secondaryTopics = serializedTopics.filter((t) => t.topicId !== primaryTopicId && !t.closed);
  const closedTopics = serializedTopics.filter((t) => t.closed);

  return {
    topics: serializedTopics,
    primaryTopic,
    secondaryTopics,
    closedTopics,
    topicSwitch,
    reopenedTopic: Boolean(latestMsg?.reopenedTopic),
    messages: list,
  };
}

export default trackTopics;
