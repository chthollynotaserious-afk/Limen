/**
 * Speaker Tracker: identifies group participants, reply relationships, @ targets,
 * and whether each message is directed at Denia or among group peers.
 * Never merges distinct userIds even if display names collide.
 */

function escapeRegex(str) {
  return String(str ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeText(msg) {
  return String(msg?.message_content ?? msg?.text ?? msg?.plain ?? '').trim();
}

function normalizePlain(msg) {
  return String(msg?.plain ?? msg?.message_content ?? msg?.text ?? '').trim();
}

function extractInlineQuote(text) {
  const m = /^\[引用\s+([^：:\]]+)[：:]([^\]]*)\]/.exec(String(text ?? '').trim());
  if (!m) return null;
  return { senderName: m[1].trim(), snippet: m[2].trim() };
}

function extractAtNames(text) {
  const names = [];
  const re = /@([^\s@，。！？,!?：:]+)/g;
  let match;
  while ((match = re.exec(String(text ?? ''))) !== null) {
    if (match[1]) names.push(match[1].trim());
  }
  return [...new Set(names)];
}

/**
 * Derive a stable speaker key. Uses userId whenever available so two users
 * with identical nicknames are never merged.
 */
export function resolveSpeakerIdentity(msg) {
  if (!msg || typeof msg !== 'object') {
    return { speakerKey: 'unknown', userId: '', senderName: '未知', isSelf: false, isOwner: false };
  }
  const isSelf = Boolean(msg.isSelf);
  if (isSelf) {
    return {
      speakerKey: 'self',
      userId: String(msg.sender_id ?? msg.userId ?? 'self'),
      senderName: String(msg.sender_name ?? msg.sender ?? 'Denia'),
      isSelf: true,
      isOwner: false,
    };
  }
  const userId = String(msg.sender_id ?? msg.userId ?? '').trim();
  const senderName = String(msg.sender_name ?? msg.sender ?? (userId || '未知')).trim();
  const speakerKey = userId ? `uid:${userId}` : `name:${senderName}`;
  return {
    speakerKey,
    userId,
    senderName,
    isSelf: false,
    isOwner: Boolean(msg.isOwner),
  };
}

/**
 * Track speakers, reply targets, @ mentions, and relevance to Denia across a message window.
 * @param {Array<object>} messages Chronologically ordered (oldest -> newest)
 * @param {object} [opts]
 * @param {string[]} [opts.selfNames]
 * @param {string} [opts.selfId]
 * @param {string} [opts.ownerQQ]
 */
