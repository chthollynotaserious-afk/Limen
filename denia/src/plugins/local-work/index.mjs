/**
 * 本地 4B 小活（local-work）标准插件入口。
 *
 * 能力完全由插件宿主注入：
 *   - 模型来源由显式授权决定，优先选择独立路由；
 *   - 材料只有她自己的日记和生活经历（ctx.materials）；
 *   - 产出只进插件专属状态目录（ctx.state → <stateDir>/local-work）；
 *   - HTTP 路由通过 ctx.registerRoute 注册并由宿主强校验 ownerRouteAuth；
 *   - 时段、次数、让路、内容校验仍由 core.mjs 负责，这里不放宽任何一条。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { createLocalWork } from './core.mjs';
import {createDefaultSelfMaterials} from '../../ports/materials.mjs';
import { readLifeFactsForMemoryIngestion } from '../../lifesim-fact-reader.mjs';
import { createLocalInferencePort, createOwnStatePort } from '../../ports/state.mjs';
import manifest from './manifest.json' with {type:'json'};

const TICK_MS = 3 * 60_000;
const BUSY_POLL_MS = 500;
// 提到别人或转述聊天的段落不给（主人私聊、好友、群聊都暂时不收）。
const ABOUT_OTHERS = /主人|莉莉|私聊|群[里聊友]|好友|QQ|对话|聊天|[他她]们?(?:说|问|回)|“|「|https?:/i;

const idOf = (text) => 'm' + crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);

/** 日记正文拆成 12–300 字的段；标题、引用、代码、列表符号行不要。 */
export function diaryMaterial(files) {
  const out = [];
  for (const { text, at } of files) {
    const body = String(text).replace(/^---\n[\s\S]*?\n---\n/, '').replace(/```[\s\S]*?```/g, '');
    for (const part of body.split(/\n\s*\n/)) {
      const p = part.split('\n').filter((l) => !/^\s*(?:#|>|\||!\[)/.test(l)).join(' ').replace(/\s+/g, ' ').trim();
      const n = Array.from(p).length;
      if (n < 12 || n > 300 || ABOUT_OTHERS.test(p)) continue;
      out.push({ id: idOf(p), owner: 'self', text: p, at });
    }
  }
  return [...new Map(out.map((m) => [m.id, m])).values()];
}

export function factMaterial(facts) {
  return facts
    .filter((f) => f?.destination?.name && Number.isFinite(Date.parse(f.occurredAt)))
    .map((f) => {
      const place=String(f.destination.name).slice(0,60);
      const text=f.factType==='intercity_completed'?'已到达'+place+'。':'去了'+place+'，已经回来了。';
      return { id: idOf(f.factId), owner: 'self', text, at: Date.parse(f.occurredAt) };
    });
}

export function readSelfDiaryFiles() {
  return createDefaultSelfMaterials().readDiary();
}

function buildCoreConfig(config) {
  const out = { enabled: config?.enabled === true };
  for (const key of ['windowStart', 'windowEnd', 'maxCallsPerDay', 'maxMinutesPerDay', 'maxCallSeconds', 'maxPromptChars', 'maxOutputTokens', 'maxConcurrent']) {
    if (config && Object.prototype.hasOwnProperty.call(config, key) && config[key] !== undefined) {
      out[key] = config[key];
    }
  }
  return out;
}

function createCoreController({ config, state, localInference, materials, log, isBusy, now, scheduleInterval }) {
  const enabled = config?.enabled === true;
  const windowLabel = `UTC ${config?.windowStart ?? '20:00'}–${config?.windowEnd ?? '23:45'}`;
  const stopped = () => state.isStopFlagged();

  const ports = {
    now,
    after: (ms, fn) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return () => clearTimeout(t);
    },
    onInterrupt: (fn) => {
      const t = setInterval(() => {
        let hit = true;
        try { hit = isBusy() || stopped(); } catch {}
        if (hit) fn();
      }, BUSY_POLL_MS);
      t.unref?.();
      return () => clearInterval(t);
    },
    isForegroundBusy: () => Boolean(isBusy()),
    isStopped: stopped,
    selfState: () => null,
    listMaterial: () => {
      let diary = [];
      let facts = [];
      try {
        const readDiary = materials?.readDiary ?? (()=>[]);
        diary = diaryMaterial(readDiary());
      } catch (error) {
        if (error?.code !== 'ENOENT') log(`[本地小活] 读日记失败：${error?.code ?? error?.name}`);
      }
      try {
        const readFacts = materials?.readLifeFacts ?? (()=>[]);
        if (config.includeLifeFacts) facts = factMaterial(readFacts());
      } catch {}
      return [...diary, ...facts];
    },
    model: async (req) => localInference.chatCompletions({
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
      maxTokens: req.maxTokens,
      temperature: 0.4,
      signal: req.signal,
    }),
    saveDraft: (d) => {
      const rel = path.join(
        'drafts',
        `${new Date(d.at).toISOString().slice(0, 10)}-${crypto.createHash('sha256').update(d.id).digest('hex').slice(0, 12)}.json`,
      );
      state.writeJsonAtomic(rel, d);
    },
    loadState: () => state.readJson('state.json'),
    saveState: (s) => state.writeJsonAtomic('state.json', s),
    audit: (e) => state.appendJsonl('audit.jsonl', e),
  };

  const core = createLocalWork({ config: buildCoreConfig(config), ports });
  let stopTimer = null;

  async function tick() {
    if (!enabled || stopped() || isBusy() || !(await localInference.isFree())) return { outcome: 'idle' };
    const r = await core.tick();
    if (r.outcome !== 'idle') log(`[本地小活] ${r.outcome}`);
    return r;
  }

  function start() {
    if (!enabled || stopTimer) return;
    stopTimer = scheduleInterval(tick,TICK_MS);
    log(`[本地小活] 已启用：${windowLabel} 空闲时才做，只出草稿`);
  }

  function stop() {
    if (stopTimer) {
      stopTimer();
      stopTimer = null;
    }
  }

  async function wish(body) {
    if (!enabled) return { ok: false, code: 'LOCAL_WORK_DISABLED', error: '本地小活没开' };
    const note = String(body?.note ?? '').trim();
    if (!['tag', 'dedupe', 'extract', 'digest', 'diary'].includes(body?.kind) || !note) {
      return { ok: false, code: 'LOCAL_WORK_WISH', error: '要写明做哪种和一句说明' };
    }
    const r = await core.wish({ from: 'self', kind: body.kind, note });
    return r.ok
      ? { ok: true, note: '记下了，它今晚空闲时会看到；做不做、先做哪件由它挑，不是已经做完' }
      : { ok: false, code: 'LOCAL_WORK_WISH', error: '这句没收：不能带号码、密码、邮箱或文件路径' };
  }

  function status() {
    let s = null;
    try { s = state.readJson('state.json'); } catch {}
    const today = Math.floor(now() / 86400000);
    const byKind = {};
    let drafts = 0;
    try {
      for (const n of state.listDir('drafts')) {
        if (!n.endsWith('.json')) continue;
        drafts += 1;
        try {
          const k = state.readJson(path.join('drafts', n))?.kind;
          if (k) byKind[k] = (byKind[k] || 0) + 1;
        } catch {}
      }
    } catch {}
    return {
      enabled,
      stopped: stopped(),
      window: windowLabel,
      callsToday: s?.day === today ? s.calls : 0,
      waitingWishes: s?.wishes?.length ?? 0,
      drafts,
      byKind,
      note: '都是草稿，不能当成事实',
    };
  }

  return { tick, start, stop, wish, status };
}

/**
 * 标准插件入口（由 PluginHost 调用）。
 */
export function createPlugin(ctx) {
  if (ctx.config.useRouter && (ctx.config.modelBaseUrl || !ctx.service?.generate)) throw Error('LOCAL_WORK_ROUTER_REQUIRED');
  const routed=ctx.config.useRouter?{
    isFree:async()=>!ctx.isBusy() && !ctx.service.isBgWatchDisabled(),
    async chatCompletions({messages,maxTokens,signal}) {
      const text=await ctx.service.generate(messages[0].content,messages[1].content,{tokens:maxTokens,signal});
      return {text};
    },
  }:null;
  const model=routed??ctx.service?.model;
  const controller = createCoreController({
    config: ctx.config,
    state: ctx.state,
    localInference: model ?? ctx.localInference,
    materials: ctx.materials,
    log: ctx.log,
    isBusy: ctx.isBusy,
    now: ctx.now,
    scheduleInterval: ctx.service?.isBgWatchDisabled?.() || (!model && !ctx.config.modelBaseUrl) ? ()=>null : ctx.setInterval,
  });

  // 注册两条 owner 鉴权 HTTP 路由（与迁移前路径和响应完全一致）
  ctx.registerRoute({
    method: 'GET',
    path: '/api/socialV2/local-work/status',
    auth: 'owner',
    handler: async ({ sendJson }) => {
      sendJson({ ok: true, ...controller.status() });
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/socialV2/local-work/wish',
    auth: 'owner',
    handler: async ({ readBody, sendJson }) => {
      const r = await controller.wish(await readBody());
      sendJson(r, r.ok ? 200 : 400);
    },
  });

  // 声明 MCP 工具转发元数据
  ctx.registerMcpTool({
    name: 'qq_local_work',
    auth: 'owner',
    routes: {
      status: { method: 'GET', path: '/api/socialV2/local-work/status' },
      wish: { method: 'POST', path: '/api/socialV2/local-work/wish' },
    },
  });

  return controller;
}

/**
 * 独立运行时构造器（便于单测与兼容调用）。
 */
export function createLocalWorkRuntime({
  cfg,
  stateDir,
  log = () => {},
  isBusy = () => false,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sources = {},
}) {
  const raw = cfg?.plugins?.['local-work'] ?? {};
  const state = createOwnStatePort({
    stateDir,
    pluginId: manifest.id,
    stateSubdir: manifest.stateSubdir,
    stopFileName: manifest.stopFileName,
  });
  const localInference = createLocalInferencePort({baseUrl:raw.modelBaseUrl,fetchImpl});
  const materials = {
    readDiary: sources.diary ?? readSelfDiaryFiles,
    readLifeFacts: sources.facts ?? (() => readLifeFactsForMemoryIngestion({limit:200,mode:'live'}).facts),
  };
  return createCoreController({
    config: { ...raw, enabled: raw?.enabled === true },
    state,
    localInference,
    materials,
    log,
    isBusy,
    now,
    scheduleInterval: (fn, ms) => {
      const t = setInterval(fn, ms);
      t.unref?.();
      return () => clearInterval(t);
    },
  });
}

export default createPlugin;
