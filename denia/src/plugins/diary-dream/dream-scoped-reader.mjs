import fs from 'node:fs';
import path from 'node:path';
import { createHiddenChecker } from '../../recall/sealed.mjs'; // M4: exclude sealed/forgotten lines from dream reads

const ENTRY_RE = /^-\s+\[(\d{4}-\d{2}-\d{2})\]\s+\(([^)]+)\)\s+(.+)$/;

export function scopeKeyToSafeName(scopeKey) {
  return String(scopeKey || 'self').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'self';
}

function resolveScopedFile(scopedDir, scopeKey) {
  const base = path.resolve(scopedDir);
  const target = path.resolve(base, `${scopeKeyToSafeName(scopeKey)}.md`);
  if (!target.startsWith(base + path.sep)) return null;
  return target;
}

export function readScopedNoteEntries(scopedDir, scopeKey, { maxLines = 10, ...m4Options } = {}) {
  const file = resolveScopedFile(scopedDir, scopeKey);
  if (!file || !fs.existsSync(file)) return [];
  const checker = createHiddenChecker({ ...m4Options, log: () => {} });
  try { checker.refresh(); } catch {}
  if (checker.unreadable()) return [];
  const m4Active = checker.hasEntries();
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const seen = new Set();
  const picked = [];
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0 && picked.length < maxLines; i -= 1) {
    const m = lines[i].trim().match(ENTRY_RE);
    if (!m) continue;
    const [, date, kind, summary] = m;
    const clean = summary.trim();
    if (!clean || seen.has(clean)) continue;
    if (m4Active && checker.isTextHidden(clean)) continue;
    seen.add(clean);
    picked.push({ date, kind: kind.trim(), summary: clean });
  }
  return picked.reverse();
}

export function buildDreamScopedReadbackBlock({
  scopedDir,
  scopeKeys = [],
  includeSelf = true,
  maxLinesPerScope = 10,
  maxChars = 900,
  ...m4Options
} = {}) {
  const targets = [...new Set([
    ...(includeSelf ? ['self'] : []),
    ...scopeKeys.map((k) => String(k || '').trim()).filter(Boolean),
  ])];
  const sections = [];
  let usedChars = 0;

  for (const key of targets) {
    const entries = readScopedNoteEntries(scopedDir, key, { maxLines: maxLinesPerScope, ...m4Options });
    if (!entries.length) continue;
    const header = `【旧本子 · ${key}】`;
    const body = entries.map((e) => `- [${e.date}] (${e.kind}) ${e.summary}`);
    const block = [header, ...body].join('\n');
    if (usedChars + block.length > maxChars && sections.length > 0) break;
    sections.push(block);
    usedChars += block.length + 2;
  }

  if (!sections.length) return '';
  return [
    '[你以前记在自己本子里的关系结论（按归属隔离，仅作延续参考，不要跨关系混用，也不要重复记同一句）]',
    sections.join('\n\n'),
  ].join('\n');
}

export function buildChatScopedTailBlock({
  scopedDir,
  scopeKey,
  maxLines = 10,
  maxChars = 280,
  ...m4Options
} = {}) {
  if (!scopeKey || scopeKey === 'self') return '';
  const entries = readScopedNoteEntries(scopedDir, scopeKey, { maxLines, ...m4Options });
  if (!entries.length) return '';
  const lines = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const line = `- ${entries[i].summary}`;
    if (used + line.length > maxChars && lines.length > 0) break;
    lines.unshift(line);
    used += line.length + 1;
  }
  return `[你对这段关系记过的几句小结论（仅限当前会话心里有数，别生硬复述）]\n${lines.join('\n')}`;
}