export function trackSpeakers(messages, opts = {}) {
  const list = Array.isArray(messages) ? messages.filter((m) => m && typeof m === 'object') : [];
  const selfNames = (Array.isArray(opts.selfNames) && opts.selfNames.length ? opts.selfNames : ['Denia'])
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const selfId = String(opts.selfId ?? '').trim();
  const ownerQQ = String(opts.ownerQQ ?? '').trim();

  const byMessageId = new Map();
  const speakersMap = new Map();
  const annotated = [];

  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    const identity = resolveSpeakerIdentity(msg);
    const text = normalizeText(msg);
    const plain = normalizePlain(msg);
    const messageId = String(msg.message_id ?? msg.messageId ?? msg.seq ?? `idx:${i}`);
    const timestamp = Number(msg.timestamp ?? msg.time ?? 0) || 0;

    let replyTarget = null;
    const rawReply = msg.reply_to ?? msg.replyTo;
    if (rawReply && typeof rawReply === 'object') {
      const targetMsg = rawReply.messageId ? byMessageId.get(String(rawReply.messageId)) : null;
      const targetUserId = String(rawReply.userId ?? rawReply.senderId ?? targetMsg?.userId ?? '').trim();
      const targetName = String(rawReply.senderName ?? rawReply.sender ?? targetMsg?.senderName ?? '').trim();
      const targetIsSelf = Boolean(
        rawReply.isSelf
        || msg.quoteTargetIsSelf
        || (selfId && targetUserId && targetUserId === selfId)
        || (targetName && selfNames.some((n) => n.toLowerCase() === targetName.toLowerCase()))
      );
      replyTarget = {
        messageId: rawReply.messageId ? String(rawReply.messageId) : (targetMsg?.messageId ?? null),
        userId: targetUserId || null,
        senderName: targetName || null,
        speakerKey: targetIsSelf ? 'self' : (targetUserId ? `uid:${targetUserId}` : (targetName ? `name:${targetName}` : null)),
        isSelf: targetIsSelf,
      };
    } else if (typeof rawReply === 'string' && rawReply.trim()) {
      const targetMsg = byMessageId.get(rawReply.trim());
      if (targetMsg) {
        replyTarget = {
          messageId: targetMsg.messageId,
          userId: targetMsg.userId || null,
          senderName: targetMsg.senderName || null,
          speakerKey: targetMsg.speakerKey,
          isSelf: targetMsg.isSelf,
        };
      }
    } else {
      const inline = extractInlineQuote(text);
      if (inline) {
        const targetIsSelf = Boolean(msg.quoteTargetIsSelf)
          || selfNames.some((n) => n.toLowerCase() === inline.senderName.toLowerCase());
        const matchedPrev = [...annotated].reverse().find(
          (prev) => prev.senderName === inline.senderName || (targetIsSelf && prev.isSelf)
        );
        replyTarget = {
          messageId: matchedPrev?.messageId ?? null,
          userId: matchedPrev?.userId ?? null,
          senderName: inline.senderName,
          speakerKey: targetIsSelf ? 'self' : (matchedPrev?.speakerKey ?? `name:${inline.senderName}`),
          isSelf: targetIsSelf,
        };
      } else if (msg.quoteTargetIsSelf) {
        replyTarget = {
          messageId: null,
          userId: selfId || null,
          senderName: selfNames[0] || 'Denia',
          speakerKey: 'self',
          isSelf: true,
        };
      }
    }

    const structuredAts = Array.isArray(msg.at_targets ?? msg.atTargets) ? (msg.at_targets ?? msg.atTargets) : [];
    const atTargets = [];
    const seenAt = new Set();
    for (const item of structuredAts) {
      if (!item) continue;
      const uid = String(item.userId ?? item.qq ?? '').trim();
      const name = String(item.name ?? item.senderName ?? uid).trim();
      const isAtSelf = Boolean(
        item.isSelf
        || (selfId && uid && uid === selfId)
        || selfNames.some((n) => n.toLowerCase() === name.toLowerCase())
      );
      const dedupeKey = uid ? `uid:${uid}` : `name:${name}`;
      if (!seenAt.has(dedupeKey)) {
        seenAt.add(dedupeKey);
        atTargets.push({ userId: uid || null, name, isSelf: isAtSelf });
      }
    }
    for (const name of extractAtNames(plain)) {
      if (name === '全体成员') continue;
      const isAtSelf = selfNames.some((n) => n.toLowerCase() === name.toLowerCase());
      const matchedSpeaker = [...speakersMap.values()].find((s) => s.senderName === name);
      const uid = matchedSpeaker?.userId || (isAtSelf ? selfId : '') || null;
      const dedupeKey = uid ? `uid:${uid}` : `name:${name}`;
      if (!seenAt.has(dedupeKey)) {
        seenAt.add(dedupeKey);
        atTargets.push({ userId: uid, name, isSelf: isAtSelf });
      }
    }

    const atSelf = atTargets.some((t) => t.isSelf);
    const atOther = atTargets.some((t) => !t.isSelf);
    const nameMentionSelf = selfNames.some((n) => {
      if (!n) return false;
      return new RegExp(`(?:^|[\\s，。！？,!?@])${escapeRegex(n)}(?:$|[\\s，。！？,!?：:])`, 'i').test(plain)
        || plain.toLowerCase().includes(n.toLowerCase());
    });

    let addressMode = 'none';
    let addressedToDenia = false;
    if (!identity.isSelf) {
      if (atSelf) {
        addressedToDenia = true;
        addressMode = 'at_self';
      } else if (replyTarget?.isSelf) {
        addressedToDenia = true;
        addressMode = 'reply_to_self';
      } else if (nameMentionSelf && !atOther) {
        addressedToDenia = true;
        addressMode = 'name_mention';
      } else if (replyTarget && !replyTarget.isSelf) {
        addressMode = 'reply_to_other';
      } else if (atOther) {
        addressMode = 'at_other';
      }
    }

    let relevanceScore = 0;
    if (!identity.isSelf) {
      if (addressedToDenia) relevanceScore = 0.95;
      else if (addressMode === 'reply_to_other' || addressMode === 'at_other') relevanceScore = 0.25;
      else relevanceScore = 0.5;
      if (ownerQQ && identity.userId === ownerQQ) relevanceScore = Math.min(1, relevanceScore + 0.1);
    }

    const record = {
      index: i,
      messageId,
      seq: msg.seq ?? null,
      timestamp,
      speakerKey: identity.speakerKey,
      userId: identity.userId,
      senderName: identity.senderName,
      isSelf: identity.isSelf,
      isOwner: identity.isOwner || Boolean(ownerQQ && identity.userId === ownerQQ),
      text,
      plain,
      replyTarget,
      atTargets,
      addressedToDenia,
      addressMode,
      relevanceScore,
    };

    byMessageId.set(messageId, record);
    if (!identity.isSelf) {
      const prev = speakersMap.get(identity.speakerKey) || {
        speakerKey: identity.speakerKey,
        userId: identity.userId,
        senderName: identity.senderName,
        isOwner: record.isOwner,
        messageCount: 0,
        lastMessageIndex: i,
        lastTimestamp: timestamp,
        interactedWith: new Set(),
        addressedDeniaCount: 0,
      };
      prev.messageCount += 1;
      prev.lastMessageIndex = i;
      prev.lastTimestamp = Math.max(prev.lastTimestamp, timestamp);
      if (replyTarget?.speakerKey && replyTarget.speakerKey !== identity.speakerKey) {
        prev.interactedWith.add(replyTarget.speakerKey);
      }
      for (const at of atTargets) {
        prev.interactedWith.add(at.isSelf ? 'self' : (at.userId ? `uid:${at.userId}` : `name:${at.name}`));
      }
      if (addressedToDenia) prev.addressedDeniaCount += 1;
      speakersMap.set(identity.speakerKey, prev);
    }
    annotated.push(record);
  }

  const speakers = [...speakersMap.values()].map((s) => ({
    ...s,
    interactedWith: [...s.interactedWith],
  }));
  const latestHuman = [...annotated].reverse().find((m) => !m.isSelf) || null;

  return {
    messages: annotated,
    speakers,
    latestHuman,
    participantCount: speakers.length,
  };
}

export default trackSpeakers;
