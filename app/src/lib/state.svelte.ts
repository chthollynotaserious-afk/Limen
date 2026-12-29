/* 全部为模拟数据。原型不联网、不落盘；接后端时把这里换成 Tauri IPC。 */
export type View = 'home' | 'know' | 'days' | 'room';
export type Link = 'ok' | 'rest' | 'off';
export interface Said { text: string; failed: boolean; waiting: boolean; reply: string }

export const app = $state({
  view: 'home' as View,
  speaking: false,
  link: 'ok' as Link,
  life: true,
  proactive: false,
  quiet: true,
  pact: false,
  calling: false,
  first: true,
  level: 0.04,      // 画面苏醒程度 0..1
  arrived: false,   // 全部配好，有什么出现了
  retrying: false,
  toast: '',
  said: [] as Said[],
  memories: [
    { text: '周四下午你没有课，总把麻烦事留到那天。', source: '你亲口说的 · 三日前' },
    { text: '你不喝冰的，胃会不舒服。', source: '你亲口说的 · 上周' },
    { text: '你近来睡得比从前晚。', source: '我猜的，还没问过你 · 昨日' },
    { text: '你应过我，把阳台那盆薄荷拍给我看。', source: '约定 · 还没等到' }
  ]
});

let timer: ReturnType<typeof setTimeout>;
export function toast(text: string) {
  app.toast = text;
  clearTimeout(timer);
  timer = setTimeout(() => (app.toast = ''), 2800);
}

export function send(text: string) {
  if (!text.trim() || app.link === 'rest') return;
  app.said.push({ text: text.trim(), failed: app.link === 'off', waiting: app.link === 'ok', reply: '' });
  const m = app.said[app.said.length - 1];
  if (m.waiting) setTimeout(() => { m.waiting = false; m.reply = '嗯，我听见了。慢慢说，我不走。'; }, 1500);
}

export function retry() {
  app.retrying = true;
  setTimeout(() => { app.retrying = false; app.link = 'ok'; toast('又听得见了。没送到的话不会自己重发'); }, 1500);
}

export function meet() {
  app.first = true;
  app.arrived = false;
  app.level = 0.04;
}

export function enter() {
  app.first = false;
  app.arrived = false;
  app.level = 1;
  app.view = 'home';
}
