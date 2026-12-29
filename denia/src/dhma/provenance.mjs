/**
 * Who said a memory, how it was produced, and how its speaker is shown.
 *
 * speaker_role is decided by the host from stable account ids, never from a nickname:
 *   'owner' | 'self' (Denia) | 'other' | 'none' (nobody spoke: summary, system) | 'unknown' (id missing or conflicting)
 *   NULL = row written before provenance was recorded. It stays NULL; nothing is guessed into it.
 * origin: 'message' | 'summary' | 'inferred' | 'relay' | 'lifesim' | 'game' | 'tool' | 'unknown', NULL as above.
 *   'lifesim' = her simulated life, 'game' = something the Minecraft client did, 'tool' = a tool's result. Only the
 *   host that holds the record may set these; her saying so in chat stays a 'message'.
 */

/** Nightly small-model summary of a rotated session: nobody said it, and nobody checked it. */
export const ROTATION_SOURCE = 'rotation-dhma';
/** Taken-over friend chat: the digest, and (in the friend's own scope) the relayed messages themselves. */
export const HANDOFF_SOURCE = 'handoff-eavesdrop';
export const ROTATION_ACTOR = '对话摘要(未核实)';
export const HANDOFF_ACTOR = 'Denia旁听';

const ROLES = new Set(['owner', 'self', 'other', 'none', 'unknown']);
const ORIGINS = new Set(['message', 'summary', 'inferred', 'relay', 'lifesim', 'game', 'tool', 'unknown']);
const oneOf = (set, v) => (v === null || v === undefined ? null : (set.has(String(v)) ? String(v) : 'unknown'));
export const normalizeRole = (v) => oneOf(ROLES, v);
export const normalizeOrigin = (v) => oneOf(ORIGINS, v);

const idOf = (v) => String(v ?? '').trim();

/** Role from account ids. `isOwner` can only contradict the ids, it never grants the role by itself. */
export function speakerOf({ senderId, ownerId, selfId = '', isSelf = false, isOwner = undefined } = {}) {
  const id = idOf(senderId);
  const owner = idOf(ownerId);
  const self = idOf(selfId);
  const speaker = (speakerRole) => ({ speakerId: id || null, speakerRole });
  if (isSelf) return speaker(id && self && id !== self ? 'unknown' : 'self');
  if (!id || (self && id === self)) return speaker('unknown');
  if (owner && id === owner) return speaker(isOwner === false ? 'unknown' : 'owner');
  return speaker(isOwner === true ? 'unknown' : 'other');
}

/** Memory scope of a conversation; '' for anything that is not a well-formed key, which then recalls nothing. */
export function memoryScopeOf(key, ownerId) {
  const m = /^(group|private):([1-9]\d*)$/.exec(String(key ?? ''));
  if (!m) return '';
  return m[1] === 'private' && m[2] === idOf(ownerId) ? 'owner_private' : m[0];
}

/** Original send time in ms, or undefined when it is missing or impossible. */
export function messageTime(value, now = Date.now()) {
  const t = Number(value);
  return Number.isFinite(t) && t > 1e12 && t <= now + 5 * 60_000 ? Math.round(t) : undefined;
}

export function isSummary(row) {
  if (row.origin) return row.origin === 'summary';
  return row.source === ROTATION_SOURCE
    || (row.source === HANDOFF_SOURCE && (row.actor === HANDOFF_ACTOR || row.scope === 'owner_private'));
}

export function isSelf(row) {
  return row.speaker_role ? row.speaker_role === 'self' : row.actor === 'Denia' && !isSummary(row);
}

/**
 * The owner speaking in the owner's own private chat. For rows without a recorded role this rests on
 * the scope, which the host derives from the owner's account id, not on the name.
 */
export function isOwnerSpeaking(row) {
  if (row.scope !== 'owner_private' || isSummary(row)) return false;
  if (row.origin && row.origin !== 'message') return false;
  return row.speaker_role ? row.speaker_role === 'owner' : row.actor !== 'Denia' && row.actor !== '系统';
}

/** Records that nobody said: a guess, a simulated day, a game action, a tool result. */
const RECORD_LABELS = { inferred: 'Denia的推断(未核实)', lifesim: 'Denia的生活记录', game: 'Minecraft记录', tool: '工具结果' };

/** Did somebody say this, as far as we know? Her own words and summaries are not evidence for a fact. */
export const isOwnOrDerived = (row) => isSelf(row) || isSummary(row) || row.origin === 'inferred';

/**
 * Rows from before provenance whose ts_utc is when they were imported or summarised, not when it happened.
 * Newer rows carry the original time in ts_utc and, when it differs, the write time in meta.recordedAt.
 */
export function timeNote(row) {
  if (row.origin || row.speaker_role) return '';
  if (row.source === ROTATION_SOURCE) return '整理';
  return row.source === 'backfill' || row.source === 'history' ? '录入' : '';
}

/** Same person? Ids decide when recorded; a row with an id never matches one without. */
export function subjectKey(row) {
  if (isSummary(row)) return `summary:${row.source}`;
  if (RECORD_LABELS[row.origin]) return `record:${row.origin}`;
  return row.speaker_id ? `id:${row.platform || ''}:${row.speaker_id}` : `name:${row.speaker_role || ''}:${row.actor}`;
}

