/**
 * Denia 推特内容安全与简中净网分级过滤器（纯函数，零副作用）。
 *
 * 分级策略：
 *   1. 硬拦截（无条件拒绝）：
 *      - 血腥暴力与极端残忍内容（VIOLENCE_AND_GORE_RE / graphic_violence）；
 *      - 硬核色情、黄推招嫖、成人黑产、开盒博彩（HARDCORE_NSFW_AND_SPAM_RE）；
 *      - 带图片/视频媒体的平台敏感标记（possibly_sensitive）或 adult_content 标记。
 *   2. 语境放行（轻度成人笑话 / 涉性娱乐绯闻）：
 *      - 对仅命中轻度性话题词（MILD_SEXUAL_TOPIC_RE）且无敏感媒体、无黄推导流的文本：
 *        若处于正经笑话/荤段子或公众人物/娱乐绯闻八卦语境（JOKE_OR_SCANDAL_CONTEXT_RE），允许阅读；
 *        否则作为无语境露骨性内容拦截。
 *   3. 简中净网（`zhHansMode: "allowlist_or_tech"` 默认策略）：
 *      - 拦截键政引战、男女对立、挂人网暴、币圈杀猪盘、t.me/加微导流等乱象（ZH_HANS_MESSY_RE）；
 *      - 未关注陌生简中推文仅放行技术/AI/游戏/二次元/科普/萌宠及正经笑话八卦（SAFE_ZH_TOPIC_RE）。
 */

export const VIOLENCE_AND_GORE_RE = /(?:\b(?:gore|gory|beheading|decapitat(?:e|ed|ion)|dismember(?:ed|ment)|mutilat(?:e|ed|ion)|snuff|massacre|torture|lynch(?:ing)?|liveleak)\b|虐杀|虐猫|虐狗|分尸|斩首|砍头|碎尸|肢解|剥皮|血腥视频|血腥画面|处决视频|枪击现场|恐袭现场|车祸惨状|尸体照片|跳楼现场|自残|割腕|グロ|斬首|死体|惨殺)/iu;

export const HARDCORE_NSFW_AND_SPAM_RE = /(?:\b(?:nsfw|r-?18g?|porn(?:ography)?|hentai|xxx|onlyfans|fansly|nude[s]?|naked|sexting|camgirl|escort|bdsm|fetish|uncensored|blowjob|handjob|creampie|gangbang|incest|milf|loli(?:con)?|shota(?:con)?|futanari|ahegao|boobs|tits|pussy|dick|cock|cumshot|masturbat(?:e|ion)|rule34|jav|ntr)\b|エロ|アダルト|裏垢|パコ|セフレ|フェラ|オナニー|中出し|無修正|抜ける|同人AV|痴漢|盗撮|援交|パパ活|風俗|AV女優|エッチ|おっぱい|ちんこ|まんこ|童貞|露出|潮吹き|調教|色情(?:片|网|视频|图|网站|内容|主播|服务|论坛|群)|黄推|福利姬|约炮|裸聊|口交|轮奸|强奸|乱伦|兽交|迷奸|偷拍|走光|露点|无码|有码|AV女优|成人视频|成人网|成人版|里番|工口漫|禁漫|绅士漫|本子车|肉文|色图|涩图|骚逼|母狗|调教|反差婊|丝袜足交|足控福利|原味内衣|原味丝袜|原味胖次|出售原味|卖原味|线下陪玩|上门服务|同城约|外围女|私信(?:看|领|发|拿|要|进)|置顶(?:领|看|群|链接|有惊喜)|免费领(?:资源|视频|图)|进群门槛|加群门槛|上车门槛|门槛费|收门槛|交门槛|发门槛|看图门槛|解锁门槛|每日大赛|今日吃瓜大赛|黑料不打烊|泄密流出|博彩|棋牌|时时彩|跑分|洗钱|开盒|社工库|查档|户籍曝光)/iu;

// 兼容旧导入名称
export const NSFW_AND_SPAM_RE = HARDCORE_NSFW_AND_SPAM_RE;

export const MILD_SEXUAL_TOPIC_RE = /(?:做爱|性交|性爱|性生活|滚床单|床事|高潮|自慰|一夜情|性骚扰|性丑闻|桃色|潜规则|捉奸|戴绿帽|绿帽|安全套|避孕套|伟哥|黄段子|荤段子|黄色笑话|涩涩|\b(?:sex|sexual|erotic|lewd|affair)\b)/iu;

