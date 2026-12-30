# 独立版能力对照

查找一个旧地址对应的独立版工具、命令或管理接口，请看[逐条路径对照](ROUTES.md)。

本表以离线源码中的 217 个 HTTP 路径字面量和 167 个工具名为索引，另列独立版组件。路径包括前缀和多种请求方式。每个索引只归到一组，逐项映射见 [features.json](../tests/contracts/features.json)。

数量核对仅说明清单覆盖。请结合每组的验收边界与测试判断能否满足使用条件。旧地址未必在独立版中继续开放。没有连接生产服务、真实账号或外部投递目标。

- **本机**项目有本地实现和隔离测试。按功能需要启用对应组件、授权或安装可选工具。
- **适配**项目涉及账号、模型服务、设备或外部工作端，当前只能确认本地接口和已测试的模拟行为。
- **替代**项目使用独立版入口，行为差异见最后一列。
- **停用**项目不会操作原宿主，不能计为完全等价。

| 能力 | 范围 | 路径 / 工具 | 独立入口 | 验收边界 |
| --- | --- | --- | --- | --- |
| 账户与授权 | 替代 | 3 / 2 | OneBot 身份校验、目标白名单、MCP 读写范围 | 取消任意代理会话令牌，按已登录账号、当前目标及插件权限复核 |
| 哔哩哔哩 | 适配 | 5 / 0 | bili 插件、/bili、受审发布、评论与点赞、同步与分享 | 隔离网关核对，未向真实站点发布 |
| 通话与打断 | 替代 | 5 / 0 | /internal/chat、/internal/audio、/internal/cancel、工作台连续通话 | 本机分句、回复、播放及打断，口述由停顿判断。物理电话和公网线路未接入 |
| 私有工作台 | 替代 | 6 / 0 | adminPort、/manage、/review list | 外部令牌由环境注入。用有期限的本地提案代替原宿主待办 |
| 记忆检索 | 本机 | 11 / 8 | /now、/why、/recall、/book、/card | 主人独享。历史引用独立标记，遗忘会使授权失效 |
| 日记与梦境 | 本机 | 8 / 13 | /entry、/dream、/diary、夜间调度 | 仅本地手记、梦境证据与动态草稿。公开发布另行确认 |
| 模型选择 | 替代 | 4 / 0 | /model、/models、/weight、routing、managedModel | 按场景固定、临时优先或恢复默认。群和访客私聊可在允许的模型之间设置比例。仅对显式支持的模型传递推理档位 |
| 情绪与反馈 | 本机 | 5 / 2 | /mood、/feedback、/emotion-rollback | 区分个人报告、后台判断和明确批准的反馈 |
| 定时问候 | 适配 | 1 / 0 | /room morning、/api/greeting/test | 按本地时区生成，一次性试发、好友复核、授权排期和去重，使用模拟账号验收 |
| 消息与头像 | 适配 | 5 / 4 | qq 账号操作、qq_get_self_image、/v1/app/avatar | 只读固定账号和允许的消息。本机头像和账号头像分别取用 |
| 通知与故障处置 | 替代 | 4 / 0 | 工作台告警与冷却 | 限额、超时和容量提醒支持去重及静音。主人通知只写入本地收件箱 |
| 跨平台材料 | 本机 | 1 / 0 | 跨平台记录、denia_cross_events | 仅记录最近 200 条阅读标题和已受理的账号动作。停用后隐藏，遗忘后清除事件表 |
| 角色与提示词 | 本机 | 14 / 0 | /role、/mode、/preset | 支持卡片限制、改名、备份、恢复及按模式切换 |
| 操作记录 | 本机 | 3 / 0 | /api/owner-audit、/api/socialV2/tool-log | 仅记录必要元数据。清空工具日志不会重置用量 |
| 话题与反思 | 本机 | 3 / 0 | /purpose、/persona reflect | 仅根据已确认资料生成候选，投递另需授权 |
| 独立服务与会话归档 | 本机 | 2 / 0 | 工作台设置、/api/restart、/api/workspace/reset | 可选 adminMaintenance。限当前服务，本机两步确认重开或归档后重开，保留记忆、授权计划与去重标记 |
| 安全设置 | 本机 | 2 / 0 | 本机账户边界和存储权限 | 访问列表需独立授权。拒绝即时生效，允许列表扩权重启生效。仅修正指定目录和文件 |
| 发送与回执 | 适配 | 19 / 15 | /outbox、qq_owner_verify_sent | 模拟通道，覆盖分条、引用、戳一戳、媒体及不明回执。受理不保证已读 |
| 会话管理 | 本机 | 5 / 1 | /session、/forget | 会话归档与遗忘分开，已确认的历史可以跨会话检索 |
| 黑话词库 | 本机 | 11 / 2 | /slang、personality.research | 词条需要批准，支持批量审核和删除 |
| 会话与关系 | 本机 | 16 / 14 | /social、/alt、消息与投递 | 按会话保存，来信实时落盘，主人资料不放入群聊 |
| 情绪采集 | 替代 | 2 / 0 | 模拟对话与提示词哈希 | 独立的内存实验，复用心绪算法。模型回复另行授权，不经过账号和真实主人记录 |
| 工作代理 | 适配 | 7 / 3 | /worker、/agent、denia_worker_* | 内置本机执行器，外部代理仅接受已批准的任务文件。外部模型账号未连接 |
| 表情 | 适配 | 11 / 6 | /sticker、工作台表情收藏 | 本机收藏可独立使用，QQ 同步、缓存与账号备注逐项授权 |
| 更新记录 | 本机 | 1 / 1 | /updates、qq_get_update_awareness、本机版本记录 | 仅列出当前启用的模块和本机构建变化，不查询线上发布状态 |
| 工作区与取件 | 本机 | 4 / 20 | /files、工作台文件、fs_* | 只在授权目录内读写，按版本恢复，压缩包单项提取。取件码绑定收件方 |
| 群策略 | 本机 | 4 / 2 | /social tier、quota、guide、rate、mode | 群分层、采样、真实提及和伦敦日期计数 |
| 群成员与补历史 | 适配 | 2 / 1 | /qq members、/qq sync | 模拟网关，按账号、时间、会话、成员与消息去重 |
| 模拟世界 | 本机 | 1 / 1 | /world、/travel、/home | 模拟住所、衣橱、货币与出行。已完成的行程可授权主人对话引用，地点不供群聊使用 |
| 会话提示词 | 本机 | 2 / 1 | /social initial、qq_get_prompt | 主人的完整角色需记忆权限，群聊只返回公开资料 |
| 自主社交 | 本机 | 1 / 1 | /room auto、/room draft、/room send | 当前启动期内授权，不能扩大静态白名单。暂停或撤销后旧草稿生成结果作废 |
| 任务与重复投递 | 本机 | 4 / 4 | /task、/remind、/outbox | 绝对与相对时间、每日和每周排期。修改需要单独预览确认 |
| 版本 | 本机 | 1 / 1 | /api/socialV2/owner/version | 提供独立版版本号 |
| 空间动态 | 适配 | 2 / 4 | /qzone | 模拟网关，评论和点赞复查好友关系与动态，发图需明确授权 |
| 推文 | 适配 | 1 / 9 | /twitter、twitter_* | 支持本地列表与受审账号操作，测试使用隔离数据 |
| 唤醒与限额 | 本机 | 3 / 1 | /social nudge、/social wake、qq_set_wake_config | 手动唤醒只提供草稿，独立滑动窗口按尝试计数，临时设置到期自动恢复 |
| 模型用量 | 本机 | 7 / 0 | /api/tokens/summary、工作台模型 | 预算与展示统计独立，重置展示不会释放已用预算 |
| 图像工作端 | 替代 | 6 / 1 | /v1/visual、/selfie、/create | 独立本机工作端只接收确认过的场景，未连接真实出图账户 |
| 声音与语音包 | 替代 | 25 / 2 | /tts、工作台声音管理、stage-voice | 使用本地音色与离线包。旧云服务计费及令牌改为显式提供方配置和本地用量 |
| 邮箱 | 适配 | 0 / 7 | /mail、gmail_* | 模拟邮箱。草稿收件人和正文审核后才可发送 |
| 桌面与文档 | 适配 | 0 / 28 | /pc、companions/desktop | 本地文件和 DOCX 直接处理。受控浏览器已验证。Windows 桌宠和需本人在场的电源请求仅用模拟设备验证 |
| 特定游戏任务 | 适配 | 0 / 1 | /pc arknights_daily arknights | 可选 Windows 启动器与 MAA。进程、按钮、心跳及重启去重已用合成窗口验证，未连接游戏或 Windows 实机 |
| 视频 | 本机 | 0 / 10 | vw_*、工作台文件 | 依赖本地 FFmpeg 与 FFprobe。音频探测区分静音与有声，识别语音另需 ASR |
| 网页 | 适配 | 0 / 2 | /web、web_search、web_fetch | 需显式授权访问范围，测试使用隔离检索源 |
| 语言打磨 | 本机 | 0 / 0 | nlr 文本筛选和排序 | 可独立关闭。推理排序另需配置，不会采用未经校验的候选 |
| 手动接管 | 本机 | 0 / 0 | human-handoff | 接管开启时保存本地会话锁，未解除时拒绝移除组件 |
| 工作创作 | 本机 | 0 / 0 | local-work | 个人作品只写本地，需选择本地模型 |
| 训练和切换 | 适配 | 0 / 0 | train-pipeline、/train | 本地数据导出和切换。训练执行端另行配置 |
| 叫醒音频 | 本机 | 0 / 0 | wake-call、/wake、/v1/wake/next、/v1/wake/clip、/v1/wake/ack | 授权后生成叫醒音频。应用端须主动获取并确认 |
| 用量与账单 | 适配 | 0 / 0 | billing-watch、/balance、/充值、/千问登录 | 模拟账户核对余额、确认金额和订单码请求。真实提供方需独立授权，未登录、下单或付款 |
| 附件感知 | 本机 | 0 / 0 | perception | 按需安装识别程序和模型。文件解析和音视频均有大小限制 |
| 迁移档案 | 本机 | 0 / 0 | continuity | 仅加载已导入并绑定到当前身份的副本 |
| 本机应用 | 本机 | 0 / 0 | /v1/app | 本机接口需独立凭证和对应客户端 |
| 工具服务 | 本机 | 0 / 0 | /mcp、mcp-stdio | 工具范围由权限配置决定，写操作须审核 |
| 插件装配 | 本机 | 0 / 0 | npm run assemble | 按模块装配，支持空插件目录和热停用 |

