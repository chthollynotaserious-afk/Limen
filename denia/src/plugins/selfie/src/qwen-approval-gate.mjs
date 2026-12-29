import { dataPath } from '../../../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Qwen Image Generation Approval Gate Plugin
 *
 * Enforces that any image generation via Qwen (`generateViaQwenImage`)
 * MUST have an explicit owner approval command (e.g. `approve` / `appove` / `/approve`)
 * before proceeding. Approvals are single-use and time-bounded.
 */

export const DEFAULT_APPROVAL_STATE_PATH = dataPath('selfies/state/qwen-image-approval.json');
export const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_PENDING_TTL_MS = 10 * 60 * 1000; // 10 minutes

const APPROVE_CMD_RE = /^\/?(?:approve|appove)(?:\s+qwen)?$|^\/qwen-approve$|^\/(?:批准生图|同意生图)$/i;
const STRICT_REJECT_CMD_RE = /^\/(?:reject-qwen|qwen-reject|cancel-qwen|拒绝生图|取消生图)$/i;
const BARE_REJECT_CMD_RE = /^(?:reject|deny|cancel)$/i;

export function resolveApprovalStatePath(options = {}) {
  if (options.approvalStatePath) return String(options.approvalStatePath);
  if (options.stateDir) return path.join(String(options.stateDir), 'qwen-image-approval.json');
  return DEFAULT_APPROVAL_STATE_PATH;
}

export function isQwenApprovalCommand(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return APPROVE_CMD_RE.test(s);
}

export function isQwenRejectCommand(text, options = {}) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (STRICT_REJECT_CMD_RE.test(s)) return true;
  if (BARE_REJECT_CMD_RE.test(s)) {
    const status = getQwenApprovalStatus(options);
    return Boolean(status.pendingRequest);
  }
  return false;
}

function defaultState() {
  return {
    approval: null,
    pendingRequest: null,
    history: [],
  };
}

function readState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return defaultState();
    const raw = fs.readFileSync(statePath, 'utf8');
    if (!raw.trim()) return defaultState();
    const parsed = JSON.parse(raw);
    return {
      approval: parsed?.approval && typeof parsed.approval === 'object' ? parsed.approval : null,
      pendingRequest: parsed?.pendingRequest && typeof parsed.pendingRequest === 'object' ? parsed.pendingRequest : null,
      history: Array.isArray(parsed?.history) ? parsed.history : [],
    };
  } catch {
    return defaultState();
  }
}

function writeState(statePath, state) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpPath, statePath);
}

function isUnexpired(entry, nowMs) {
  if (!entry || !entry.expiresAt) return false;
  const exp = Date.parse(entry.expiresAt);
  return Number.isFinite(exp) && exp > nowMs;
}

function pushHistory(state, event) {
  const list = Array.isArray(state.history) ? state.history : [];
  list.push({
    timestamp: new Date().toISOString(),
    ...event,
  });
  state.history = list.slice(-30);
}

export function getQwenApprovalStatus(options = {}) {
  const statePath = resolveApprovalStatePath(options);
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const state = readState(statePath);

  const approval =
    state.approval && Number(state.approval.remainingUses) > 0 && isUnexpired(state.approval, nowMs)
      ? state.approval
      : null;

  const pendingRequest =
    state.pendingRequest && isUnexpired(state.pendingRequest, nowMs)
      ? state.pendingRequest
      : null;

  return {
    statePath,
    hasActiveApproval: Boolean(approval),
    approval,
    hasPendingRequest: Boolean(pendingRequest),
    pendingRequest,
  };
}

export function checkAndConsumeQwenApproval(options = {}) {
  const statePath = resolveApprovalStatePath(options);
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const state = readState(statePath);

  const approval = state.approval;
  if (!approval || Number(approval.remainingUses) <= 0 || !isUnexpired(approval, nowMs)) {
    // Clean up expired approval if present
    if (approval && !isUnexpired(approval, nowMs)) {
      state.approval = null;
      pushHistory(state, { event: 'QWEN_APPROVAL_EXPIRED', approvalId: approval.id || null });
      writeState(statePath, state);
    }
    return {
      approved: false,
      reasonCode: 'QWEN_APPROVAL_REQUIRED',
      reasonMessage: '检测到使用 Qwen 生成图片，必须先由主人发送 approve（或 /approve）指令确认后才能继续。',
    };
  }

  const remaining = Number(approval.remainingUses) - 1;
  const consumedInfo = {
    id: approval.id,
    command: approval.command,
    grantedBy: approval.grantedBy,
    grantedAt: approval.grantedAt,
  };

  if (remaining <= 0) {
    state.approval = null;
  } else {
    state.approval = { ...approval, remainingUses: remaining };
  }

  pushHistory(state, {
    event: 'QWEN_APPROVAL_CONSUMED',
    approvalId: consumedInfo.id,
    grantedBy: consumedInfo.grantedBy,
    remainingUses: remaining,
  });
  writeState(statePath, state);

  return {
    approved: true,
    ...consumedInfo,
    remainingUses: remaining,
  };
}

