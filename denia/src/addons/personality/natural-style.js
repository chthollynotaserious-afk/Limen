// 自然对话风格层（独立、纯函数、默认不额外调用模型）。
//
// 目的：修正“每句都像完整小作文 / 用判词评价对方这句话 / 每句句号结尾”的固定腔调。
// 约束：
//   · 不读人格卡、不改人格卡；这里只生成一段“本轮表达方式”的增量提示。
//   · 不新增模型调用；分类靠关键词/结构规则。
//   · 严肃 / 学习 / 开发场景显式让位给“准确、完整”，不强行缩短。
//   · 输出后处理只做“去掉闲聊句末句号”这一件确定的事，不改写、不删内容。

export const SCENES = Object.freeze([
  'daily', 'banter', 'short_qa', 'emotional', 'learning', 'serious', 'dev', 'bypass',
]);

// 判定顺序：技术 > 严肃 > 学习 > 情绪 > 短问答 > 斗嘴 > 日常。
// “怎么/为什么”单独出现太常见，必须同时带问号或明确的学习词才算学习。
const DEV_RE = /(报错|异常|堆栈|日志|代码|函数|接口|部署|编译|重构|依赖|版本|回滚|命令行|终端|脚本|git|npm|pnpm|node|python|java|docker|kubernetes|api|json|yaml|sql|bug|crash|error|exception|stack|typescript|javascript|regex|正则)/i;
const SERIOUS_RE = /(严肃|认真|很重要|重要的事|决定|合同|工作|面试|辞职|工资|钱|投资|健康|生病|医院|手术|去世|分手|离婚|焦虑|抑郁|自杀|报警|法律|官司)/;
const LEARN_RE = /(解释|原理|为什么|怎么|如何|区别|概念|定义|证明|推导|学习|教我|作业|考试|题目|知识点|公式|定理)/;
const EMO_RE = /(难受|难过|伤心|委屈|崩溃|烦死|好累|累了|孤独|害怕|生气|开心|高兴|想哭|哭了|压力|失眠|emo|心累)/i;
const BANTER_RE = /(哈哈|笑死|草|蚌|绷|乐了|逗|开玩笑|嘴硬|损|你小子|整活|乐子)/;

const QUESTION_RE = /[?？]\s*$/;
const SHORT_RE = /(吗|呢|啥|谁|哪|多少|几点|是不是|有没有)/;

/**
 * 根据“对方这一条消息”判断本轮场景。纯规则，无副作用。
 * @param {string} text
 * @param {{ isOwner?: boolean }} [opts]
 * @returns {'daily'|'banter'|'short_qa'|'emotional'|'learning'|'serious'|'dev'|'bypass'}
 */
export function classifyTurn(text, opts = {}) {
  const t = String(text ?? '').trim();
  if (!t) return 'daily';
  // 斜杠/感叹号开头视为命令，不套任何聊天风格。
  if (/^[/!！]/.test(t)) return 'bypass';
  if (DEV_RE.test(t)) return 'dev';
  if (SERIOUS_RE.test(t)) return 'serious';
  if (LEARN_RE.test(t) && (QUESTION_RE.test(t) || /解释|原理|区别|概念|学习|教我|作业|考试|知识点|公式|定理/.test(t))) {
    return 'learning';
  }
  if (EMO_RE.test(t)) return 'emotional';
  if (t.length <= 14 && (QUESTION_RE.test(t) || SHORT_RE.test(t))) return 'short_qa';
  if (BANTER_RE.test(t)) return 'banter';
  return 'daily';
}

const COMMON = '（只调整表达方式，不改变人格。）';