const RESERVED_NAME = /主[人入亻]|denia|owner|系统|对话摘要|旁听|minecraft记录|生活记录|工具结果|推断/;
// Accents and the usual Cyrillic/Greek look-alikes. Not complete: ids decide, this only labels.
const LOOKALIKE = { а: 'a', α: 'a', е: 'e', ε: 'e', і: 'i', ι: 'i', ı: 'i', о: 'o', ο: 'o', ԁ: 'd', п: 'n', ո: 'n', ԝ: 'w', г: 'r' };
const foldName = (name) => String(name ?? '').normalize('NFKD').toLowerCase()
  .replace(/[^\p{L}\p{N}]/gu, '').replace(/[^\x00-\x7f]/g, (c) => LOOKALIKE[c] || c);
/** One-line nickname that cannot open a new "- name: text" entry. */
const cleanName = (name) => String(name ?? '')
  .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}:：→]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || '未知';

/** Name shown for someone who is not verified as the owner or Denia. */
export function safeName(name) {
  const shown = cleanName(name);
  return RESERVED_NAME.test(foldName(name)) ? `${shown}(昵称,身份未核实)` : shown;
}

/** Speaker label used when a memory is injected. */
export function displayName(row) {
  if (row.source === ROTATION_SOURCE) return ROTATION_ACTOR;
  if (isSummary(row)) return row.source === HANDOFF_SOURCE ? HANDOFF_ACTOR : ROTATION_ACTOR;
  if (RECORD_LABELS[row.origin]) return RECORD_LABELS[row.origin];
  // Nicknames are not unique: in shared scopes the verified owner is marked, and nobody else can be,
  // because a nickname containing the mark gets the unverified label below.
  if (row.speaker_role === 'owner' && row.scope !== 'owner_private') return `${cleanName(row.actor)}(主人)`;
  if (row.speaker_role === 'owner' || isSelf(row) || (!row.speaker_role && isOwnerSpeaking(row))) return cleanName(row.actor);
  return safeName(row.actor);
}

/** Letters, digits and Han only: used to compare sentences up to punctuation and spacing. */
export function stripForMeaning(text) {
  return String(text ?? '')
    .replace(/\[CQ:[^\]]*\]/g, '')
    .replace(/\[(?:图片|表情|语音|视频|文件)[^\]]*\]/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\[轮转沉淀\]\s*/, '')
    .toLowerCase()
    .replace(/[^\p{Script=Han}a-z0-9]/gu, '');
}

/**
 * Text handed to the nightly small model for one rotated session, plus the message id of each line
 * (null when unknown), so lines corrected or deleted before that night can still be taken out.
 * System entries are left out: after a takeover one of them is the digest of a friend's private chat.
 */
export function rotationSample(messages = [], { ownerId = '', selfId = '' } = {}) {
  const lines = [];
  const messageIds = [];
  for (const m of messages.filter((x) => x && x.kind !== 'system').slice(-16)) {
    const text = String(m.rawMessage || m.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!text) continue;
    const { speakerRole } = speakerOf({ senderId: m.userId, ownerId, selfId, isSelf: m.isSelf === true || Boolean(selfId && idOf(m.userId) === idOf(selfId)) });
    const name = speakerRole === 'owner' ? '主人' : (speakerRole === 'self' ? 'Denia' : safeName(m.sender || '对方'));
    lines.push(`${name}: ${text}`);
    messageIds.push(realMessageId(m.messageId));
  }
  return { sample: lines.join('\n').slice(0, 1400), messageIds };
}

/**
 * Does a summary line repeat this withheld sentence, said by someone known as `names`? Compared without
 * 我, since a summary turns "我…" into "甲…". The name nearest before the sentence says whose it is; one
 * of `others` there spares the line. Short sentences must be nearly the whole line, or ordinary lines
 * would be caught too. Text only: a reworded summary is not recognised.
 */
export function repeatsSentence(line, { content, names = [], others = [] } = {}) {
  const a = stripForMeaning(line).replace(/我/g, '');
  const b = stripForMeaning(content).replace(/我/g, '');
  const at = b.length >= 3 ? a.indexOf(b) : -1;
  if (at < 0) return false;
  const before = a.slice(0, at);
  if (/(?:不是|并非|没有|不再|取消|[不没未]|(?<![特个分区级性])别)$/.test(before)) return false;
  const mine = names.map(stripForMeaning).filter(Boolean);
  const endOf = (list) => Math.max(-1, ...list.map((n) => (before.includes(n) ? before.lastIndexOf(n) + n.length : -1)));
  const own = endOf(mine);
  if (endOf(others.map(stripForMeaning).filter((n) => n && !mine.includes(n))) > own) return false;
  if (mine.length > 0 && String(content).includes('我') && own < 0
    && before.replace(/听说|据说|表示|提到|自称|对方|好友|群友|用户|有人|[他她说]/g, '')) return false;
  return b.length >= 8 || isNearly(line, { content, names });
}

/** Is the line little more than this sentence, apart from who said it? */
export function isNearly(line, { content, names = [] }) {
  const size = (s) => stripForMeaning(s).replace(/我/g, '').length;
  const text = String(line ?? '').replace(/^\[轮转沉淀\]\s*/, '');
  const label = /^[-\s]*([^：:]{1,60})[：:]/.exec(text)?.[1];
  const rest = size(text) - size(content);
  return rest <= 4 || [label, ...names].some((n) => n && stripForMeaning(text).startsWith(stripForMeaning(n)) && rest - size(n) <= 4);
}

/** Platform message id; placeholders and ids made up by the bridge (ho_…) are not evidence of a message. */
export function realMessageId(value) {
  const id = idOf(value);
  return id && !/^(?:0|-1|undefined|null|NaN)$|^ho_/.test(id) ? id : null;
}
