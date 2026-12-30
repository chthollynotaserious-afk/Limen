import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_LEASE_TTL_MS,
  engineToMode,
  isLocalBackend,
  modeToBackend,
  validateHealthCheckPayload,
  validateSelfieJobInput,
} from './schema.mjs';

/**
 * CloudBridgeService — Phase 1 Manual Backend Switching & Job Router
 *
 * Core invariants:
 * 1. Default backend is ALWAYS `qwen_image` (`QWEN_CLOUD`).
 * 2. Local mode is ONLY enabled by explicit user action from Local Studio after health checks pass.
 * 3. Heartbeat ONLY extends an already-authorized local lease; it never auto-enables local mode.
 * 4. Lease expiry or Local Studio disconnect/close safely reverts subsequent jobs to `QWEN_CLOUD`.
 * 5. In-flight jobs NEVER switch backend mid-execution.
 * 6. Local job failures NEVER silently upload local reference images to cloud Qwen.
 */
export class CloudBridgeService {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.join(process.cwd(), 'data');
    this.stateFile = path.join(this.dataDir, 'backend-state.json');
    this.auditLogFile = path.join(this.dataDir, 'mode-audit.jsonl');
    this.jobsFile = path.join(this.dataDir, 'jobs.json');
    this.leaseTtlMs = Number(options.leaseTtlMs) || DEFAULT_LEASE_TTL_MS;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();

    // Pluggable cloud executor (mock by default in Phase 1)
    this.cloudExecutor = options.cloudExecutor || defaultMockCloudExecutor;

    fs.mkdirSync(this.dataDir, { recursive: true });

    this.state = {
      mode: 'QWEN_CLOUD',
      local_authorized: false,
      active_engine: null,
      worker_id: null,
      worker_connected: false,
      lease_expires_at: null,
      last_heartbeat_at: null,
      last_error: null,
      updated_at: new Date(this.nowFn()).toISOString(),
    };

