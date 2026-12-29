// Build a local queue only from an explicitly prepared history file.
import { dataPath } from '../../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { readTrainPipelineState, writeTrainPipelineState } from './train-pipeline.js';
const HISTORY_FILE = dataPath('training-queue/input.jsonl');
const QUEUE_DIR = dataPath('training-queue/latest');

const TEACH_SYSTEM = '简短回答当前问题，不添加未提供的个人背景。';
const REASONING_SYSTEM = '根据给出的证据回答，区分事实、推断与未知事项。';

const PLACEHOLDERS = new Set([
  '[消息]', '[表情]', '[图片]', '[语音]', '[视频]', '[文件]', '[表情包]',
  '[媒体]', '[链接]', '[卡片]', '[回复]', '[引用]',
]);
const PUNCT_ONLY_RE = /^[\s\p{P}\p{S}\p{Z}_]+$/u;
const NOISE_RE = /mcp__|tool_call|tool_calls|"ok"\s*:\s*true|Traceback/i;
const BAD_RE = /\[(?:qq|phone|email|path)\]|mcp__|tool_call|Traceback|https?:\/\/|^\s*\//;
const OPENER_RE = /^(行|嗯|哦|唔|行吧|好吧|好的|好嘞|嗯嗯|对对|是是|没错|确实|也是)[，,。！!…\s]/;

// 与 ds_clean.py 对齐的硬清洗规则（前 10 条含系统噪声也用于 reasoning 清洗）
const REASONING_RULES = [
  /^\s*(行[，。,.]|嗯[，,。]|哦[，,。]|唔)/,
  /^\s*(行吧|好吧|好的|好嘞|嗯嗯|对对|是是|没错|确实|也是)[，,。！!…\s]/,
  /[「」『』]/,
  /——/,
  /(记(下|上|住)了?|我记得了|我记着|这个账我记|这话我(留着|记下|收下)|你这句话我记着|他记得这事|收不回去)/,
  /(这句话(稳|我不接|接[得的]漂亮)|没接你(那句|的)|说[得的]比谁都响|什么心思都写[在着].{0,4}上|你说的对[，,]?但是)/,
  /(比(之前|刚才)(的都)?[重轻强稳平沉]|比.{1,6}[沉重稳轻](了|点|些|$|[，。])|声音没抖|^[这那]?话?很[平直])/,
  /(我认[了。，]?|认下来|认这个|认得实|就是认了|认你|你(自己)?掂量|我不拦|我不催你?|不催[你了]?|睡吧[，,]我守着|你去[，,]我跟|回去睡[吧。]?$)/,
  /(问别人还是问自己|告诉你的[，,]?还是你自己想明白的)/,
  /(UTC|📊|\[文件|outbox|DeepSeek|token|¥|后台任务|今日累计|cmd-\d)/,
];

const TEACH_EXTRA_RULES = [
  /^\s*(不过|那就)/,
  /(说白了|说到底|其实就是|也就是说|换句话说|反正|总之)/,
  /(像.{1,8}一样|听着像|有种.{1,10}的感觉)/,
  /(^|\n)\s*(\d+[.、)]|[-*•])\s/,
  /(因为我(不太|比较|有点)|其实我(是)?觉得|我之所以)/,
];