const BLOCKS = Object.freeze({
  daily: `【聊天方式】闲聊时用自然的短句回应，避免重复套话。${COMMON}`,
  banter: `【聊天方式】这是斗嘴/玩梗：可以短、可以损、可以不接；别解释笑点，也别把每句都接成完整判断。句末不用加句号，不要用“这句话接得漂亮”这种点评腔。${COMMON}`,
  short_qa: `【聊天方式】这是短问答：直接给答案，不铺垫、不总结、不反问“还有什么可以帮你”。句末不用加句号。${COMMON}`,
  emotional: `【聊天方式】对方在说情绪：先接住情绪，不要讲道理、列建议、下结论；不要用模板安慰。可以短，可以只说一句。句末不用加句号。${COMMON}`,
  learning: `【聊天方式】这是学习/解释：概念、条件、例子和关键推理要讲清楚；标点正常用。不要为了像聊天而压成半句，也不要套用闲聊的短句规则。尽量把完整的因果解释、例子和步骤放在 1~2 条结构清晰的消息里一次讲完，不要拆成十来条碎片连发。${COMMON}`,
  serious: `【聊天方式】这是正经事：准确、完整优先，关键条件、步骤、风险要写全；标点正常用。不要用梗、口头禅或单字判词代替信息。同一件事的结论、条件与风险尽量合并在 1~2 条内写完，不要一句一条刷屏。${COMMON}`,
  dev: `【聊天方式】这是开发/技术任务：先给能用的答案，命令、代码、报错原文、步骤要完整准确；标点正常用；不要用梗或口头禅替代信息。分析结果、排障步骤或代码说明尽量合并在 1~2 条完整消息里发出，不要拆成很多条；需要同时确认已读、自然收尾或设置唤醒时，可直接在 qq_send_message 传入 throughSeq / afterAction，避免多跑工具轮次。${COMMON}`,
  bypass: '',
});

/**
 * 生成本轮风格提示块。禁用时返回空串，保证 prompt 与旧行为逐字节一致。
 * @param {string} scene
 * @param {{ enabled?: boolean }} [opts]
 */
export function buildNaturalStyleBlock(scene, opts = {}) {
  if (opts.enabled === false) return '';
  const key = SCENES.includes(scene) ? scene : 'daily';
  const block = BLOCKS[key] || '';
  return block ? `${block}\n\n` : '';
}

const CASUAL = new Set(['daily', 'banter', 'short_qa', 'emotional']);

const TOOL_HONESTY = [
  '【别把没做成说成做成了】',
  '- 工具失败/没做成时，照实说哪一步失败、下一步怎么办；不要用“懒得/不想/没兴趣”当理由，也不要声称已经完成。',
].join('\n');

/**
 * 全局执行诚实性规则：跨所有场景生效，不与闲聊表达卫生耦合。
 * @param {{ enabled?: boolean }} [opts]
 */
export function buildToolHonestyBlock(opts = {}) {
  if (opts.enabled === false) return '';
  return `${TOOL_HONESTY}\n\n`;
}

// DNR 3B：表达卫生层只管闲聊表达卫生，工具诚实性已独立拆出到 buildToolHonestyBlock。
const HYGIENE_CASUAL = '【别把聊天做成结案】没问“怎么办”就不收结论、闲聊也别分点罗列；反馈只接当下这句，不要复述成永久规则，也不用解释“学会了什么”或比喻升华。';
const HYGIENE_SERIOUS = '';

/**
 * 表达卫生提示块。只在 casual 场景补“别结案/不分点/别复述规则/别解释学习”，
 * 非闲聊场景（严肃/学习/开发/bypass）返回空串，工具诚实性由全局 staticBlock 覆盖。
 */
export function buildReplyHygieneBlock(scene, opts = {}) {
  if (opts.enabled === false) return '';
  if (scene === 'bypass') return '';
  const key = scene == null ? 'daily' : scene;
  const casual = CASUAL.has(key);
  const block = casual ? HYGIENE_CASUAL : HYGIENE_SERIOUS;
  return block ? `${block}\n\n` : '';
}

const TIC_RE = /(这句话|这话|接得|接的|没接|比之前|比刚才|我认|掂量|守着|不拦|记下了|收下了|收不回去|认得|很稳|很重|很轻|很沉)/;

