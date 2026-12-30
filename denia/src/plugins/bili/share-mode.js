// 分享形式与分享文本。共同使用相同校验，避免快照与发送模式不一致。
// 模式：
//   · text（默认）：先发「【B站】标题 + 链接」文本，再发角色短评；
//   · miniapp：旧的小程序卡片（点开会提示已下架，opt-in）；
//   · off：系统不发，链接交给角色写进短评。

export const CARD_MODES = ['off', 'text', 'miniapp'];

/**
 * 把 `biliBridge.share` 收敛成分享模式。
 *
 * 兼容旧值：`card: false` → off；`card: true` 或没写 → text；
 * `cardMode: 'link'` 是 的中间值（当时以为链接卡能显示）→ text。
 *
 * @param {{card?:boolean, cardMode?:string}|null|undefined} share
 * @returns {'off'|'text'|'miniapp'}
 */
export function normalizeCardMode(share) {
  const raw = String(share?.cardMode ?? '').trim().toLowerCase();
  if (raw === 'text' || raw === 'link') return 'text';
  if (raw === 'off' || raw === 'miniapp') return raw;
  return share?.card === false ? 'off' : 'text';
}

function clampText(text, max) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 分享文本：第一行标题，第二行链接（QQ 会把链接识别成可点）。 */
export function buildBiliShareText({ title, jumpUrl } = {}) {
  const cleanTitle = clampText(title, 120) || 'B站视频';
  const url = String(jumpUrl ?? '').trim();
  return `【B站】${cleanTitle}${url ? `\n${url}` : ''}`;
}
