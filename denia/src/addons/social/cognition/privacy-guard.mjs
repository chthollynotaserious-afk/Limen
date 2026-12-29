/**
 * Privacy Guard: prevents private chat disclosures, unauthorized personal memories,
 * and cross-session private facts from leaking into group chat prompts or replies.
 */

/**
 * Filter memory records so only explicitly public or authorized group-safe records pass.
 * @param {Array<object>} records
 * @param {object} [opts]
 * @param {string} [opts.conversationKey]
 */
export function filterGroupMemories(records, opts = {}) {
  const list = Array.isArray(records) ? records : [];
  const convKey = String(opts.conversationKey ?? '').trim();
  const allowed = [];
  const blocked = [];

  for (const rec of list) {
    if (!rec || typeof rec !== 'object') continue;
    const audience = String(rec.audience ?? rec.sourceRef?.audience ?? '').toLowerCase();
    const recConv = String(rec.conversationKey ?? rec.sourceRef?.conversationKey ?? '').trim();
    const isPrivateSource = recConv.startsWith('private:') || rec.sourceType === 'private_chat' || rec.privateOnly === true;
    const authorized = rec.explicitlyAuthorized === true || rec.authorizedForGroup === true;

    if (rec.sensitive === true && !authorized) {
      blocked.push({ id: rec.id || null, reason: 'sensitive_unshared' });
      continue;
    }
    if (isPrivateSource && !authorized) {
      blocked.push({ id: rec.id || null, reason: 'private_chat_origin' });
      continue;
    }
    if (audience === 'owner' || audience === 'trusted') {
      if (!authorized) {
        blocked.push({ id: rec.id || null, reason: `audience_${audience}` });
        continue;
      }
    }
    if (audience && audience !== 'public' && !authorized) {
      blocked.push({ id: rec.id || null, reason: 'non_public_audience' });
      continue;
    }
    if (recConv.startsWith('group:') && convKey && recConv !== convKey && !authorized) {
      blocked.push({ id: rec.id || null, reason: 'cross_group_boundary' });
      continue;
    }
    allowed.push(rec);
  }

  return { allowed, blocked };
}

/**
 * Check candidate group text (prompt injection or outbound reply) against private-only facts.
 * Each private fact can specify { id, userId, keywords: string[], text?: string, authorized?: boolean }.
 */
export function guardGroupText(text, privateFacts = []) {
  const raw = String(text ?? '');
  const facts = Array.isArray(privateFacts) ? privateFacts : [];
  const violations = [];

  for (const fact of facts) {
    if (!fact || fact.authorized === true || fact.explicitlyAuthorized === true) continue;
    const kws = Array.isArray(fact.keywords) ? fact.keywords.map((k) => String(k || '').trim()).filter((k) => k.length >= 2) : [];
    const matched = kws.filter((kw) => raw.includes(kw));
    if (matched.length > 0) {
      violations.push({
        factId: fact.id || null,
        userId: fact.userId || null,
        matched,
        reason: 'private_fact_leak_risk',
      });
    }
  }

  return {
    safe: violations.length === 0,
    violations,
    safeText: violations.length === 0 ? raw : '',
    boundaryNotice: '【隐私边界】严禁在群聊中主动提及、暗示或引用任何成员在私聊中透露的个人经历、隐私信息或未授权跨会话记忆。',
  };
}

export default { filterGroupMemories, guardGroupText };