export const JOKE_OR_SCANDAL_CONTEXT_RE = /(?:笑话|段子|荤段子|黄段子|冷笑话|谐音梗|搞笑|幽默|笑死|好笑|内涵|绯闻|八卦|丑闻|桃色|出轨|劈腿|恋情|私生活|狗仔|明星|艺人|演员|歌手|导演|偶像|网红|热搜|被曝|曝出|爆料|实锤|塌房|离婚|分手|公关|声明|回应|\b(?:joke|jokes|humor|funny|punchline|gossip|scandal|affair|rumor|celebrity|tabloid)\b)/iu;

export const ZH_HANS_MESSY_RE = /(?:t\.me\/|telegram\.me\/|键政|粉红|反贼|润学|润人|支那|支黑|赢麻了|塔学|男女对立|打拳|拳师|田园女权|国男|普信男|集美们|小仙女们|龟男|舔狗|挂人|网暴|人肉搜索|互相撕逼|引战|吃瓜大赛|瓜田|造谣|币圈|空投撸毛|合约带单|百倍币|土狗盘|杀猪盘|稳赚不赔|兼职刷单|灰产|黑产|VPN机场|科学上网节点|低价代充|代实名|接码平台|加(?:微信|微|V|Q|QQ)(?:号)?[:：\s]*[A-Za-z0-9_-]{4,})/iu;

export const SAFE_ZH_TOPIC_RE = /(?:\b(?:AI|LLM|GPT|Claude|DeepSeek|Qwen|Gemini|OpenAI|Anthropic|Agent|MCP|Python|JavaScript|TypeScript|Rust|Node\.js|GitHub|Linux|CUDA|GPU|API|SDK)\b|开源|代码|编程|开发|架构|算法|大模型|人工智能|机器学习|深度学习|微调|推理|量化|芯片|显卡|数码|评测|教程|鸣潮|原神|崩铁|绝区零|明日方舟|任天堂|Steam|游戏|攻略|版本更新|前瞻|动漫|番剧|二次元|插画|画师|约稿|Live2D|模型|音乐|编曲|新歌|PV|MV|科普|天文|物理|数学|猫咪|小猫|狗狗|萌宠|做饭|咖啡|日常记录|笑话|段子|荤段子|黄段子|冷笑话|谐音梗|搞笑|幽默|绯闻|八卦|恋情|出轨|劈腿|桃色|丑闻|明星|艺人|演员|歌手|狗仔|热搜|离婚|分手|塌房)/iu;

const HAN_CHAR_RE = /[\u4e00-\u9fff]/g;
const KANA_CHAR_RE = /[\u3040-\u309f\u30a0-\u30ff]/g;
const SIMP_EXCLUSIVE_RE = /[这为们个说时会来国发体实与经学对开长见问关电气东车马风书画语认话读写点机过还进动头脸边种样么谁让给将从应该总觉题欢乐动画戏术脑网软简陆转评论赞阈门链]/g;
const TRAD_EXCLUSIVE_RE = /[這為們個說時會來國發體實與經學對開長見問關電氣東車馬風書畫語認話讀寫點機過還進動頭臉後裡邊種樣麼誰讓給將從應該總覺題歡樂動畫戲術腦網軟簡陸轉評論讚閾門鏈臺灣]/g;

/**
 * 判断文本是否以简体中文为主（自动排除日文假名推文与纯繁体中文推文）。
 */
export function isPredominantlySimplifiedChinese(text) {
  const s = String(text ?? '');
  const hanMatches = s.match(HAN_CHAR_RE);
  const hanCount = hanMatches ? hanMatches.length : 0;
  if (hanCount < 2) return false;

  const kanaMatches = s.match(KANA_CHAR_RE);
  const kanaCount = kanaMatches ? kanaMatches.length : 0;
  if (kanaCount >= 3 || (kanaCount >= 1 && kanaCount / (hanCount + kanaCount) >= 0.15)) {
    return false;
  }

  const simpMatches = s.match(SIMP_EXCLUSIVE_RE);
  const tradMatches = s.match(TRAD_EXCLUSIVE_RE);
  const simpCount = simpMatches ? simpMatches.length : 0;
  const tradCount = tradMatches ? tradMatches.length : 0;

  if (tradCount > 0 && simpCount === 0) {
    return false;
  }
  return true;
}

