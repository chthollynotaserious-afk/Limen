// Exact local credentials and common secret assignments are removed before
// persistence or delivery. The pattern intentionally does not match plain IDs.
export const SENSITIVE_RE = /((?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]+|\\\\[^\\\s"'<>|]+\\[^\s"'<>|]+|(?<![A-Za-z0-9])(?:\/home\/|\/Users\/|\/etc\/|\/var\/|\/root\/)[^\s"'<>|]*|(?:token|密码|密钥|口令|password|passwd|secret|api[_-]?key|authorization|bearer|access[_-]?key|credential)["']?(?:\s*(?:[:=：]|是|为)\s*["']?[^\s，。；、"']{3,}|\s+[A-Za-z0-9_\-./]{3,}))/i;

/**
 * 在写入和展示前处理明确的密钥格式。
 * 这些前缀足够独特，误伤面小；用于**所有日志/活动/出站**前的打码，不代替 SENSITIVE_RE。
 */
export const SECRET_TOKEN_RE = /(github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+\/-]{20,})/g;

export function safeText(text) {
  let value=String(text);
  for (const name of ['DENIA_CONSOLE_TOKEN','DENIA_ONEBOT_TOKEN','DENIA_CALL_TOKEN','DENIA_ADMIN_TOKEN','DENIA_APP_TOKEN','DENIA_TOOLS_TOKEN','DENIA_WAKE_TOKEN','DENIA_VISUAL_TOKEN',
    ...Object.keys(process.env).filter(k=>k.startsWith('DENIA_SERVICE_'))]) {
    const secret=process.env[name];
    if (secret && value.includes(secret)) value=value.replaceAll(secret,'***');
  }
  return value.replace(new RegExp(SENSITIVE_RE.source, 'gi'), '***')
    .replace(new RegExp(SECRET_TOKEN_RE.source, 'g'), '***');
}
