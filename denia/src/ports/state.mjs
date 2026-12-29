import {loopback} from '../model.mjs';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';

const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

/**
 * 构造受限的插件专属状态目录端口（capability: state:own）。
 * 严禁路径穿越到专属目录之外；不自动建目录，真正写入时才按需创建（保证关闭时零落盘）。
 */
export function createOwnStatePort({ stateDir, pluginId, stateSubdir = '', stopFileName = '' }) {
  if (!stateDir || typeof stateDir !== 'string') {
    throw new Error('stateDir 必须是非空路径');
  }
  const resolvedRoot = path.resolve(stateDir);
  if ((stateSubdir && (stateSubdir!==pluginId || stateSubdir==='plugins')) ||
      (stopFileName && stopFileName!==pluginId+'.off')) throw new Error('STATE_NAMESPACE_DENIED');
  let ownDir;
  if (stateSubdir) {
    if (!SAFE_SEGMENT_RE.test(stateSubdir)) {
      throw new Error(`非法 stateSubdir：${stateSubdir}`);
    }
    ownDir = path.resolve(resolvedRoot, stateSubdir);
  } else {
    if (!SAFE_SEGMENT_RE.test(pluginId)) {
      throw new Error(`非法 pluginId：${pluginId}`);
    }
    ownDir = path.resolve(resolvedRoot, 'plugins', pluginId);
  }

  // 二次防御：确保 ownDir 严格位于 stateDir 之内
  const relFromRoot = path.relative(resolvedRoot, ownDir);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new Error(`插件状态目录越界：${ownDir}`);
  }

  let resolvedStopFile = '';
  if (stopFileName) {
    if (!SAFE_SEGMENT_RE.test(stopFileName)) {
      throw new Error(`非法 stopFileName：${stopFileName}`);
    }
    resolvedStopFile = path.resolve(resolvedRoot, stopFileName);
  }

  // Check the existing portion of a path even when the final file is new.
  // State is private to one process. Native modules are still trusted code.
  function checkPath(target) {
    const rel=path.relative(resolvedRoot,target);
    let cursor=resolvedRoot;
    for (const part of ['',...rel.split(path.sep)]) {
      if (part) cursor=path.join(cursor,part);
      const info=fs.lstatSync(cursor,{throwIfNoEntry:false});
      if (!info) break;
      if (info.isSymbolicLink() || (!info.isDirectory() &&
          (cursor!==target || !info.isFile() || info.nlink!==1))) throw new Error('UNSAFE_STATE_PATH');
    }
    return target;
  }
  checkPath(ownDir);

  function resolvePath(relPath = '') {
    const input=String(relPath??'');
    const clean=path.sep==='\\' ? input.replaceAll('\\','/') : input;
    if (!clean) return checkPath(ownDir);
    if (clean.includes('\\') || clean.includes('\0') || clean.includes(':') ||
        clean.split('/').includes('..')) throw new Error('INVALID_STATE_PATH');
    if (path.isAbsolute(clean)) {
      throw new Error(`禁止绝对路径访问：${clean}`);
    }
    const target = path.resolve(ownDir, clean);
    const rel = path.relative(ownDir, target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`禁止路径穿越到插件状态目录之外：${clean}`);
    }
    return checkPath(target);
  }

  function writeJsonAtomic(relPath, value) {
    const file = resolvePath(relPath);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp=file+'.'+randomUUID()+'.tmp';
    const encoded=JSON.stringify(value);
    const fd=fs.openSync(tmp,'wx',0o600);
    try {
      try {fs.writeFileSync(fd,encoded);fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
      fs.renameSync(tmp,file);
    } catch (error) {
      fs.rmSync(tmp,{force:true});
      throw error;
    }
  }

  function readJson(relPath) {
    const file = resolvePath(relPath);
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    }
    return JSON.parse(raw);
  }

  function appendJsonl(relPath, record) {
    const file = resolvePath(relPath);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
  }

  function exists(relPath) {
    const file = resolvePath(relPath);
    return fs.existsSync(file);
  }

  function listDir(relPath = '') {
    const dir = resolvePath(relPath);
    try {
      return fs.readdirSync(dir);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  return Object.freeze({
    dir: ownDir,
    resolvePath,
    readJson,
    writeJsonAtomic,
    appendJsonl,
    exists,
    listDir,
    isStopFlagged: () => Boolean(resolvedStopFile && fs.existsSync(resolvedStopFile)),
  });
}

// An empty endpoint is a closed capability, including during a manual tick.
export function createLocalInferencePort({baseUrl,fetchImpl=globalThis.fetch}={}) {
  if (!baseUrl) return Object.freeze({isFree:async()=>false,
    chatCompletions:async()=>{throw Error('PLUGIN_MODEL_OFF');}});
  const local=loopback(baseUrl,'http:').replace(/\/+$/,'');
  return Object.freeze({
    baseUrl: local,
    async isFree({ timeoutMs = 3000 } = {}) {
      try {
        const res = await fetchImpl(`${local}/slots`, {
          redirect:'error',signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return false;
        const slots = await res.json();
        return Array.isArray(slots) && slots.length > 0 && slots.every((s) => s.is_processing === false);
      } catch {
        return false;
      }
    },
    async chatCompletions({ messages, maxTokens, temperature = 0.4, signal }) {
      const res = await fetchImpl(`${local}/v1/chat/completions`, {
        method: 'POST',redirect:'error',
        headers: { 'content-type': 'application/json' },
        signal,
        body: JSON.stringify({
          messages,
          max_tokens: maxTokens,
          temperature,
          chat_template_kwargs: { enable_thinking: false },
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { text: String((await res.json())?.choices?.[0]?.message?.content ?? '') };
    },
  });
}