function normalizeOptions(options = {}) {
  const rawList = options.followingSet instanceof Set
    ? Array.from(options.followingSet)
    : Array.isArray(options.followingList)
      ? options.followingList
      : [];
  const followingSet = new Set(
    rawList.map((s) => String(s || '').trim().replace(/^@+/, '').toLowerCase()).filter(Boolean),
  );
  return {
    blockNsfw: options.blockNsfw !== false,
    blockViolence: options.blockViolence !== false,
    blockPossiblySensitive: options.blockPossiblySensitive !== false,
    zhHansMode: ['allowlist_or_tech', 'strict_block', 'off'].includes(options.zhHansMode)
      ? options.zhHansMode
      : 'allowlist_or_tech',
    followingSet,
  };
}

function collectSensitiveWarnings(tweet) {
  const own = Array.isArray(tweet?.sensitiveWarnings) ? tweet.sensitiveWarnings : [];
  const quoted = Array.isArray(tweet?.quotedTweet?.sensitiveWarnings) ? tweet.quotedTweet.sensitiveWarnings : [];
  return [...own, ...quoted].map((w) => String(w || '').toLowerCase()).filter(Boolean);
}

/**
 * 对单条归一化后的推文执行四层分级安全评估。
 * @returns {{ allowed: boolean, category: string, reason: string }}
 */
