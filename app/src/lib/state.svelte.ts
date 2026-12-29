import { post, Problem, explain, type MemoryKey, type Profile, type Removed, type Reply } from './client';

export type View = 'home' | 'know' | 'days' | 'room';
export type Message = {
  role: string; session: string; requestId: string;
  text: string; note: string | null;
  pending: boolean; reply: string; error: string; refresh?: boolean; fading: boolean;
  sentAt: number; answeredAt: number;
};

const blank: Profile = {
  roles: [], role: null, persona: '', personaRevision: 0, model: null,
  session: '', memories: [], recall: true, rest: false
};

export const app = $state({
  profile: blank,
  loading: true,
  loadError: '',
  view: 'home' as View,
  first: true,
  level: 0.04,
  arrived: false,
  speaking: false,
  calling: false,
  life: false, // LifeSim is off in this preview.
  changing: false,
  opening: false,
  toast: '',
  draft: '',
  messages: [] as Message[],
  edits: [] as (MemoryKey & { text: string })[],
  removed: [] as (Removed & { preview: string })[]
});

let toastTimer: ReturnType<typeof setTimeout>;
export function toast(text: string) {
  clearTimeout(toastTimer);
  app.toast = text;
  toastTimer = setTimeout(() => (app.toast = ''), 3600);
}

export function meet() {
  app.toast = '';
  app.first = true;
  app.arrived = false;
  app.level = 0.04;
}

export function visit(view: View) {
  app.toast = '';
  app.view = view;
}

export function enter() {
  app.first = false;
  app.arrived = false;
  app.level = 1;
  visit('home');
}

let epoch = 0;
let speechTimer: ReturnType<typeof setTimeout>;

function apply(next: Profile) {
  const changed = next.role !== app.profile.role;
  if (changed || next.session !== app.profile.session) {
    // Responses from a previous stay in A must also be ignored after A → B → A.
    epoch++;
    app.messages = [];
    app.draft = '';
    app.speaking = false;
    app.toast = '';
  }
  // Drafts and undo handles are local to this window. Only show a handle
  // for its own role while the note is still absent from that role's list.
  app.removed = app.removed.filter(x => x.undoUntil > Date.now() &&
    (x.role !== next.role || !next.memories.some(m => m.id === x.id)));
  app.profile = next;
}

export async function boot() {
  app.loading = true;
  app.loadError = '';
  try {
    apply(await post<Profile>('state'));
    if (app.profile.role) enter();
    else meet();
  } catch (error) {
    app.loadError = explain(error);
  } finally {
    app.loading = false;
  }
}

type Change = 'remember' | 'edit' | 'remove' | 'undo' | 'persona' | 'session'
  | 'model' | 'settings' | 'switch' | 'create';

// Keep snapshots from overlapping writes in order. Chat replies have no write
// access to the profile and are matched independently by request ID below.
let writes = Promise.resolve();
export function change(action: Change, body: { role: string; [key: string]: unknown }) {
  const started = epoch;
  app.changing = true;
  if (action === 'switch' || action === 'session' || action === 'create') app.opening = true;
  app.toast = '';
  const task = writes.then(async () => {
    const selecting = action === 'create' || action === 'switch';
    if (started !== epoch || (!selecting && body.role !== app.profile.role)) {
      throw new Problem('角色或对话已切换，未保存。');
    }
    try {
      const result = await post<Profile & { removed?: Removed }>(action, body);
      if (result.role !== body.role) throw new Problem('角色已切换，请重新查看。', 409);
      const { removed, ...profile } = result;
      const deleted = removed && app.profile.memories.find(m => m.role === removed.role && m.id === removed.id);
      apply(profile);
      if (removed && deleted) {
        const preview = deleted.text.length > 18 ? deleted.text.slice(0, 18) + '…' : deleted.text;
        app.removed.unshift({ ...removed, preview });
        setTimeout(() => {
          app.removed = app.removed.filter(x => x.undoUntil > Date.now());
        }, Math.max(0, removed.undoUntil - Date.now()) + 10);
      }
    } catch (error) {
      if (error instanceof Problem && [404, 409, 410].includes(error.status)) {
        const fresh = await post<Profile>('state');
        const switched = fresh.role !== app.profile.role;
        apply(fresh);
        if (switched) toast('活动角色已改变，本次操作未保存。');
      }
      throw error;
    }
  });
  const completed = task.finally(() => {
    if (writes === tail) {
      app.changing = false;
      app.opening = false;
    }
  });
  const tail = completed.catch(() => {});
  writes = tail;
  return completed;
}

const remember = /^(?:\/remember(?:\s+|$)|(?:请)?记住(?:\s*[:：，,]|\s+|$))\s*/;

export function send() {
  const text = app.draft.trim();
  const { role, session, rest } = app.profile;
  if (!text || !role || rest || app.opening) return;
  const note = remember.test(text) ? text.replace(remember, '') : null;
  if (note !== null && (!note || note.length > 500)) {
    toast('请在「记住：」后写下 1 至 500 个字。');
    return;
  }
  app.draft = '';
  const requestId = crypto.randomUUID();
  app.messages.push({
    role, session, requestId, text, note, sentAt: Date.now(),
    pending: false, reply: '', error: '', answeredAt: 0, fading: false
  });
  void submit(requestId);
}

export function dismiss(id: string) {
  app.messages = app.messages.filter(m => m.requestId !== id);
}

function fade(id: string) {
  const line = app.messages.find(m => m.requestId === id);
  if (!line) return;
  line.fading = true;
  setTimeout(() => dismiss(id), 2000);
}

export async function syncProfile(requestId: string) {
  if (app.loading || app.changing) return;
  await boot();
  if (app.loadError) return;
  const line = app.messages.find(m => m.requestId === requestId);
  if (line) {
    line.refresh = false;
    line.error = '本机状态已同步，这句话尚未重试。';
  } else {
    toast('已同步本机状态，旧消息不会转发到新对话。');
  }
}

export async function submit(requestId: string) {
  const line = app.messages.find(m => m.requestId === requestId);
  if (!line || line.pending || line.answeredAt || app.profile.rest) return;
  const { role, session, text, note } = line;
  const started = epoch;
  line.pending = true;
  line.error = '';
  try {
    if (note !== null) {
      await change('remember', { role, requestId, text: note });
      if (epoch !== started) return;
      line.reply = `${role} 已记住，可在「其人」查看。`;
    } else {
      // A question sent right after “记住” must see the completed write.
      await writes;
      if (epoch !== started || app.profile.role !== role || app.profile.session !== session) return;
      if (app.profile.rest) throw new Problem('角色正在休息，请先唤醒。');
      const response = await post<Reply>('chat', { role, session, requestId, text });
      if (epoch !== started) return;
      if (response.requestId !== requestId || response.role !== role ||
          response.session !== session || !response.reply?.trim()) {
        throw new Problem('未收到与这句话匹配的回复。');
      }
      line.reply = response.reply;
      app.speaking = true;
      clearTimeout(speechTimer);
      speechTimer = setTimeout(() => (app.speaking = false), Math.min(6000, 500 + line.reply.length * 130));
    }
    line.answeredAt = Date.now();
    // Only completed thoughts fade. A failed request stays until an explicit decision.
    setTimeout(() => fade(requestId), Math.min(90000, 24000 + line.reply.length * 150));
  } catch (error) {
    if (epoch === started) {
      line.error = explain(error);
      line.refresh = error instanceof Problem &&
        ['ROLE_CHANGED', 'SESSION_CHANGED', 'ROLE_RESTING', 'PROFILE_STOPPED'].includes(error.code);
    }
  } finally {
    line.pending = false;
  }
}
