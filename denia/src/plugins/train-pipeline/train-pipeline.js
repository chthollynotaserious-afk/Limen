import { dataPath } from '../../paths.mjs';
/**
 * 训练流水线闭环控制（方案 A：云端攒数提醒 + Colab 暂存回传 + 主人 `/训练` 零 token 审批上线）。
 *
 * 状态文件：DENIA_HOME/state/train-pipeline.json
 * 暂存目录：DENIA_HOME/models/staging/<gen-id>/
 * 语料队列：DENIA_HOME/training-queue/latest/
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';


export const DEFAULT_MIN_NEW_SAMPLES = 500;
export const DEFAULT_MIN_INTERVAL_HOURS = 48;
export const DEFAULT_MAX_STAGED_MODELS = 2;
export const DEFAULT_CANDIDATE_TTL_HOURS = 72;
export const COLAB_URL_RE = /^https:\/\/colab\.research\.google\.com\/[^\s]+$/i;
export const GEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;

export async function verifyStagedArtifact({ genId, modelPath, stagingDir }) {
  const root = fs.realpathSync(stagingDir);
  const dir = path.dirname(modelPath);
  if (!GEN_ID_RE.test(String(genId || '')) || fs.realpathSync(dir) !== path.join(root, genId)) {
    throw new Error('暂存产物目录与训练代号不符');
  }
  const manifestPath = path.join(dir, 'artifact-manifest.json');
  const metadata = fs.lstatSync(manifestPath);
  if (!metadata.isFile() || metadata.size > 16 * 1024) throw new Error('暂存产物清单无效');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const before = fs.lstatSync(modelPath);
  if (manifest.version !== 1 || manifest.genId !== genId || manifest.file !== path.basename(modelPath)
      || !before.isFile() || before.nlink!==1 || before.size <= 24 || before.size !== manifest.bytes
      || !/^[a-f0-9]{64}$/.test(manifest.sha256 || '') || manifest.inference?.visible !== true) {
    throw new Error('暂存产物清单、大小或推理验收不匹配');
  }
  const hash = createHash('sha256');
  let first = true;
  for await (const chunk of fs.createReadStream(modelPath)) {
    if (first) {
      const version = chunk.readUInt32LE(4);
      if (chunk.toString('ascii', 0, 4) !== 'GGUF' || ![2, 3].includes(version) || chunk.readBigUInt64LE(8) === 0n) {
        throw new Error('暂存产物 GGUF 文件头无效');
      }
      first = false;
    }
    hash.update(chunk);
  }
  const after = fs.lstatSync(modelPath);
  if (!after.isFile() || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || hash.digest('hex') !== manifest.sha256) throw new Error('暂存产物 SHA256 不匹配');
  return manifest.sha256;
}

export function defaultTrainPipelineState() {
  return {
    version: 1,
    colabUrl: '',
    minNewSamples: DEFAULT_MIN_NEW_SAMPLES,
    minIntervalHours: DEFAULT_MIN_INTERVAL_HOURS,
    maxStagedModels: DEFAULT_MAX_STAGED_MODELS,
    candidateTtlHours: DEFAULT_CANDIDATE_TTL_HOURS,
    queue: {
      lastBuiltAt: null,
      lastNotifiedAt: null,
      totalCleanSamples: 0,
      newCleanSamples: 0,
      lastTrainedCleanCount: 0,
      ownerShare: 0,
      teacherShare: 0,
      openerShare: 0,
      ready: false,
    },
    candidates: [],
  };
}

export function readTrainPipelineState(stateFile) {
  const base = defaultTrainPipelineState();
  try {
    if (!fs.existsSync(stateFile)) return base;
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return base;
    return {
      ...base,
      ...raw,
      queue: { ...base.queue, ...(raw.queue && typeof raw.queue === 'object' ? raw.queue : {}) },
      candidates: Array.isArray(raw.candidates) ? raw.candidates : [],
    };
  } catch {
    return base;
  }
}

export function writeTrainPipelineState(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, stateFile);
}

function safeUnlinkInside(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    return false;
  }
  try {
    if (fs.existsSync(resolvedTarget) && fs.realpathSync(resolvedTarget)===resolvedTarget &&
        fs.lstatSync(resolvedTarget).isFile()) {
      fs.unlinkSync(resolvedTarget);
      return true;
    }
  } catch {}
  return false;
}

export function pruneStagedArtifacts(state, stagingDir) {
  const maxKeep = Math.max(1, Number(state.maxStagedModels) || DEFAULT_MAX_STAGED_MODELS);
  const ttlMs = Math.max(1, Number(state.candidateTtlHours) || DEFAULT_CANDIDATE_TTL_HOURS) * 3600 * 1000;
  const now = Date.now();

  for (const c of state.candidates) {
    if (c.status === 'pending' && c.createdAt) {
      const age = now - Date.parse(c.createdAt);
      if (Number.isFinite(age) && age > ttlMs) {
        c.status = 'expired';
        c.decidedAt = new Date(now).toISOString();
      }
    }
    if (['approved', 'rejected', 'expired', 'superseded'].includes(c.status) && c.modelPath) {
      c.modelCleaned=!fs.existsSync(c.modelPath) || safeUnlinkInside(c.modelPath, stagingDir);
    }
  }

  const pendingWithFiles = state.candidates
    .filter((c) => c.status === 'pending' && c.modelPath && fs.existsSync(c.modelPath))
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));

  for (const extra of pendingWithFiles.slice(maxKeep)) {
    if (!safeUnlinkInside(extra.modelPath,stagingDir)) continue;
    extra.status = 'superseded';
    extra.decidedAt = new Date(now).toISOString();
    extra.modelCleaned = true;
  }
}

export function formatCandidateReportText(candidate) {
  const r = candidate?.report && typeof candidate.report === 'object' ? candidate.report : {};
  const lines = [
    `🧪 新一代微调模型已训练完成，等待你审批`,
    `代号：${candidate.id}（格式：${String(candidate.modelKind || 'q4_k_m').toUpperCase()}）`,
  ];
  const metrics = [];
  if (r.preset) metrics.push(`预设 ${r.preset}`);
  if (Number.isFinite(Number(r.trainRows))) metrics.push(`样本 ${r.trainRows}/${r.valRows ?? 0}`);
  if (Number.isFinite(Number(r.elapsedSec))) metrics.push(`耗时 ${Math.round(Number(r.elapsedSec) / 60 * 10) / 10} 分钟`);
  if (metrics.length) lines.push(metrics.join(' · '));

  const quality = [];
  if (Number.isFinite(Number(r.trainLoss))) quality.push(`train_loss ${Number(r.trainLoss).toFixed(3)}`);
  if (Number.isFinite(Number(r.evalLoss))) quality.push(`eval_loss ${Number(r.evalLoss).toFixed(3)}`);
  if (Number.isFinite(Number(r.ownerShare))) quality.push(`主人占比 ${(Number(r.ownerShare) * 100).toFixed(1)}%`);
  if (Number.isFinite(Number(r.openerShare))) quality.push(`附和开头 ${(Number(r.openerShare) * 100).toFixed(1)}%`);
  if (quality.length) lines.push(quality.join(' · '));

  if (Array.isArray(r.samples) && r.samples.length) {
    lines.push('— 抽样试答 —');
    for (const s of r.samples.slice(0, 3)) {
      const p = String(s.prompt || '').replace(/\s+/g, ' ').slice(0, 24);
      const a = String(s.reply || '').replace(/\s+/g, ' ').slice(0, 72);
      if (p && a) lines.push(`「${p}」→ ${a}`);
    }
  }
  lines.push(`— 审批指令（QQ / App 私聊均可）—`);
  lines.push(`通过验收：/训练 通过 ${candidate.id}`);
  lines.push(`放弃清理：/训练 拒绝 ${candidate.id}`);
  return lines.join('\n');
}

export function formatQueueReadyText(state) {
  const q = state.queue || {};
  const ownerPct = (Number(q.ownerShare || 0) * 100).toFixed(1);
  const openerPct = (Number(q.openerShare || 0) * 100).toFixed(1);
  const lines = [
    `📦 新一批微调语料已攒满并通过去 DS 味校验`,
    `新增可用样本：${q.newCleanSamples || 0} 条（累计 ${q.totalCleanSamples || 0} 条，阈值 ${state.minNewSamples}）`,
    `红线校验：主人占比 ${ownerPct}%（≤25%）· 附和开头 ${openerPct}%（≤5%）`,
  ];
  if (state.colabUrl) {
    lines.push(`点这里用手机打开 Colab，戳顶部第一个 ▶ 即可开训：`);
    lines.push(state.colabUrl);
  } else {
    lines.push(`尚未设置 Colab 固定链接，先发 /训练 链接 <你的Colab网址> 保存后下次会自动附上。`);
  }
  return lines.join('\n');
}

export function parseTrainCommandArgs(args = []) {
  const raw = Array.isArray(args) ? args.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
  if (!raw.length) return { action: 'status' };
  const sub = raw[0].toLowerCase();
  if (['状态', 'status', 'list', '查看'].includes(sub)) return { action: 'status' };
  if (['检查', 'check', '队列', 'queue'].includes(sub)) return { action: 'check' };
  if (['链接', 'url', 'set-url'].includes(sub)) {
    return { action: 'set_url', url: raw[1] || '' };
  }
  if (['阈值', 'threshold'].includes(sub)) {
    return { action: 'set_threshold', value: raw[1] || '' };
  }
  if (['通过', 'approve', 'ok', '确认'].includes(sub)) {
    return { action: 'approve', id: raw[1] || '' };
  }
  if (['拒绝', 'reject', 'no', '丢弃', '放弃'].includes(sub)) {
    return { action: 'reject', id: raw[1] || '', reason: raw.slice(2).join(' ') };
  }
  return { action: 'invalid', sub: raw[0] };
}

// Deployment is a separately authorized adapter. Standalone never invokes
// model management programs and does not ship a production service path.
export function createTrainPipelineService(deps = {}) {
  const {
    stateFile,
    stagingDir,
    queueDir,
    targetModelPath = dataPath('models/local.gguf'),
    deployModel,
    checkQueue = null,
    log = () => {},
  } = deps;
  if (!stateFile) throw new Error('train-pipeline 需要 stateFile');
  if (!stagingDir) throw new Error('train-pipeline 需要 stagingDir');

  let deploying = false;

  function load() {return readTrainPipelineState(stateFile);}

  function save(s) {
    pruneStagedArtifacts(s, stagingDir);
    writeTrainPipelineState(stateFile, s);
  }

  function resolveCandidate(state, rawId, { allowRetry = false } = {}) {
    const targetStatus = 'pending';
    const pool = state.candidates.filter((c) => c.status === targetStatus);
    if (!rawId) {
      if (pool.length === 1) return { ok: true, candidate: pool[0] };
      if (pool.length === 0) return { ok: false, error: '当前没有待审批的训练候选模型。' };
      return {
        ok: false,
        error: `当前有 ${pool.length} 个待审批候选，请带上代号：${pool.map((c) => c.id).join('、')}`,
      };
    }
    const found = state.candidates.find((c) => c.id === rawId);
    if (!found) return { ok: false, error: `找不到代号为「${rawId}」的训练候选。` };
    if (found.status !== targetStatus && !(allowRetry && ['failed', 'deploy_failed'].includes(found.status))) {
      return { ok: false, error: `候选「${rawId}」当前状态为 ${found.status}，无法重复审批。` };
    }
    return { ok: true, candidate: found };
  }

  function registerCandidate({ id, report = {}, modelPath, modelKind = 'q4_k_m', artifactSha256 = '' }) {
    if (!GEN_ID_RE.test(String(id || ''))) {
      throw new Error(`非法训练代号: ${id}`);
    }
    if (!modelPath || !fs.existsSync(modelPath)) {
      throw new Error(`找不到候选模型文件: ${modelPath}`);
    }
    if (path.dirname(path.resolve(modelPath))!==path.resolve(stagingDir,id) ||
        fs.realpathSync(modelPath)!==path.resolve(modelPath) || !fs.lstatSync(modelPath).isFile()) {
      throw new Error('CANDIDATE_OUTSIDE_STAGING');
    }
    const state = load();
    const existing = state.candidates.find((c) => c.id === id);
    const entry = {
      id,
      status: 'pending',
      createdAt: new Date().toISOString(),
      decidedAt: null,
      modelPath,
      modelKind: modelKind === 'f16' ? 'f16' : 'q4_k_m',
      artifactSha256,
      modelCleaned: false,
      report,
      rejectReason: '',
      backupPath: '',
    };
    if (existing) {
      Object.assign(existing, entry);
    } else {
      state.candidates.unshift(entry);
    }
    save(state);
    return { ok: true, candidate: entry, reportText: formatCandidateReportText(entry) };
  }

  function formatStatus(state) {
    const q = state.queue || {};
    const pending = state.candidates.filter((c) => c.status === 'pending');
    const recent = state.candidates.filter((c) => c.status !== 'pending').slice(0, 3);
    const lines = [
      `🎓 模型训练流水线状态`,
      `语料队列：新增 ${q.newCleanSamples || 0} / 阈值 ${state.minNewSamples} 条（累计清洗 ${q.totalCleanSamples || 0} 条${q.ready ? '，✅ 已达开训阈值' : ''}）`,
      `Colab 链接：${state.colabUrl || '未设置（可用 /训练 链接 <网址> 绑定）'}`,
    ];
    if (pending.length) {
      lines.push(`待审批候选（${pending.length}）：`);
      for (const c of pending) {
        const loss = c.report?.evalLoss != null ? `eval_loss=${Number(c.report.evalLoss).toFixed(3)}` : '';
        lines.push(`- ${c.id}（${String(c.modelKind || 'q4_k_m').toUpperCase()} ${loss}）→ /训练 通过 ${c.id} 或 /训练 拒绝 ${c.id}`.replace(/\s+\）/g, '）'));
      }
    } else {
      lines.push(`待审批候选：0 个`);
    }
    if (recent.length) {
      lines.push(`最近记录：${recent.map((c) => `${c.id}[${c.status}]`).join(' · ')}`);
    }
    return lines.join('\n');
  }

  async function handle(args = []) {
    const parsed = parseTrainCommandArgs(args);
    if (parsed.action === 'invalid') {
      return {
        ok: false,
        action: 'invalid',
        text: `不支持的 /训练 子命令「${parsed.sub}」。可用：/训练 状态、/训练 检查、/训练 链接 <url>、/训练 阈值 <条数>、/训练 通过 [代号]、/训练 拒绝 [代号]`,
      };
    }

    if (parsed.action === 'status') {
      const state = load();
      save(state);
      return { ok: true, action: 'status', text: formatStatus(state) };
    }

    if (parsed.action === 'set_url') {
      const url = String(parsed.url || '').trim();
      if (!COLAB_URL_RE.test(url)) {
        return { ok: false, action: 'set_url', text: '链接格式不对，必须是以 https://colab.research.google.com/ 开头的 Colab 链接。' };
      }
      const state = load();
      state.colabUrl = url;
      save(state);
      return { ok: true, action: 'set_url', text: `已保存固定 Colab 训练链接：${url}` };
    }

    if (parsed.action === 'set_threshold') {
      const n = Number(parsed.value);
      if (!Number.isInteger(n) || n < 50 || n > 10000) {
        return { ok: false, action: 'set_threshold', text: '阈值必须是 50 到 10000 之间的整数（例如 /训练 阈值 500）。' };
      }
      const state = load();
      state.minNewSamples = n;
      state.queue.ready = Number(state.queue.newCleanSamples || 0) >= n;
      save(state);
      return { ok: true, action: 'set_threshold', text: `已更新自动提醒阈值：新增 ${n} 条清洗样本。` };
    }

    if (parsed.action === 'check') {
      if (typeof checkQueue !== 'function') {
        const state = load();
        return { ok: true, action: 'check', text: formatStatus(state) };
      }
      try {
        const res = await checkQueue();
        const state = load();
        return {
          ok: true,
          action: 'check',
          text: `${res?.summary || '已完成语料队列扫描。'}\n\n${formatStatus(state)}`,
        };
      } catch (err) {
        return { ok: false, action: 'check', text: `语料队列扫描失败：${String(err?.message || err).slice(0, 160)}` };
      }
    }

    if (parsed.action === 'reject') {
      const state = load();
      const picked = resolveCandidate(state, parsed.id);
      if (!picked.ok) return { ok: false, action: 'reject', text: picked.error };
      const c = picked.candidate;
      c.status = 'rejected';
      c.decidedAt = new Date().toISOString();
      c.rejectReason = String(parsed.reason || '').slice(0, 200);
      c.modelCleaned=safeUnlinkInside(c.modelPath,stagingDir);
      save(state);
      log(`[train-pipeline] 主人拒绝候选 ${c.id}${c.rejectReason ? `：${c.rejectReason}` : ''}`);
      return {
        ok: true,
        action: 'reject',
        candidateId: c.id,
        text: `已拒绝并清理暂存模型「${c.id}」，当前模型未切换。`,
      };
    }

    if (parsed.action === 'approve') {
      if (typeof deployModel!=='function') {
        return {ok:false,action:'approve',code:'DEPLOYMENT_UNAVAILABLE',text:'未接入模型部署服务，候选模型保持原状。'};
      }
      if (deploying) {
        return { ok: false, action: 'approve', text: '已有模型正在校验上线中，请稍候再试。' };
      }
      const state = load();
      const picked = resolveCandidate(state, parsed.id, { allowRetry: true });
      if (!picked.ok) return { ok: false, action: 'approve', text: picked.error };
      const c = picked.candidate;
      deploying = true;
      try {
        const hash=await verifyStagedArtifact({genId:c.id,modelPath:c.modelPath,stagingDir}).catch(()=>null);
        if (!hash || (c.artifactSha256 && hash!==c.artifactSha256)) {
          return {ok:false,action:'approve',code:'INVALID_ARTIFACT',text:'候选模型未通过产物验收，未调用部署服务。'};
        }
        const res = await deployModel({
          candidate:{...c,artifactSha256:hash},
          targetModelPath,
          stagingDir,
          queueDir,
        });
        if (!res.ok) {
          c.status = ['artifact-invalid', 'artifact-checksum'].includes(res.stage) ? 'artifact_invalid' : 'deploy_failed';
          c.modelCleaned = !fs.existsSync(c.modelPath || '');
          c.deployFailure = {
            stage: res.stage ?? 'executor', exitCode: res.exitCode ?? null, signal: res.signal ?? null,
            processExitCode: res.processExitCode ?? null, stderr: res.stderr ?? '', rollbackError: res.rollbackError ?? '',
          };
          c.decidedAt = new Date().toISOString();
          c.rejectReason = String(res.error || 'deploy failed').slice(0, 200);
          save(state);
          return {
            ok: false,
            action: 'approve',
            candidateId: c.id,
            text: `候选「${c.id}」切换失败${res.rolledBack ? '，已验证原模型恢复' : ''}：${res.error}${c.modelCleaned ? '' : '。暂存模型已保留。'}`,
          };
        }
        c.status = 'approved';
        c.decidedAt = new Date().toISOString();
        c.backupPath = res.backupPath || '';
        state.queue.lastTrainedCleanCount = Number(state.queue.totalCleanSamples || state.queue.lastTrainedCleanCount || 0);
        state.queue.newCleanSamples = 0;
        state.queue.ready = false;
        c.modelCleaned=safeUnlinkInside(c.modelPath,stagingDir);
        save(state);
        log(`[train-pipeline] 候选 ${c.id} 已收到模型切换回执`);
        return {
          ok: true,
          action: 'approve',
          candidateId: c.id,
          text: `✅ 候选「${c.id}」已通过产物校验，模型执行器已确认切换。${res.replySample ? `\n「在吗」实测：${res.replySample}` : ''}\n${c.modelCleaned?'暂存模型已清理。':'暂存模型仍保留。'}`,
        };
      } finally {
        deploying = false;
      }
    }

    return { ok: false, action: 'unknown', text: '未知操作。' };
  }

  return {
    handle,
    registerCandidate,
    getState: () => load(),
  };
}
