export function loopback(address, scheme) {
  const u = new URL(address);
  if (u.protocol !== scheme || !['127.0.0.1', '[::1]'].includes(u.hostname) || u.username || u.password || u.search || u.hash) {
    throw new Error('Expected an explicit loopback endpoint');
  }
  return u.href;
}

export function localModel(config, fetchImpl = globalThis.fetch) {
  if (!config) return null;
  const endpoint = loopback(config.endpoint, 'http:');
  if (!config.name) throw new Error('Missing local model name');
  const deadline=config.timeoutMs ?? 60000;
  if (!Number.isInteger(deadline) || deadline<1000 || deadline>300000) throw new Error('MODEL_TIMEOUT_CONFIG');
  if (![undefined,'object','llama','schema'].includes(config.schemaMode)) throw Error('MODEL_SCHEMA_CONFIG');
  const supported=config.reasoningEfforts??[];
  if (!Array.isArray(supported)||new Set(supported).size!==supported.length||
      !supported.every(value=>['none','minimal','low','medium','high','xhigh'].includes(value))||
      config.reasoningEffort!==undefined&&!supported.includes(config.reasoningEffort)||
      config.thinking===false&&supported.length) throw Error('MODEL_EFFORT_CONFIG');
  const secret=config.tokenEnv && process.env[config.tokenEnv];
  if (config.tokenEnv!==undefined && (!/^DENIA_SERVICE_[A-Z0-9_]{1,64}$/.test(config.tokenEnv) ||
      !secret || !/^[!-~]{8,512}$/.test(secret) || ['CONSOLE','ONEBOT','ADMIN','APP','CALL','TOOLS','WAKE','VISUAL']
        .some(k=>process.env['DENIA_'+k+'_TOKEN']===secret))) throw Error('MODEL_CREDENTIAL');
  if (config.maxTokens!==undefined && (!Number.isInteger(config.maxTokens) || config.maxTokens<1 || config.maxTokens>32768)) throw Error('MODEL_TOKEN_CONFIG');
  return async (messages, { signal, maxTokens = config.maxTokens??1024, json = false, schema, onUsage, reasoningEffort=config.reasoningEffort } = {}) => {
    if (reasoningEffort!==undefined&&!supported.includes(reasoningEffort)) throw Error('MODEL_EFFORT_CONFIG');
    const format=schema && config.schemaMode==='schema'?
      {type:'json_schema',json_schema:{name:'denia_result',schema}}:
      {type:'json_object',...(schema && config.schemaMode==='llama'?{schema}:{})};
    const timeout = AbortSignal.timeout(deadline);
    const result = await fetchImpl(endpoint, {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { 'content-type': 'application/json',...(secret?{authorization:'Bearer '+secret}:{}) },
      body: JSON.stringify({ model: config.name, messages, stream: false, max_tokens: Math.min(maxTokens,config.maxTokens??32768),
        ...(reasoningEffort!==undefined?{reasoning_effort:reasoningEffort}:{}),
        ...(config.thinking===false?{chat_template_kwargs:{enable_thinking:false}}:{}),
        ...(Number.isFinite(config.temperature)?{temperature:config.temperature}:{}),
        ...(json ? {response_format:format,temperature:0.1} : {}) }),
    });
    if (!result.ok) {await result.body?.cancel?.();throw new Error('MODEL_HTTP_' + result.status);}
    let value;
    if (result.body?.[Symbol.asyncIterator]) {
      let size=0;
      const parts=[];
      for await (const part of result.body) {
        size+=part.length;
        if (size>2097152) throw Error('MODEL_RESPONSE_TOO_LARGE');
        parts.push(part);
      }
      value=JSON.parse(Buffer.concat(parts,size).toString('utf8'));
    } else value=await result.json();
    onUsage?.(value?.usage?.total_tokens,value?.usage);
    const choice=value?.choices?.[0];
    if (choice?.finish_reason==='length') throw new Error('MODEL_TRUNCATED');
    const text=choice?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new Error('MODEL_EMPTY');
    return text.trim();
  };
}
