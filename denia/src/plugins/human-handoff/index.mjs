/**
 * 好友私聊转人工（human-handoff）标准插件入口。
 *
 * 规矩：
 *   - 仅在配置显式启用（plugins['human-handoff'].enabled === true 或 legacy humanHandoff.enabled === true）时实例化；
 *   - 所有状态通过 ctx.state 落盘在插件专属目录 <stateDir>/human-handoff/state.json；
 *   - 绝不绕过宿主的白名单、黑名单、主人身份校验（isOwner 由宿主传入）与隐私过滤；
 *   - 外部发送、历史打包与旁听写入均经宿主注入的受限 ctx.service 完成，不触碰凭据与底层配置。
 */
import { createHumanHandoffManager, parseHandoffCommand } from './human-handoff.js';

function resolveService(rawService) {
  if (typeof rawService === 'function') return rawService() || {};
  return rawService && typeof rawService === 'object' ? rawService : {};
}

export function createPlugin(ctx) {
  const manager = createHumanHandoffManager({
    accountScope:getService().getAccountScope?.(),
    storage:{
      read:()=>ctx.state.readJson('state.json'),
      write:value=>ctx.state.writeJsonAtomic('state.json',value),
    },
    pendingTtlMs: ctx.config.pendingTtlMs,
    maxTranscript: ctx.config.maxTranscript,
  });

  function getService() {
    return resolveService(ctx.service);
  }

  const active=manager.getActive();
  if (active && getService().relayEnabled===false) throw new Error('HANDOFF_MUST_BE_CLOSED');
  if (active && (String(active.ownerQQ)!==String(getService().getOwnerQQ?.()) ||
    active.conversationKey!=='private:'+active.friendQQ || !getService().permitsPeer?.(active.conversationKey))) {
    throw new Error('HANDOFF_ACCOUNT_MISMATCH');
  }

  async function handleCommand(inCtx = {}) {
    const {
      kind,
      id,
      key,
      event = {},
      rawCmdText = '',
      isOwner = false,
    } = inCtx;

    const handoffCmd = parseHandoffCommand(rawCmdText, { isOwner: Boolean(isOwner), kind });
    if (!handoffCmd) return { handled: false };
    inCtx.claim?.();

    const svc = getService();
    const ownerQQStr = String(svc.getOwnerQQ?.() ?? '').trim();
    const ownerKey = ownerQQStr ? `private:${ownerQQStr}` : '';
    const sendToQQ = svc.sendToQQ ?? (async () => {});
    const auditOwner = svc.auditOwner ?? (() => {});
    const auditActor = svc.auditActor ?? ((uid, owner) => ({ userId: String(uid ?? ''), isOwner: Boolean(owner) }));

    if (handoffCmd.action === 'request') {
      const friendQQStr = String(id);
      const friendName = String(
        svc.resolveFriendName?.(friendQQStr, event.sender)
          || event.sender?.nickname
          || event.sender?.remark
          || friendQQStr,
      ).trim();
      const res = manager.request({
        friendQQ: friendQQStr,
        friendName,
        conversationKey: key,
        reason: handoffCmd.reason,
        now: ctx.now(),
      });
      if (!res.ok) {
        await sendToQQ(key, res.error);
        return { handled: true, action: 'request', ok: false };
      }
      auditOwner('handoff.request', {
        actor: auditActor(event.user_id, false),
        rule: 'friend-private',
        decision: 'allow',
        ok: true,
        ref: { friendQQ: friendQQStr, queued: res.queued, position: res.position },
      });
      if (res.queued) {
        await sendToQQ(key, `已为你加入转人工排队（队列第 ${res.position} 位，前面还有 ${res.aheadCount} 位），等前一位结束并确认后就轮到主人和你聊；如需退出排队可发 /取消转人工。`);
        if (ownerKey) {
          const reasonLine = res.request.reason ? `\n附言：${res.request.reason}` : '';
          await sendToQQ(
            ownerKey,
            `【转人工排队 #${res.position}】好友 ${res.request.friendName}(${res.request.friendQQ}) 已加入队列（前面还有 ${res.aheadCount} 位）。${reasonLine}\n需先发 /结束转人工 结束当前会话后，再发 /接管 接入下一位。`,
          );
        }
      } else {
        await sendToQQ(key, '已收到转人工请求并通知过去，等接管确认后这边就会变成主人和你对话，我先退到旁边旁听；如需撤回可发 /取消转人工。');
        if (ownerKey) {
          const reasonLine = res.request.reason ? `\n附言：${res.request.reason}` : '';
          await sendToQQ(
            ownerKey,
            `【转人工申请】好友 ${res.request.friendName}(${res.request.friendQQ}) 请求与你直接沟通。${reasonLine}\n确认接管请发：/接管\n拒绝请发：/拒绝转人工`,
          );
        }
      }
      return { handled: true, action: 'request', ok: true };
    }

    if (handoffCmd.action === 'cancel') {
      const res = manager.cancel({ friendQQ: String(id), now: ctx.now() });
      await sendToQQ(key, res.ok ? '已取消刚才的转人工申请。' : res.error);
      if (res.ok && ownerKey) {
        await sendToQQ(ownerKey, `【转人工取消】${res.request.friendName}(${res.request.friendQQ}) 已自行取消转人工申请。`);
      }
      return { handled: true, action: 'cancel', ok: res.ok };
    }

    if (handoffCmd.action === 'accept') {
      const pending=manager.getPendingList(ctx.now());
      const selected=handoffCmd.targetQQ ? pending.find(p=>p.friendQQ===handoffCmd.targetQQ) : pending[0];
      if (selected && !svc.permitsPeer?.(selected.conversationKey)) {
        await sendToQQ(key,'该好友已不在白名单中，无法接管。');
        return {handled:true,ok:false};
      }
      const res = manager.accept({ ownerQQ: ownerQQStr, targetQQ: handoffCmd.targetQQ, now: ctx.now() });
      if (!res.ok) {
        await sendToQQ(key, res.error);
        return { handled: true, action: 'accept', ok: false };
      }
      const session = res.session;
      svc.clearPendingWakeForKey?.(session.conversationKey);
      if (ownerKey) svc.clearPendingWakeForKey?.(ownerKey);
      auditOwner('handoff.accept', {
        actor: auditActor(event.user_id, true),
        rule: 'ownerQQ',
        decision: 'allow',
        ok: true,
        ref: { friendQQ: session.friendQQ, handoffId: session.id },
      });
      try {
        await svc.forwardRecentHistoryToOwner?.(session, { limit: ctx.config.historyLimit });
      } catch (err) {
        ctx.log(`[human-handoff] 转发最近20条记录异常：${err?.message ?? err}`);
        if (ownerKey) await sendToQQ(ownerKey, '（最近历史记录打包部分异常，仍已接入人工桥接）');
      }
      if (ownerKey) {
        await sendToQQ(ownerKey, `已接入与 ${session.friendName}(${session.friendQQ}) 的人工桥接。对方消息会显示为「${session.friendName}：xxx」，你发的消息会以「主人：xxx」转给对方；期间我会保持安静旁听，发 /结束转人工 即可退出。`);
      }
      await sendToQQ(session.conversationKey, '现在这边是主人，由主人直接和你聊，我先安静旁听着。');
      return { handled: true, action: 'accept', ok: true };
    }

    if (handoffCmd.action === 'reject') {
      const res = manager.reject({ targetQQ: handoffCmd.targetQQ, reason: handoffCmd.reason, now: ctx.now() });
      if (!res.ok) {
        await sendToQQ(key, res.error);
        return { handled: true, action: 'reject', ok: false };
      }
      const reasonSuffix = res.reason ? `（原因：${res.reason}）` : '';
      await sendToQQ(key, `已拒绝 ${res.request.friendName}(${res.request.friendQQ}) 的转人工请求。`);
      await sendToQQ(res.request.conversationKey, `主人当前暂时不方便人工接管${reasonSuffix}，还是我先陪你聊吧。`);
      return { handled: true, action: 'reject', ok: true };
    }

    if (handoffCmd.action === 'end') {
      const res = manager.end({ now: ctx.now() });
      if (!res.ok) {
        await sendToQQ(key, res.error);
        return { handled: true, action: 'end', ok: false };
      }
      const ended = res.session;
      svc.commitHandoffEndMemory?.(ended);
      auditOwner('handoff.end', {
        actor: auditActor(event.user_id, true),
        rule: 'ownerQQ',
        decision: 'allow',
        ok: true,
        ref: { friendQQ: ended.friendQQ, handoffId: ended.id, messageCount: ended.messageCount },
      });
      const nextLine = res.nextPending
        ? `\n\n【队列下一位（共 ${res.queueCount} 位排队）】${res.nextPending.friendName}(${res.nextPending.friendQQ})${res.nextPending.reason ? `（附言：${res.nextPending.reason}）` : ''}\n发送 /接管 即可接通下一位，或发送 /拒绝转人工。`
        : '';
      await sendToQQ(key, `已结束与 ${ended.friendName}(${ended.friendQQ}) 的人工接管（共桥接 ${ended.messageCount || 0} 条消息），我回来啦。${nextLine}`);
      await sendToQQ(ended.conversationKey, '主人已结束人工对话，我又回来继续陪你聊啦。');
      if (res.nextPending?.conversationKey) {
        await sendToQQ(res.nextPending.conversationKey, '前面那位的人工对话已经结束啦，已经提醒主人，确认后马上就轮到你。');
      }
      return { handled: true, action: 'end', ok: true };
    }

    if (handoffCmd.action === 'status') {
      const stH = manager.getStatus(ctx.now());
      const activeLine = stH.active
        ? `进行中：${stH.active.friendName}(${stH.active.friendQQ})｜已桥接 ${stH.active.messageCount} 条｜发起于 ${new Date(stH.active.startedAt).toISOString()}`
        : '进行中：无';
      const pendingLine = stH.pending.length
        ? '排队/待确认（按顺序）：\n' + stH.pending.map((p) => `${p.position}. ${p.friendName}(${p.friendQQ})${p.reason ? `：${p.reason}` : ''}`).join('\n')
        : '排队/待确认：无';
      await sendToQQ(key, `【转人工状态】\n${activeLine}\n${pendingLine}`);
      return { handled: true, action: 'status', ok: true };
    }

    return { handled: false };
  }

  async function handleRelay(inCtx = {}) {
    const {
      kind,
      id,
      event = {},
      plainContent = '',
      textContent = '',
      isOwner = false,
    } = inCtx;

    const svc = getService();
    const ownerQQ = String(svc.getOwnerQQ?.() ?? '').trim();
    const relayRoute = manager.getRelayRoute({ kind, id, userId: event.user_id, ownerQQ });
    const rawRelayText = String(plainContent || textContent || '').trim();
    const ownerSlashInRelay = Boolean(isOwner) && String(plainContent || '').trim().startsWith('/');
    if (!relayRoute || ownerSlashInRelay) return { handled: false };

    const senderLabel = relayRoute.direction === 'friend_to_owner'
      ? (relayRoute.session.friendName || String(event.user_id))
      : '主人';
    const prefix = relayRoute.direction === 'friend_to_owner' ? `${senderLabel}：` : '主人：';
    inCtx.claim?.();
    if (String(relayRoute.session.ownerQQ)!==ownerQQ ||
        !svc.permitsPeer?.(relayRoute.session.conversationKey)) throw new Error('STALE_HANDOFF');
    const media=inCtx.attachments ?? [];
    if (media.length && !svc.relayMedia) {
      await svc.sendToQQ(inCtx.key,'当前通道不支持转发附件。');
      return {handled:true};
    }
    // Delivery errors may mean a message was already accepted. Never send
    // a fallback text or repeat a partially delivered batch.
    if (rawRelayText) await svc.sendToQQ(relayRoute.targetKey,prefix+rawRelayText);
    for (const item of media) await svc.relayMedia(relayRoute.targetKey,item);
    manager.recordRelayedMessage({
      direction:relayRoute.direction,senderName:senderLabel,userId:String(event.user_id ?? ''),
      messageId:String(event.message_id ?? ''),text:rawRelayText,
      mediaSummary:media.length ? '[媒体x'+media.length+']' : '',now:ctx.now(),
    });
    return {handled:true};
  }

  function handleFile(inCtx={}) {
    if (!inCtx.attachments?.length) return {handled:false};
    return handleRelay(inCtx);
  }

  ctx.registerInboundHook({
    name: 'human-handoff-command',
    phase: 'command',
    handler: handleCommand,
  });

  ctx.registerInboundHook({
    name: 'human-handoff-relay',
    phase: 'relay',
    handler: handleRelay,
  });

  ctx.registerInboundHook({
    name: 'human-handoff-file',
    phase: 'file',
    handler: handleFile,
  });

  ctx.registerSilenceHook((key) => manager.isSilencedConversation(key));
  ctx.registerStatusHook('humanHandoff', () => manager.getStatus(ctx.now()));

  ctx.registerHelpSection({
    title: '好友私聊转人工',
    lines: [
      '/转人工 [原因]（好友私聊申请人工对话）',
      '/取消转人工（好友取消排队）',
      '/接管 [QQ号]（主人确认接管）',
      '/拒绝转人工 [QQ号] [原因]（主人拒接）',
      '/结束转人工（主人结束人工对话）',
      '/转人工状态（主人查看当前接管与排队状态）',
    ],
  });

  return {
    manager,
    canDisable:()=>!manager.getActive(),
    handleCommand,
    handleRelay,
    handleFile,
    isSilencedConversation: (key) => manager.isSilencedConversation(key),
    getStatus: () => manager.getStatus(ctx.now()),
  };
}

export default createPlugin;
