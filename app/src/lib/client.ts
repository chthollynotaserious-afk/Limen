export type Model = { endpoint: string; name: string };
export type MemoryKey = { role: string; id: string; revision: number };
export type Memory = MemoryKey & { text: string; source: string; createdAt: number };
export type Removed = MemoryKey & { undoUntil: number };
export type Profile = {
  roles: string[];
  role: string | null;
  persona: string;
  personaRevision: number;
  model: Model | null;
  session: string;
  memories: Memory[];
  recall: boolean;
  rest: boolean;
};
export type Reply = { role: string; session: string; requestId: string; reply: string };

export class Problem extends Error {
  constructor(message: string, readonly status = 0, readonly code = '') { super(message); }
}

export function explain(error: unknown) {
  return error instanceof Problem ? error.message : '暂时无法完成，请检查本机服务。';
}

// The local server owns the session. Never put names, notes or credentials in a URL.
export async function post<T>(action: string, body: object = {}): Promise<T> {
  let response: Response;
  let result;
  try {
    response = await fetch(`/api/${action}`, {
      method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Limen': '1' },
      body: JSON.stringify(body)
    });
    result = await response.json();
  } catch {
    throw new Problem('未收到本机服务的回音。请确认 Limen 正在运行。');
  }
  if (!response.ok) {
    throw new Problem(result?.message || '请求未完成，请重试。', response.status, result?.error);
  }
  return result as T;
}
