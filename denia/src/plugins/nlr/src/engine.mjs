// Prefer the host's bounded model port. Direct inference requires an explicit local URL.
import {loopback} from '../../../model.mjs';
import {endpoint} from '../../../io/local-client.mjs';

let inflight = 0;

export function buildMessages(text, hits, promptCfg) {
  const p = promptCfg;
  const frags = [];
  const seen = new Set();
  for (const h of hits || []) {
    if (h.weight <= 0 || h.start < 0 || !h.match) continue;
    const m = h.match.replace(/[，,。！!：:？?~]+$/, '');
    if (!m || seen.has(m)) continue;
    seen.add(m);
    frags.push(`「${m}」`);
  }
  if ((hits || []).some((h) => h.id?.startsWith('struct_')) && !frags.length) {
    frags.push(`（${p.categoryHints?.over_explanation || '多余解释'}）`);
  }
  const hintStr = frags.length ? frags.join(p.hintSeparator || '、') : (p.noHint || '（无）');
  const user = String(p.userTemplate || '原文：{{text}}').replace('{{text}}', text).replace('{{hints}}', hintStr);
  const messages = [{ role: 'system', content: p.system }];
  for (const ex of p.fewShot || []) {
    messages.push({ role: 'user', content: ex.user });
    messages.push({ role: 'assistant', content: ex.assistant });
  }
  messages.push({ role: 'user', content: user });
  return messages;
}

export function maxTokensFor(text, api) {
  const n = Math.ceil(String(text).length * (api.tokensPerChar ?? 1.2)) + (api.maxTokensPad ?? 12);
  return Math.max(api.maxTokensMin ?? 24, Math.min(api.maxTokensMax ?? 256, n));
}

/** 清洗模型输出；返回 null 表示格式异常。 */
export function sanitize(raw, original) {
  if (typeof raw !== 'string') return null;
  let s = raw.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<\/?think>/g, '');
  s = s.trim();
  s = s.replace(/^(?:改写后|修改后|润色后|输出|最终文本|结果|改写)[:：]\s*/, '');
  s = s.replace(/^原文[:：].*\n+/, '').trim();
  const pairs = [['「', '」'], ['“', '”'], ['"', '"'], ['『', '』']];
  for (const [a, b] of pairs) {
    if (s.startsWith(a) && s.endsWith(b) && !(original.startsWith(a) && original.endsWith(b))) s = s.slice(a.length, -b.length).trim();
  }
  if (!s) return null;
  return s;
}

export async function callQwen(text, hits, cfg, promptCfg, fetchImpl = globalThis.fetch, generate = null) {
  const api = cfg.api;
  const t0 = Date.now();
  if (inflight >= (api.maxConcurrent ?? 1)) return { ok: false, error: 'busy', latencyMs: 0 };
  inflight += 1;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), api.timeoutMs ?? 12000);
  try {
    const body = {
      model: api.model,
      messages: buildMessages(text, hits, promptCfg),
      temperature: api.temperature,
      top_p: api.topP,
      max_tokens: maxTokensFor(text, api),
      stream: false,
      chat_template_kwargs: { enable_thinking: api.enableThinking === true },
    };
    let data;
    if (generate) {
      const content = await generate(body.messages[0].content, body.messages.at(-1).content,
        {signal:ac.signal, tokens:Math.min(body.max_tokens,2048)});
      data = {choices:[{message:{content},finish_reason:'stop'}]};
    } else {
      const url = loopback(api.baseUrl + api.chatPath, 'http:');
      if (fetchImpl === globalThis.fetch) {
        data = await endpoint({endpoint:url, timeoutMs:api.timeoutMs,tokenEnv:api.tokenEnv})(body,
          {signal:ac.signal,limit:262144});
      } else {
        const res = await fetchImpl(url, {
          method:'POST', redirect:'error', headers:{'content-type':'application/json'},
          body:JSON.stringify(body), signal:ac.signal,
        });
        if (!res.ok) return {ok:false,error:'http_'+res.status,latencyMs:Date.now()-t0};
        data = await res.json();
      }
    }
    ac.signal.throwIfAborted();
    const choice = data?.choices?.[0];
    const raw = choice?.message?.content;
    const clean = sanitize(raw, text);
    const out = {
      ok: clean != null,
      error: clean == null ? 'bad_output' : null,
      raw: typeof raw === 'string' ? raw : null,
      text: clean,
      finishReason: choice?.finish_reason ?? null,
      usage: data?.usage ?? null,
      timings: data?.timings ?? null,
      latencyMs: Date.now() - t0,
    };
    if (out.ok && out.finishReason === 'length') { out.ok = false; out.error = 'truncated'; }
    return out;
  } catch (e) {
    return { ok: false, error: e?.name === 'AbortError' ? 'timeout' : `fetch_error:${e?.message ?? e}`, latencyMs: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
    inflight -= 1;
  }
}

export async function health(cfg, fetchImpl = globalThis.fetch) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2000);
  try {
    const res = await fetchImpl(loopback(cfg.api.baseUrl + cfg.api.healthPath,'http:'), { redirect:'error', signal: ac.signal });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body: body.slice(0, 200) };
  } catch (e) {
    return { ok: false, error: e?.name === 'AbortError' ? 'timeout' : String(e?.message ?? e) };
  } finally {
    clearTimeout(timer);
  }
}