## 对照测试

- 账户与授权　[transport](../tests/transport.test.mjs) · [qq](../tests/qq.test.mjs) · [context-scope](../tests/context-scope.test.mjs)
- 哔哩哔哩　[bili-creator](../tests/bili-creator.test.mjs) · [bili-admin](../tests/bili-admin.test.mjs) · [reviewed](../tests/reviewed.test.mjs)
- 通话与打断　[audio-turn](../tests/audio-turn.test.mjs) · [calls](../tests/calls.test.mjs) · [synthesis](../tests/synthesis.test.mjs) · [voice-rules](../tests/voice-rules.test.mjs) · [continuous](../tests/continuous.test.mjs)
- 私有工作台　[admin](../tests/admin.test.mjs) · [serve](../tests/serve.test.mjs) · [workflow-tools](../tests/workflow-tools.test.mjs) · [room-background](../tests/room-background.test.mjs) · [route-inventory](../tests/route-inventory.test.mjs)
- 记忆检索　[memory-book](../tests/memory-book.test.mjs) · [evolution](../tests/evolution.test.mjs) · [personality](../tests/personality.test.mjs) · [threads](../tests/threads.test.mjs)
- 日记与梦境　[night-control](../tests/night-control.test.mjs) · [journal](../tests/journal.test.mjs) · [dream-review](../tests/dream-review.test.mjs)
- 模型选择　[routing](../tests/routing.test.mjs) · [model-shares](../tests/model-shares.test.mjs) · [model](../tests/model.test.mjs)
- 情绪与反馈　[purpose](../tests/purpose.test.mjs) · [evolution](../tests/evolution.test.mjs)
- 定时问候　[morning](../tests/morning.test.mjs) · [automatic](../tests/automatic.test.mjs) · [outbox](../tests/outbox.test.mjs) · [tasks](../tests/tasks.test.mjs)
- 消息与头像　[qq](../tests/qq.test.mjs) · [context-scope](../tests/context-scope.test.mjs)
- 通知与故障处置　[notices](../tests/notices.test.mjs) · [usage](../tests/usage.test.mjs) · [admin](../tests/admin.test.mjs)
- 跨平台材料　[reading](../tests/reading.test.mjs) · [cross-events](../tests/cross-events.test.mjs) · [bili-creator](../tests/bili-creator.test.mjs) · [research-tools](../tests/research-tools.test.mjs)
- 角色与提示词　[roles](../tests/roles.test.mjs) · [presets](../tests/presets.test.mjs)
- 操作记录　[usage](../tests/usage.test.mjs) · [workflow-tools](../tests/workflow-tools.test.mjs)
- 话题与反思　[purpose](../tests/purpose.test.mjs)
- 独立服务与会话归档　[instance](../tests/instance.test.mjs) · [serve](../tests/serve.test.mjs) · [maintenance](../tests/maintenance.test.mjs)
- 安全设置　[access](../tests/access.test.mjs) · [admin](../tests/admin.test.mjs) · [transport](../tests/transport.test.mjs)
- 发送与回执　[outbox](../tests/outbox.test.mjs) · [delivery-proof](../tests/delivery-proof.test.mjs) · [qq](../tests/qq.test.mjs)
- 会话管理　[threads](../tests/threads.test.mjs) · [runtime](../tests/runtime.test.mjs)
- 黑话词库　[lexicon](../tests/lexicon.test.mjs) · [personality](../tests/personality.test.mjs)
- 会话与关系　[social](../tests/social.test.mjs) · [room-wake](../tests/room-wake.test.mjs) · [social-activity](../tests/social-activity.test.mjs) · [alternate](../tests/alternate.test.mjs) · [workflow-tools](../tests/workflow-tools.test.mjs)
- 情绪采集　[mood-capture](../tests/mood-capture.test.mjs) · [evolution](../tests/evolution.test.mjs)
- 工作代理　[worker](../tests/worker.test.mjs) · [agent](../tests/agent.test.mjs)
- 表情　[stickers](../tests/stickers.test.mjs) · [sticker-account](../tests/sticker-account.test.mjs) · [sticker-library](../tests/sticker-library.test.mjs)
- 更新记录　[release](../tests/release.test.mjs) · [context-scope](../tests/context-scope.test.mjs)
- 工作区与取件　[workspace](../tests/workspace.test.mjs) · [workspace-revisions](../tests/workspace-revisions.test.mjs) · [retention](../tests/retention.test.mjs)
- 群策略　[social](../tests/social.test.mjs) · [room-wake](../tests/room-wake.test.mjs)
- 群成员与补历史　[qq](../tests/qq.test.mjs) · [transport](../tests/transport.test.mjs)
- 模拟世界　[life-actions](../tests/life-actions.test.mjs) · [home-tools](../tests/home-tools.test.mjs) · [life-facts](../tests/life-facts.test.mjs) · [life-recall](../tests/life-recall.test.mjs)
- 会话提示词　[context-scope](../tests/context-scope.test.mjs) · [room-background](../tests/room-background.test.mjs)
- 自主社交　[automatic](../tests/automatic.test.mjs) · [workflow-tools](../tests/workflow-tools.test.mjs)
- 任务与重复投递　[tasks](../tests/tasks.test.mjs) · [outbox](../tests/outbox.test.mjs) · [workflow-tools](../tests/workflow-tools.test.mjs)
- 版本　[standalone](../tests/standalone.test.mjs) · [capability-parity](../tests/capability-parity.test.mjs)
- 空间动态　[reviewed](../tests/reviewed.test.mjs)
- 推文　[reading](../tests/reading.test.mjs) · [research-tools](../tests/research-tools.test.mjs)
- 唤醒与限额　[room-wake](../tests/room-wake.test.mjs) · [room-background](../tests/room-background.test.mjs)
- 模型用量　[usage](../tests/usage.test.mjs) · [routing](../tests/routing.test.mjs)
- 图像工作端　[visual-worker](../tests/visual-worker.test.mjs) · [pictures](../tests/pictures.test.mjs) · [create-mode](../tests/create-mode.test.mjs) · [photo-audit](../tests/photo-audit.test.mjs)
- 声音与语音包　[packs](../tests/packs.test.mjs) · [voice-import](../tests/voice-import.test.mjs) · [voice-controller](../tests/voice-controller.test.mjs) · [synthesis](../tests/synthesis.test.mjs) · [voice-rules](../tests/voice-rules.test.mjs)
- 邮箱　[mailbox](../tests/mailbox.test.mjs)
- 桌面与文档　[desktop](../tests/desktop.test.mjs) · [desktop-watch](../tests/desktop-watch.test.mjs) · [power-request](../tests/power-request.test.mjs)
- 特定游戏任务　[desktop](../tests/desktop.test.mjs) · [desktop-watch](../tests/desktop-watch.test.mjs)
- 视频　[video-tools](../tests/video-tools.test.mjs)
- 网页　[reading](../tests/reading.test.mjs) · [research-tools](../tests/research-tools.test.mjs)
- 语言打磨　[nlr](../tests/nlr.test.mjs)
- 手动接管　[plugin-ports](../tests/plugin-ports.test.mjs) · [standalone](../tests/standalone.test.mjs)
- 工作创作　[integrated](../tests/integrated.test.mjs) · [plugin-ports](../tests/plugin-ports.test.mjs)
- 训练和切换　[plugin-ports](../tests/plugin-ports.test.mjs) · [routing](../tests/routing.test.mjs)
- 叫醒音频　[wake-synthesis](../tests/wake-synthesis.test.mjs) · [wake-local](../tests/wake-local.test.mjs) · [wake-v1](../tests/wake-v1.test.mjs)
- 用量与账单　[billing-provider](../tests/billing-provider.test.mjs)
- 附件感知　[perception](../tests/perception.test.mjs) · [speech-onnx](../tests/speech-onnx.test.mjs)
- 迁移档案　[migration](../tests/migration.test.mjs) · [rehearse](../tests/rehearse.test.mjs)
- 本机应用　[phone](../tests/phone.test.mjs) · [phone-shortcuts](../tests/phone-shortcuts.test.mjs) · [calls](../tests/calls.test.mjs) · [workbench](../tests/workbench.test.mjs)
- 工具服务　[mcp](../tests/mcp.test.mjs) · [capability-parity](../tests/capability-parity.test.mjs) · [tool-scenarios](../tests/tool-scenarios.test.mjs) · [approval-files](../tests/approval-files.test.mjs) · [approval-owner](../tests/approval-owner.test.mjs) · [approval-delivery](../tests/approval-delivery.test.mjs)
- 插件装配　[plugin-host](../tests/plugin-host.test.mjs) · [plugin-matrix](../tests/plugin-matrix.test.mjs) · [assembly](../tests/assembly.test.mjs) · [config](../tests/config.test.mjs) · [docs](../tests/docs.test.mjs)