function scrub(text) {
  return String(text || '')
    .replace(/\/srv\/[^\s，,。！？、；;”"）)】\]]*/g, '[path]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[phone]')
    .replace(/(?<!\d)\d{6,12}(?!\d)/g, '[qq]')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isPlaceholder(text) {
  const t = String(text || '').trim();
  return !t || PLACEHOLDERS.has(t) || PUNCT_ONLY_RE.test(t);
}

function passesTeachClean(reply) {
  const s = String(reply || '').trim();
  if (!s || s.length > 60 || s.includes('\n')) return false;
  if (s.length <= 4 && new Set(['嗯', '哦', '啊', '好', '行', '哈哈', '…', '？']).has(s)) return false;
  if (BAD_RE.test(s)) return false;
  for (const re of REASONING_RULES) if (re.test(s)) return false;
  for (const re of TEACH_EXTRA_RULES) if (re.test(s)) return false;
  const ellipses = s.match(/…|\.{3,}/g);
  if (ellipses && ellipses.length > 1) return false;
  return true;
}

function passesReasoningClean(reply) {
  const s = String(reply || '').trim();
  if (!s || BAD_RE.test(s)) return false;
  for (const re of REASONING_RULES) if (re.test(s)) return false;
  return true;
}

function deterministicShuffle(arr, seed = 20261126) {
  let s = seed >>> 0;
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function capOwnerShare(rows, cap = 0.25) {
  const ownerIdx = [];
  const otherRows = [];
  for (const r of rows) {
    if (r.ownerChat) ownerIdx.push(r);
    else otherRows.push(r);
  }
  const limit = Math.floor((otherRows.length * cap) / (1.0 - cap));
  if (ownerIdx.length <= limit) return rows;
  const keptOwner = deterministicShuffle(ownerIdx, 20261121).slice(0, Math.max(0, limit));
  return deterministicShuffle([...otherRows, ...keptOwner], 20261126);
}

export async function buildTrainingQueue({
  historyFile = HISTORY_FILE,
  queueDir = QUEUE_DIR,
  ownerQQ = '',
} = {}) {
  const byConv = new Map();
  if (fs.existsSync(historyFile)) {
    const rl = readline.createInterface({
      input: fs.createReadStream(historyFile, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;
      const text = String(obj.text || '');
      if (isPlaceholder(text) || NOISE_RE.test(text)) continue;
      const clean = scrub(text);
      if (isPlaceholder(clean)) continue;
      const conv = String(obj.conversationKey || '');
      if (!conv) continue;
      const isSelf = obj.direction === 'out' || obj.isSelf === true;
      const ts = Number(obj.ts || 0);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      if (!byConv.has(conv)) byConv.set(conv, []);
      byConv.get(conv).push({ conv, ts, at: String(obj.at || ''), isSelf, text: clean });
    }
  }

  const teachSamples = [];
  const reasoningSamples = [];
  const seenPairs = new Set();
  const seenReplies = new Set();
  const seenReasoning = new Set();
  const CONTEXT_WINDOW_MS = 15 * 60 * 1000;
  const SEGMENT_GAP_MS = 30 * 60 * 1000;
  const SEGMENT_MAX_TURNS = 40;
  const REASONING_MIN_CHARS = 60;
  const REASONING_CHUNK_CHARS = 640;
  const ownerKey = ownerQQ ? `private:${ownerQQ}` : '';

  for (const [conv, list] of byConv.entries()) {
    list.sort((a, b) => a.ts - b.ts);
    const isOwnerChat = Boolean(ownerKey && conv === ownerKey);

    // 1. 口吻样本（teach）：短句口语对答
    for (let i = 0; i < list.length; i += 1) {
      const cur = list[i];
      if (!cur.isSelf) continue;
      const reply = cur.text.trim();
      if (!passesTeachClean(reply)) continue;
      if (seenReplies.has(reply)) continue;

      let ctx = null;
      for (let j = i - 1; j >= 0; j -= 1) {
        const prev = list[j];
        if (cur.ts - prev.ts > CONTEXT_WINDOW_MS) break;
        if (!prev.isSelf) {
          ctx = prev;
          break;
        }
      }
      if (!ctx) continue;
      const context = ctx.text.trim();
      if (!context || context.length > 200 || BAD_RE.test(context)) continue;
      const pairKey = `${context}\u0000${reply}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      seenReplies.add(reply);

      teachSamples.push({
        messages: [
          { role: 'system', content: TEACH_SYSTEM },
          { role: 'user', content: context },
          { role: 'assistant', content: reply },
        ],
        source: 'teach',
        ownerChat: isOwnerChat,
        at: cur.at,
        conv,
      });
    }

    // 2. 思路样本（reasoning）：含 >=60 字回复的连续多轮排查/思考片段
    const segments = [];
    let curSeg = [];
    for (const item of list) {
      if (curSeg.length && (item.ts - curSeg[curSeg.length - 1].ts > SEGMENT_GAP_MS || curSeg.length >= SEGMENT_MAX_TURNS)) {
        segments.push(curSeg);
        curSeg = [];
      }
      curSeg.push(item);
    }
    if (curSeg.length) segments.push(curSeg);

    for (const seg of segments) {
      if (!seg.some((t) => t.isSelf && t.text.trim().length >= REASONING_MIN_CHARS)) continue;
      const turns = seg
        .map((t) => ({ role: t.isSelf ? 'assistant' : 'user', content: t.text.trim() }))
        .filter((t) => t.content && !BAD_RE.test(t.content));
      while (turns.length && turns[0].role === 'assistant') turns.shift();
      if (turns.length < 2 || !turns.some((t) => t.role === 'assistant')) continue;

      const chunks = [];
      let curChunk = [];
      let curChars = 0;
      for (const t of turns) {
        if (curChunk.length && curChars + t.content.length > REASONING_CHUNK_CHARS) {
          chunks.push(curChunk);
          curChunk = [];
          curChars = 0;
        }
        curChunk.push(t);
        curChars += t.content.length;
      }
      if (curChunk.length) chunks.push(curChunk);

      for (const chunk of chunks) {
        const hasUser = chunk.some((t) => t.role === 'user');
        const assistants = chunk.filter((t) => t.role === 'assistant');
        if (!hasUser || !assistants.length) continue;
        if (!assistants.every((t) => passesReasoningClean(t.content))) continue;
        const msgs = [{ role: 'system', content: REASONING_SYSTEM }, ...chunk];
        const key = JSON.stringify(msgs);
        if (seenReasoning.has(key)) continue;
        seenReasoning.add(key);
        reasoningSamples.push({
          messages: msgs,
          source: 'reasoning',
          ownerChat: isOwnerChat,
          at: seg[0].at,
          conv,
        });
      }
    }
  }

  // 3. 一步到位融合（teach + reasoning）
  const fused = [...teachSamples, ...reasoningSamples];
  const shuffled = deterministicShuffle(fused, 20261117);
  const valCount = shuffled.length > 20 ? Math.max(1, Math.floor(shuffled.length * 0.05)) : 0;
  const valRows = capOwnerShare(shuffled.slice(0, valCount), 0.25);
  const trainRows = capOwnerShare(shuffled.slice(valCount), 0.25);

  const countStats = (rows) => {
    const total = rows.length || 1;
    const owner = rows.filter((r) => r.ownerChat).length;
    let turns = 0;
    let openers = 0;
    for (const r of rows) {
      for (const m of r.messages || []) {
        if (m.role === 'assistant') {
          turns += 1;
          if (OPENER_RE.test(String(m.content || '').trim())) openers += 1;
        }
      }
    }
    return {
      total: rows.length,
      teachRows: rows.filter((r) => r.source === 'teach').length,
      reasoningRows: rows.filter((r) => r.source === 'reasoning').length,
      ownerShare: owner / total,
      teacherShare: 0,
      openerShare: openers / Math.max(1, turns),
    };
  };

  const trainStats = countStats(trainRows);
  const allStats = countStats([...trainRows, ...valRows]);
  fs.mkdirSync(queueDir, { recursive: true });
  const writeJsonl = (file, rows) => {
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
    fs.renameSync(tmp, file);
  };
  writeJsonl(path.join(queueDir, 'train.jsonl'), trainRows);
  writeJsonl(path.join(queueDir, 'val.jsonl'), valRows);

  const manifest = {
    builtAt: new Date().toISOString(),
    mode: 'all_in_one',
    trainRows: trainRows.length,
    valRows: valRows.length,
    teachRows: allStats.teachRows,
    reasoningRows: allStats.reasoningRows,
    totalCleanSamples: trainRows.length + valRows.length,
    ownerShare: trainStats.ownerShare,
    teacherShare: trainStats.teacherShare,
    openerShare: trainStats.openerShare,
  };
  fs.writeFileSync(path.join(queueDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

export async function runCheckQueue({ stateFile, queueDir, ownerQQ }) {
  const manifest = await buildTrainingQueue({ queueDir, ownerQQ });
  const state = readTrainPipelineState(stateFile);
  const now = Date.now();
  const lastTrained = Number(state.queue.lastTrainedCleanCount || 0);
  const newSamples = Math.max(0, manifest.totalCleanSamples - lastTrained);
  const ready = newSamples >= Number(state.minNewSamples || 500);

  state.queue = {
    ...state.queue,
    lastBuiltAt: manifest.builtAt,
    totalCleanSamples: manifest.totalCleanSamples,
    newCleanSamples: newSamples,
    ownerShare: manifest.ownerShare,
    teacherShare: manifest.teacherShare,
    openerShare: manifest.openerShare,
    ready,
  };

  writeTrainPipelineState(stateFile, state);
  return {
    manifest,
    newSamples,
    ready,
    notified: false,
    summary: `一步到位融合队列已更新：训练 ${manifest.trainRows} / 验证 ${manifest.valRows} 条（口吻 ${manifest.teachRows} + 思路 ${manifest.reasoningRows}），较上次上线新增 ${newSamples} 条（主人占比 ${(manifest.ownerShare * 100).toFixed(1)}%，附和 ${(manifest.openerShare * 100).toFixed(1)}%）。`,
  };
}