export function recordPendingQwenRequest(requestPayload = {}, options = {}) {
  const statePath = resolveApprovalStatePath(options);
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const ttlMs = Number(options.pendingTtlMs) > 0 ? Number(options.pendingTtlMs) : DEFAULT_PENDING_TTL_MS;
  const state = readState(statePath);

  const pending = {
    id: `qwen_req_${crypto.randomBytes(4).toString('hex')}`,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    key: requestPayload.targetKey || requestPayload.key || '',
    userMessage: requestPayload.userMessage || '',
    sceneKey: requestPayload.sceneKey,
    sceneDescription: requestPayload.sceneDescription,
    outfit: requestPayload.outfit,
    customOutfit: requestPayload.customOutfit,
    customHairstyle: requestPayload.customHairstyle,
    hairstyleId: requestPayload.hairstyleId,
    outfitId: requestPayload.outfitId,
    visualPresetId: requestPayload.visualPresetId,
    accessories: Array.isArray(requestPayload.accessories) ? requestPayload.accessories : undefined,
    expression: requestPayload.expression,
    customExpression: requestPayload.customExpression,
    customPose: requestPayload.customPose,
    cameraAngle: requestPayload.cameraAngle,
    caption: requestPayload.caption,
    explicitTransition: Boolean(requestPayload.explicitTransition),
    modelTier: requestPayload.modelTier,
    compiledSummary: requestPayload.compiledSummary || '',
  };

  state.pendingRequest = pending;
  pushHistory(state, {
    event: 'QWEN_APPROVAL_REQUESTED',
    pendingRequestId: pending.id,
    key: pending.key || null,
    userMessage: String(pending.userMessage || '').slice(0, 80),
  });
  writeState(statePath, state);

  return pending;
}

export function grantQwenApproval({ grantedBy = 'owner', command = 'approve', ttlMs = DEFAULT_APPROVAL_TTL_MS, uses = 1 } = {}, options = {}) {
  const statePath = resolveApprovalStatePath(options);
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const effectiveTtl = Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_APPROVAL_TTL_MS;
  const effectiveUses = Math.max(1, Number(uses) || 1);
  const state = readState(statePath);

  const pendingRequest =
    state.pendingRequest && isUnexpired(state.pendingRequest, nowMs)
      ? state.pendingRequest
      : null;

  const approval = {
    id: `qwen_apr_${crypto.randomBytes(4).toString('hex')}`,
    grantedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + effectiveTtl).toISOString(),
    grantedBy: String(grantedBy || 'owner'),
    command: String(command || 'approve'),
    remainingUses: effectiveUses,
  };

  state.approval = approval;
  state.pendingRequest = null;
  pushHistory(state, {
    event: 'QWEN_APPROVAL_GRANTED',
    approvalId: approval.id,
    grantedBy: approval.grantedBy,
    command: approval.command,
    resumedPendingId: pendingRequest?.id || null,
  });
  writeState(statePath, state);

  return {
    ok: true,
    approval,
    pendingRequest,
  };
}

export function rejectQwenApproval({ rejectedBy = 'owner', command = 'reject' } = {}, options = {}) {
  const statePath = resolveApprovalStatePath(options);
  const state = readState(statePath);
  const hadPending = Boolean(state.pendingRequest);
  const hadApproval = Boolean(state.approval);
  const pendingId = state.pendingRequest?.id || null;

  state.approval = null;
  state.pendingRequest = null;
  pushHistory(state, {
    event: 'QWEN_APPROVAL_REJECTED',
    rejectedBy: String(rejectedBy || 'owner'),
    command: String(command || 'reject'),
    pendingRequestId: pendingId,
  });
  writeState(statePath, state);

  return {
    ok: true,
    clearedPending: hadPending,
    clearedApproval: hadApproval,
  };
}
