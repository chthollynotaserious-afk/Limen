/**
 * Is a newer sentence the same statement as an older one, or does it take the older one back?
 * Text only and deliberately strict: a "no" keeps both memories, a wrong "yes" hides one.
 */
import { stripForMeaning } from './provenance.mjs';

// Said around a statement without changing it. No negation, time, number or person here.
const FILLER = /(?:先?记(?:着|住|一下)|再说一遍|说过啦|说过了|搞错了?|记错了?|说错了?|弄错了?|打错了?|不好意思|抱歉|更正|对了|其实|已经|现在|早就|本来|真的|那个|这个|关于|不对|[啊呀哦噢嘛啦呢吧嗯哎呃诶哈了的]|(?<!不)对(?=[，,。]))/g;
const LEAD = /^(?:[啊哦噢呃嗯哎]|抱歉|等等|等下|不好意思|[，,\s])*(?:不对|不是(?=[，,啊呀吧])|我?(?:说|记|搞|弄|打)错了?|更正)[啊呀哦了]*[，,。:：\s]*/;
// Somebody else, people in general, a guess, a condition, or what was said rather than what is.
const ELSEWHERE = /(?:的人|有人|别人|人家|大家|他|她|它|们|谁|所有|每个|有些|有的|几个|多少|一般|通常|据说|听说|如果|要是|假如|的话|就好了|希望|可能|也许|大概|好像|应该|说不定|是不是|没有?说过|吗|难道)/;
const NEGATION = /(?:不是|没有|并非|不再|没|不(?!过(?!敏)|仅|但|然|如|管|论|同))/g;
/** May this sentence be taking something back? Everything takesBack() accepts has one of these. */
export const MAYBE_CORRECTS = /(?:不|没|并非|改|换|变成|取消|作废|错)/;
const REPLACED = /(?:改成|改到|改为|换成|换到|变成)/;
const CALLED_OFF = /(?:取消|作废|不算数)/;
// "not that…, not all, not very": what follows is a degree or a reason, not the statement itself.
const DEGREE = /^(?:那么|这么|所有|每|很|太|特别|怎么|什么|说|只|仅|光|因为|故意|一定|完全|不|没)/;

const bare = (s) => stripForMeaning(s);
const core = (s) => bare(String(s ?? '').replace(FILLER, ''));
const chars = (s) => new Set(s);
const within = (s, set) => [...s].every((c) => set.has(c));
/** Common word pairs, so that "in the same characters" is not taken for "about the same thing". */
const pairs = (s) => { const out = new Set(); for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2)); return out; };
const sharesPair = (a, b) => { const p = pairs(b); for (const x of pairs(a)) if (p.has(x)) return true; return false; };

/** Do 我 and 你 point to the same people in both sentences? `turned`: the two speakers were talking to each other. */
function samePeople(older, newer, turned) {
  const swap = (s) => s.replace(/[我你]/g, (c) => (c === '我' ? '你' : '我'));
  const who = (s) => ['我', '你'].filter((c) => s.includes(c)).join('');
  const a = who(older), b = who(turned ? swap(newer) : newer);
  return a === '' || b === '' || a === b || (a.length !== b.length && (a.includes(b) || b.includes(a)));
}

/** What a sentence says, without the words that say nothing and without 我/你. */
export const statementKey = (s) => core(s).replace(/[我你]/g, '');

/** The same statement said again: nothing differs but words that say nothing. */
export function sameStatement(older, newer, { turned = false } = {}) {
  const a = statementKey(older);
  return a.length > 1 && a === statementKey(newer) && samePeople(older, newer, turned);
}

/** Does `newer` say that `older` is not (or no longer) so? Same subject and same statement, or false. */
export function takesBack(older, newer, { turned = false } = {}) {
  if (/[?？]\s*$/.test(newer) || !samePeople(older, newer, turned)) return false;
  const said = String(newer).replace(LEAD, '');
  if (ELSEWHERE.test(said) && !ELSEWHERE.test(older)) return false;
  const old = core(older).replace(/[我你]/g, '');
  const oldSet = chars(old + '我你');
  if (old.length < 2) return false;
  let before = ''; // earlier clauses: an elided subject is only taken from them when they are about the old statement
  for (const clause of said.split(/[，,。；;！!\s]+/).filter(Boolean)) {
    const rest = (at) => core(before + clause.slice(0, at));
    const known = (s) => within(s, oldSet);
    const covers = (s) => [...old].filter((c) => s.includes(c)).length / old.length;
    if (/不|没|并非/.test(older) === /不|没|并非/.test(clause) && !REPLACED.test(clause) && !CALLED_OFF.test(clause)) { before += clause; continue; }
    for (const m of clause.matchAll(NEGATION)) {
      const head = rest(m.index);
      const raw = clause.slice(m.index + m[0].length);
      const tail = core(raw.split(/而是|应该是|改成|改到|改为|换成|换到/)[0]);
      if (/不|没|并非/.test(head) || DEGREE.test(raw) || !known(head) || !known(tail)) continue;
      const about = head + tail;
      if ((sharesPair(tail, old) || (tail.length === 1 && old.includes(tail) && head.length > 0)) && covers(about) >= 0.6) return true;
    }
    const swap = REPLACED.exec(clause) || CALLED_OFF.exec(clause);
    if (swap) {
      const head = rest(swap.index);
      if (known(head) && sharesPair(head, old) && covers(head) >= 0.5) return true;
    }
    before += clause;
  }
  return false;
}