/**
 * 检查自己最近几条回复里是否有明显的模板腔。
 * 只返回“模式标签”，不回传原句 —— 避免在 prompt 里再次示范这些说法。
 * @param {Array<{isSelf?: boolean, text?: string, plain?: string}>} messages
 * @param {{ sample?: number }} [opts]
 * @returns {{ reasons: string[], score: number, sample: number } | null}
 */
export function detectSelfTics(messages, opts = {}) {
  const sample = Math.max(4, Math.min(20, Number(opts.sample) || 8));
  const texts = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.isSelf)
    .map((m) => String(m.text || m.plain || '').trim())
    .filter(Boolean)
    .slice(-sample);
  const n = texts.length;
  if (n < 3) return null;
  const endPeriod = texts.filter((t) => /。$/.test(t)).length;
  const ticHits = texts.filter((t) => TIC_RE.test(t)).length;
  const multiSentence = texts.filter((t) => (t.match(/[。！？!?]/g) || []).length >= 2).length;
  const reasons = [];
  if (endPeriod >= Math.ceil(n * 0.6)) reasons.push('句末几乎都带句号');
  if (ticHits >= 2) reasons.push('爱评价对方“这句话/这话”或下判词');
  if (multiSentence >= Math.ceil(n * 0.5)) reasons.push('习惯把话说成完整的两三句');
  if (!reasons.length) return null;
  const score = Math.round(((endPeriod + ticHits + multiSentence) / (n * 3)) * 100);
  return { reasons, score, sample: n };
}

/**
 * 把自查结果变成一句轻量提示。DNR 3B 起默认关闭，仅显式传 { enabled: true } 时启用。
 * @param {{ reasons?: string[] } | null} info
 * @param {{ scene?: string, enabled?: boolean }} [opts]
 */
export function buildSelfAwarenessLine(info, opts = {}) {
  if (opts.enabled !== true) return '';
  if (!info || !Array.isArray(info.reasons) || info.reasons.length === 0) return '';
  if (!CASUAL.has(opts.scene || 'daily')) return '';
  return `【自查】你最近几条回复有模板腔：${info.reasons.join('；')}。这一轮直接回应内容，别延续这种写法；不用向对方解释这条自查。\n\n`;
}

/**
 * 输出后处理：只去掉“短闲聊消息”末尾的一个句号。
 * 不做任何改写、缩写、删句；代码/链接/多行/长消息/严肃场景全部跳过。
 * @param {string} text
 * @param {{ scene?: string, enabled?: boolean }} [opts]
 */
export function applyNaturalStylePost(text, opts = {}) {
  if (opts.enabled === false) return String(text ?? '');
  const s = String(text ?? '');
  if (!CASUAL.has(opts.scene || 'daily')) return s;
  if (!s || s.length > 40) return s;
  if (/[\r\n]/.test(s)) return s;
  if (/```|https?:\/\/|www\./i.test(s)) return s;
  return /。$/.test(s) ? s.slice(0, -1) : s;
}

/**
 * 从消息列表里取最近的 maxRecent 条，但最多保留 selfLimit 条“自己发的”。
 * 返回按时间从新到旧排列（调用方按这个顺序塞进快照，最后再 reverse）。
 * @param {Array<{isSelf?: boolean}>} messages
 * @param {number} maxRecent
 * @param {number} selfLimit
 */
export function pickRecentMessages(messages, maxRecent, selfLimit) {
  const list = Array.isArray(messages) ? messages : [];
  const max = Number.isFinite(Number(maxRecent)) ? Math.max(0, Math.floor(Number(maxRecent))) : 0;
  const selfMax = Number.isFinite(Number(selfLimit)) ? Math.max(0, Math.floor(Number(selfLimit))) : 0;
  const out = [];
  let selfCount = 0;
  for (let i = list.length - 1; i >= 0 && out.length < max; i -= 1) {
    const msg = list[i];
    if (!msg) continue;
    if (msg.isSelf) {
      if (selfCount >= selfMax) continue;
      selfCount += 1;
    }
    out.push(msg);
  }
  return out;
}