    this.jobs = new Map();
    this._loadPersistedState();
  }

  _nowIso(ms = this.nowFn()) {
    return new Date(ms).toISOString();
  }

  _loadPersistedState() {
    // Always start safely in QWEN_CLOUD on boot unless explicitly re-authorized by Local Studio
    this._persistState();
  }

  _persistState() {
    try {
      fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2), 'utf8');
    } catch {}
  }

  _persistJobs() {
    try {
      const list = Array.from(this.jobs.values()).slice(-100);
      fs.writeFileSync(this.jobsFile, JSON.stringify(list, null, 2), 'utf8');
    } catch {}
  }

  _appendAudit({ actor, requested_mode, result, reason = null }) {
    const entry = {
      ts: this._nowIso(),
      actor: actor || 'unknown',
      requested_mode,
      result,
      reason,
      resulting_mode: this.state.mode,
    };
    try {
      fs.appendFileSync(this.auditLogFile, JSON.stringify(entry) + '\n', 'utf8');
    } catch {}
    return entry;
  }

  /**
   * Checks lease expiration and reverts to QWEN_CLOUD if expired.
   * Does NOT alter any already-running jobs.
   */
  reconcileLease() {
    if (!this.state.local_authorized || !this.state.lease_expires_at) {
      return false;
    }
    const nowMs = this.nowFn();
    const expMs = Date.parse(this.state.lease_expires_at);
    if (Number.isFinite(expMs) && nowMs >= expMs) {
      const prevMode = this.state.mode;
      this.state = {
        ...this.state,
        mode: 'QWEN_CLOUD',
        local_authorized: false,
        active_engine: null,
        worker_connected: false,
        lease_expires_at: null,
        last_error: `Local lease expired (was ${prevMode}); safely reverted to QWEN_CLOUD.`,
        updated_at: this._nowIso(nowMs),
      };
      this._persistState();
      this._appendAudit({
        actor: 'lease_watchdog',
        requested_mode: 'QWEN_CLOUD',
        result: 'EXPIRED_REVERTED',
        reason: `Lease expired from ${prevMode}`,
      });
      return true;
    }
    return false;
  }

  getState() {
    this.reconcileLease();
    return {
      ...this.state,
      active_backend: modeToBackend(this.state.mode),
    };
  }

  enableLocalMode({ engine, worker_id, health_check, actor = 'local_studio_user' } = {}) {
    this.reconcileLease();
    const targetMode = engineToMode(engine);
    if (!targetMode) {
      const err = `Unsupported local engine: ${engine}. Allowed: anima, sd.`;
      this._appendAudit({ actor, requested_mode: String(engine), result: 'REJECTED', reason: err });
      return { ok: false, code: 'INVALID_ENGINE', error: err, state: this.getState() };
    }

    const healthCheckResult = validateHealthCheckPayload(health_check);
    if (!healthCheckResult.ok) {
      this._appendAudit({
        actor,
        requested_mode: targetMode,
        result: 'REJECTED',
        reason: healthCheckResult.error,
      });
      return {
        ok: false,
        code: 'LOCAL_HEALTH_CHECK_FAILED',
        error: healthCheckResult.error,
        state: this.getState(),
      };
    }

    const nowMs = this.nowFn();
    const leaseExpiresAt = this._nowIso(nowMs + this.leaseTtlMs);
    this.state = {
      mode: targetMode,
      local_authorized: true,
      active_engine: targetMode === 'LOCAL_ANIMA' ? 'anima' : 'sd',
      worker_id: worker_id || 'win-local-studio-1',
      worker_connected: true,
      lease_expires_at: leaseExpiresAt,
      last_heartbeat_at: this._nowIso(nowMs),
      last_error: null,
      updated_at: this._nowIso(nowMs),
    };
    this._persistState();
    this._appendAudit({ actor, requested_mode: targetMode, result: 'APPROVED' });

    return { ok: true, state: this.getState() };
  }

  heartbeat({ worker_id, active_engine } = {}) {
    this.reconcileLease();
    // Crucial rule: heartbeat NEVER enables local mode if not manually authorized
    if (!this.state.local_authorized) {
      return {
        ok: false,
        code: 'LOCAL_NOT_AUTHORIZED',
        error: 'Local mode is not authorized. Heartbeat cannot auto-enable local mode.',
        state: this.getState(),
      };
    }
    if (worker_id && this.state.worker_id && worker_id !== this.state.worker_id) {
      return {
        ok: false,
        code: 'WORKER_MISMATCH',
        error: 'Worker ID does not match active authorized worker.',
        state: this.getState(),
      };
    }

    const nowMs = this.nowFn();
    this.state = {
      ...this.state,
      worker_connected: true,
      active_engine: active_engine || this.state.active_engine,
      lease_expires_at: this._nowIso(nowMs + this.leaseTtlMs),
      last_heartbeat_at: this._nowIso(nowMs),
      updated_at: this._nowIso(nowMs),
    };
    this._persistState();
    return { ok: true, state: this.getState() };
  }

  releaseLocalMode({ actor = 'local_studio_user', reason = 'User requested return to Qwen Cloud' } = {}) {
    const prevMode = this.state.mode;
    const nowMs = this.nowFn();
    this.state = {
      ...this.state,
      mode: 'QWEN_CLOUD',
      local_authorized: false,
      active_engine: null,
      worker_connected: false,
      lease_expires_at: null,
      last_error: null,
      updated_at: this._nowIso(nowMs),
    };
    this._persistState();
    this._appendAudit({
      actor,
      requested_mode: 'QWEN_CLOUD',
      result: 'RELEASED',
      reason: `${reason} (prev=${prevMode})`,
    });
    return { ok: true, state: this.getState() };
  }

  createJob(rawInput = {}) {
    this.reconcileLease();
    const validation = validateSelfieJobInput(rawInput);
    if (!validation.ok) {
      return { ok: false, code: 'INVALID_JOB_SCHEMA', error: validation.error };
    }

    const currentState = this.getState();
    const lockedBackend = modeToBackend(currentState.mode);
    const nowMs = this.nowFn();
    const jobId = `job_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;

    const job = {
      job_id: jobId,
      backend: lockedBackend,
      backend_version: lockedBackend === 'qwen_image' ? 'qwen-image-3.0-mock' : `${lockedBackend}-v1-mock`,
      status: 'QUEUED',
      created_at: this._nowIso(nowMs),
      updated_at: this._nowIso(nowMs),
      payload: validation.value,
      result: null,
      error: null,
    };

    this.jobs.set(jobId, job);
    this._persistJobs();

    // If cloud backend, execute immediately (or async) in Phase 1 mock
    if (lockedBackend === 'qwen_image') {
      job.status = 'RUNNING';
      job.updated_at = this._nowIso();
      Promise.resolve(this.cloudExecutor(job))
        .then((res) => {
          if (job.status === 'INTERRUPTED') return;
          job.status = res.ok ? 'COMPLETED' : 'FAILED';
          job.result = res.ok ? res : null;
          job.error = res.ok ? null : (res.error || 'Cloud execution failed');
          job.updated_at = this._nowIso();
          this._persistJobs();
        })
        .catch((err) => {
          job.status = 'FAILED';
          job.error = String(err?.message || err);
          job.updated_at = this._nowIso();
          this._persistJobs();
        });
    }

    return { ok: true, job };
  }

  pollLocalJobs(workerId) {
    this.reconcileLease();
    if (!this.state.local_authorized) {
      return { ok: true, jobs: [] };
    }
    const queued = [];
    for (const job of this.jobs.values()) {
      if (job.status === 'QUEUED' && isLocalBackend(job.backend)) {
        job.status = 'DISPATCHED';
        job.assigned_worker_id = workerId || this.state.worker_id;
        job.updated_at = this._nowIso();
        queued.push(job);
      }
    }
    if (queued.length > 0) this._persistJobs();
    return { ok: true, jobs: queued };
  }

  updateLocalJobStatus(jobId, { status, result = null, error = null } = {}) {
    const job = this.jobs.get(jobId);
    if (!job) {
      return { ok: false, code: 'JOB_NOT_FOUND', error: `Unknown job: ${jobId}` };
    }
    // Never switch backend mid-job; preserve job.backend as locked at creation
    if (!['RUNNING', 'COMPLETED', 'FAILED', 'INTERRUPTED'].includes(status)) {
      return { ok: false, code: 'INVALID_STATUS', error: `Invalid job status: ${status}` };
    }

    job.status = status;
    job.updated_at = this._nowIso();
    if (result) job.result = result;
    if (error) {
      job.error = error;
      // Privacy invariant: local failure NEVER auto-uploads to cloud
      job.cloud_fallback_attempted = false;
    }
    this._persistJobs();
    return { ok: true, job };
  }

  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  listJobs(limit = 30) {
    return Array.from(this.jobs.values()).slice(-limit).reverse();
  }
}

async function defaultMockCloudExecutor(job) {
  return {
    ok: true,
    backend: job.backend,
    model_used: 'qwen-image-3.0 (phase1-mock)',
    note: 'Mock cloud generation completed without touching production.',
  };
}
