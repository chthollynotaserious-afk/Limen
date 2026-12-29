// 离线蒸馏样本收集器（旁路落盘，绝不阻塞主流程）。
// 设计原则：
//   · 只在明确开启 distill.enabled 时写入；
//   · 跳过 dev / bypass / serious 场景与保护命中（代码、链接、反讽等）；
//   · 落盘前做轻量脱敏（剥离 CQ 码、长数字串/QQ号、路径、URL、邮箱）；
//   · 同时收集少量无需改写的自然短句作为负样本（默认 10% 采样），防止微调后过度改写。

import { createHash } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

export function scrubText(text) {
  let s = String(text ?? '').trim();
  if (!s) return '';
  s = s
    .replace(/\[CQ:[^\]]+\]/g, '[CQ]')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '[URL]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]')
    .replace(/(?:[A-Za-z]:\\|\/(?:home|srv|etc|var|usr|Users)\/)[^\s，,。！？!?]+/g, '[PATH]')
    .replace(/\b\d{6,}\b/g, '[ID]');
  return s.trim();
}

export function shouldCollectDistill(r, cfg = {}) {
  if (!cfg.enabled) return false;
  if (!r || !r.original) return false;
  if (r.decision === 'disabled' || r.decision === 'protected') return false;
  const scene = r.scene || 'daily';
  if ((cfg.skipScenes || ['dev', 'bypass', 'serious']).includes(scene)) return false;
  const maxLen = cfg.maxChars ?? 220;
  if (r.original.length > maxLen) return false;

  // 触发了 Detector 的样本全部收集；未触发的自然句按 negativeSampleRate 抽样收集
  if (r.detector?.needsRefine) return true;
  const rate = Number(cfg.negativeSampleRate ?? 0.1);
  return rate > 0 && Math.random() < rate;
}

export function formatDistillRecord(r, ctx = {}) {
  const original = scrubText(r.original);
  if (!original) return null;
  const candidate = r.candidate ? scrubText(r.candidate) : null;
  const ruleEditText = r.ruleEdit?.text ? scrubText(r.ruleEdit.text) : null;
  const finalText = scrubText(r.candidateFinal ?? r.text ?? r.original);
  return {
    ts: new Date().toISOString(),
    id: sha(`${r.original}:${Date.now()}:${Math.random()}`),
    scene: ctx.scene || 'daily',
    needsRefine: Boolean(r.detector?.needsRefine),
    score: r.detector?.score ?? 0,
    hits: (r.detector?.hits || []).map((h) => ({ id: h.id, category: h.category, match: scrubText(h.match) })),
    original,
    ruleEdit: r.ruleEdit ? { text: ruleEditText, pass: r.ruleEdit.pass, applied: r.ruleEdit.applied } : null,
    modelCandidate: candidate,
    guardPass: r.guard ? Boolean(r.guard.pass) : null,
    guardFailures: r.guard?.failures?.map((f) => f.code) ?? [],
    finalText,
    labelHint: r.detector?.needsRefine ? (r.guard?.pass ? 'accepted_candidate' : 'needs_teacher_or_review') : 'keep_original_negative',
  };
}

export async function appendDistillSample(r, ctx, cfg, defaultDir) {
  if (!shouldCollectDistill(r, cfg)) return false;
  const rec = formatDistillRecord(r, ctx);
  if (!rec) return false;
  const dir = cfg.dir || defaultDir;
  try {
    await mkdir(dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    await appendFile(join(dir, `distill-${day}.jsonl`), JSON.stringify(rec) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}