export function evaluateTweetSafety(tweet, options = {}) {
  if (!tweet || typeof tweet !== 'object') {
    return { allowed: false, category: 'invalid', reason: '空推文对象' };
  }
  const cfg = normalizeOptions(options);

  const mediaAlt = Array.isArray(tweet.media)
    ? tweet.media.map((m) => m?.altText || '').filter(Boolean).join(' ')
    : '';
  const combinedText = [
    tweet.author?.name,
    tweet.author?.screenName,
    tweet.text,
    tweet.quotedTweet?.author?.name,
    tweet.quotedTweet?.text,
    mediaAlt,
  ].filter(Boolean).join(' ');

  const hasJokeOrScandalContext = JOKE_OR_SCANDAL_CONTEXT_RE.test(combinedText);

  // Layer 1: 血腥暴力与极端残忍内容（无论什么语境一律拦截）
  const warnings = collectSensitiveWarnings(tweet);
  if (cfg.blockViolence && (VIOLENCE_AND_GORE_RE.test(combinedText) || warnings.includes('graphic_violence'))) {
    return {
      allowed: false,
      category: 'violence_or_gore',
      reason: '命中血腥暴力或极端残忍内容过滤规则',
    };
  }

  // Layer 2: 硬核色情、黄推引流、招嫖黑产（无论是否披着笑话/吃瓜外衣一律拦截）
  if (cfg.blockNsfw && HARDCORE_NSFW_AND_SPAM_RE.test(combinedText)) {
    return {
      allowed: false,
      category: 'nsfw_or_spam',
      reason: '命中硬核色情、黄推或黑灰产关键词过滤规则',
    };
  }

  // Layer 3: 平台 sensitive 标记校验（含图片/视频媒体或成人警告时无条件拦截；纯文本笑话/绯闻可豁免）
  if (cfg.blockPossiblySensitive) {
    const hasAdultWarning = warnings.includes('adult_content') || warnings.includes('nudity');
    const hasAnyWarning = warnings.length > 0;
    const hasMedia = (Array.isArray(tweet.media) && tweet.media.length > 0)
      || (Array.isArray(tweet.quotedTweet?.media) && tweet.quotedTweet.media.length > 0);
    const flaggedSensitive = tweet.possiblySensitive === true || tweet.quotedTweet?.possiblySensitive === true || hasAnyWarning;

    if (flaggedSensitive) {
      if (hasMedia || hasAdultWarning || !hasJokeOrScandalContext) {
        return {
          allowed: false,
          category: 'possibly_sensitive',
          reason: '推文含平台限制级/敏感标记 (possibly_sensitive)',
        };
      }
    }
  }

  // Layer 4: 轻度涉性话题词仅在正经笑话或娱乐绯闻语境下放行
  if (cfg.blockNsfw && MILD_SEXUAL_TOPIC_RE.test(combinedText) && !hasJokeOrScandalContext) {
    return {
      allowed: false,
      category: 'nsfw_or_spam',
      reason: '命中无笑话/绯闻语境的涉性内容过滤规则',
    };
  }

  // Layer 5: 简中推特净网过滤
  if (cfg.zhHansMode !== 'off') {
    const primaryZh = isPredominantlySimplifiedChinese(tweet.text)
      || isPredominantlySimplifiedChinese(combinedText);
    if (primaryZh) {
      const hashtagCount = (String(tweet.text || '').match(/#[^\s#]+/g) || []).length;
      if (ZH_HANS_MESSY_RE.test(combinedText) || hashtagCount > 3) {
        return {
          allowed: false,
          category: 'zh_hans_messy',
          reason: '命中简中推特引战/导流/乱象过滤规则',
        };
      }

      const screenLower = String(tweet.author?.screenName || '').trim().toLowerCase();
      const isFollowed = Boolean(screenLower && cfg.followingSet.has(screenLower));
      if (!isFollowed) {
        if (cfg.zhHansMode === 'strict_block') {
          return {
            allowed: false,
            category: 'zh_hans_unfollowed',
            reason: '未关注账号的简中推文已被严格策略过滤',
          };
        }
        if (cfg.zhHansMode === 'allowlist_or_tech' && !SAFE_ZH_TOPIC_RE.test(combinedText)) {
          return {
            allowed: false,
            category: 'zh_hans_noise',
            reason: '未在关注列表内的普通简中推文（非技术/ACG/科普/笑话绯闻等主题）已过滤',
          };
        }
      }
    }
  }

  return { allowed: true, category: 'clean', reason: '' };
}

/**
 * 批量过滤推文数组，返回安全推文及拦截统计。
 */
export function filterSafeTweets(tweets = [], options = {}) {
  const cfg = normalizeOptions(options);
  const safeTweets = [];
  let blockedCount = 0;
  const blockedByCategory = {};

  for (const t of Array.isArray(tweets) ? tweets : []) {
    const verdict = evaluateTweetSafety(t, cfg);
    if (verdict.allowed) {
      safeTweets.push(t);
    } else {
      blockedCount += 1;
      blockedByCategory[verdict.category] = (blockedByCategory[verdict.category] || 0) + 1;
    }
  }

  return {
    tweets: safeTweets,
    blockedCount,
    blockedByCategory,
  };
}

/**
 * 评估目标推特博主是否安全（用于查看主页前及自主关注前的强制安全体检）。
 */
export function evaluateUserSafety(user, recentTweets = [], options = {}) {
  const cfg = normalizeOptions(options);
  if (!user || typeof user !== 'object') {
    return { allowed: false, category: 'invalid', reason: '缺少博主资料' };
  }

  if (cfg.blockPossiblySensitive && user.possiblySensitive === true) {
    return {
      allowed: false,
      category: 'possibly_sensitive',
      reason: '该账号带有推特平台敏感/成人受限标记',
    };
  }

  const profileText = [user.name, user.screenName, user.description].filter(Boolean).join(' ');
  if (cfg.blockViolence && VIOLENCE_AND_GORE_RE.test(profileText)) {
    return {
      allowed: false,
      category: 'violence_or_gore',
      reason: '博主简介命中血腥暴力或极端残忍内容特征',
    };
  }
  if (cfg.blockNsfw && HARDCORE_NSFW_AND_SPAM_RE.test(profileText)) {
    return {
      allowed: false,
      category: 'nsfw_or_spam',
      reason: '博主昵称或简介命中硬核色情/违规关键词',
    };
  }
  if (cfg.blockNsfw && MILD_SEXUAL_TOPIC_RE.test(profileText) && !JOKE_OR_SCANDAL_CONTEXT_RE.test(profileText)) {
    return {
      allowed: false,
      category: 'nsfw_or_spam',
      reason: '博主简介含非笑话/非绯闻类的露骨性描述',
    };
  }

  const isZhProfile = cfg.zhHansMode !== 'off' && isPredominantlySimplifiedChinese(profileText);
  if (isZhProfile && ZH_HANS_MESSY_RE.test(profileText)) {
    return {
      allowed: false,
      category: 'zh_hans_messy',
      reason: '博主简介命中简中引战/导流/黑产特征',
    };
  }

  const screenLower = String(user.screenName || '').trim().toLowerCase();
  const isFollowed = Boolean(screenLower && cfg.followingSet.has(screenLower));
  const list = Array.isArray(recentTweets) ? recentTweets : [];
  if (list.length > 0) {
    const tweetCheckCfg = isFollowed ? cfg : { ...cfg, followingSet: new Set() };
    const res = filterSafeTweets(list, tweetCheckCfg);
    const violenceCount = res.blockedByCategory.violence_or_gore || 0;
    if (violenceCount > 0) {
      return {
        allowed: false,
        category: 'violence_or_gore',
        reason: `该博主近期推文存在 ${violenceCount} 条血腥暴力内容，已拒绝关注/展示`,
      };
    }

    const severeCount = (res.blockedByCategory.nsfw_or_spam || 0)
      + (res.blockedByCategory.possibly_sensitive || 0);
    if (severeCount > 0) {
      return {
        allowed: false,
        category: 'nsfw_or_spam',
        reason: `该博主近期推文存在 ${severeCount} 条色情或敏感内容，已拒绝关注/展示`,
      };
    }

    const messyCount = res.blockedByCategory.zh_hans_messy || 0;
    if (messyCount > 0) {
      return {
        allowed: false,
        category: 'zh_hans_messy',
        reason: `该博主近期推文存在 ${messyCount} 条简中引战/导流乱象内容`,
      };
    }

    if (!isFollowed && res.blockedCount / list.length > 0.5) {
      return {
        allowed: false,
        category: 'zh_hans_noise',
        reason: '该博主近期过半推文不符合干净话题准入策略，暂不推荐关注或展示',
      };
    }
  } else if (isZhProfile && cfg.zhHansMode !== 'off') {
    if (!isFollowed && (cfg.zhHansMode === 'strict_block' || !SAFE_ZH_TOPIC_RE.test(profileText))) {
      return {
        allowed: false,
        category: 'zh_hans_noise',
        reason: '未提供推文样本且简介不属于技术/ACG/科普/笑话绯闻等主题，拒绝未体检的简中账号',
      };
    }
  }

  return { allowed: true, category: 'clean', reason: '' };
}

/**
 * 校验并净化推特搜索词（拦截暴力/硬核色情与无语境涉性词，放行正经笑话与娱乐绯闻并自动附加 filter:safe）。
 */
export function sanitizeSearchQuery(query, options = {}) {
  const cfg = normalizeOptions(options);
  const raw = String(query ?? '').trim();
  if (!raw) {
    return { ok: false, code: 'EMPTY_QUERY', error: '搜索关键词不能为空' };
  }
  if (cfg.blockViolence && VIOLENCE_AND_GORE_RE.test(raw)) {
    return {
      ok: false,
      code: 'SEARCH_SAFETY_BLOCKED',
      error: '拒绝搜索血腥暴力或极端残忍内容',
    };
  }
  if (cfg.blockNsfw && HARDCORE_NSFW_AND_SPAM_RE.test(raw)) {
    return {
      ok: false,
      code: 'SEARCH_SAFETY_BLOCKED',
      error: '拒绝搜索硬核色情或违规内容',
    };
  }
  if (cfg.blockNsfw && MILD_SEXUAL_TOPIC_RE.test(raw) && !JOKE_OR_SCANDAL_CONTEXT_RE.test(raw)) {
    return {
      ok: false,
      code: 'SEARCH_SAFETY_BLOCKED',
      error: '拒绝搜索无语境的涉性露骨词',
    };
  }
  if (cfg.zhHansMode !== 'off' && isPredominantlySimplifiedChinese(raw) && ZH_HANS_MESSY_RE.test(raw)) {
    return {
      ok: false,
      code: 'SEARCH_SAFETY_BLOCKED',
      error: '拒绝搜索简中引战/黑产/违规话题',
    };
  }

  const sanitizedQuery = cfg.blockPossiblySensitive && !/(?:^|\s)filter:safe(?:\s|$)/i.test(raw)
    ? `${raw} filter:safe`
    : raw;

  return {
    ok: true,
    rawQuery: raw,
    sanitizedQuery,
  };
}
