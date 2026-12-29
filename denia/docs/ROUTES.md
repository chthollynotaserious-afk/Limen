# 旧版路径与独立版入口

离线快照共 217 条路径字面量。74 条在私有管理端有同名入口，11 条是前缀，127 条改用其他入口，5 条由独立授权规则处理。目录覆盖不代表旧版请求体、响应或账号效果完全兼容。

- GET、POST 使用同一行左侧路径和独立版管理员凭证。管理端需要已启用对应插件、权限和提供方。语音包读取需显式配置音色。额度按已激活音色读取，也可在 GET 加 `?id=音色编号`。
- 写操作需 `confirm:true`。插件参数放在 `params` 中，专用接口和两步确认参见 [通道说明](CHANNELS.md)。
- 管理视图使用 POST `/manage/view`，参数包括 `name` 和可选的 `params`。主人命令可在私聊或工作台使用。工具需配置对应范围，修改提案仍由主人审核。
- 绘图工作端使用单独的端口和凭证。路径前缀不可直接调用。旧版宿主的凭证、进程和控制端无需接入。
- [路径测试](../tests/route-inventory.test.mjs) 逐条在回环端口检查鉴权、读取、未确认请求和已取消的地址。各写操作及替代功能的行为测试见[按领域验收表](PARITY.md)。

| 离线路径 | 能力 | 方式 | 独立入口或使用条件 |
| --- | --- | --- | --- |
| `/api/authorize/read` | 账户与授权 | 授权规则 | `本机访问授权` · 仅通过身份、范围和目标检查 |
| `/api/bili/dynamics/poll` | 哔哩哔哩 | POST | 仅显式启用的账号操作 |
| `/api/bili/memory/refresh` | 哔哩哔哩 | POST |  |
| `/api/bili/prompt-preview` | 哔哩哔哩 | GET | 预览草稿 |
| `/api/bili/share-now` | 哔哩哔哩 | POST | 检查发布权限 |
| `/api/bili/status` | 哔哩哔哩 | GET |  |
| `/api/communication/` | 通话与打断 | 路径前缀 |  |
| `/api/communication/decide` | 通话与打断 | POST |  |
| `/api/communication/dispatch` | 通话与打断 | POST | 独立语音决策与合成 |
| `/api/communication/interrupt` | 通话与打断 | POST | 也可用 /internal/cancel |
| `/api/communication/status` | 通话与打断 | GET |  |
| `/api/console/notify-ai` | 私有工作台 | POST | 仅供下一次手动起草 |
| `/api/console/token` | 私有工作台 | 授权规则 | `私有凭证` · 由环境提供，不可从接口取回 |
| `/api/dhma/now` | 记忆检索 | 主人命令 | `/now <主题>` |
| `/api/dhma/why` | 记忆检索 | 主人命令 | `/why <主题>` |
| `/api/diary/status` | 日记与梦境 | GET |  |
| `/api/diary/trigger` | 日记与梦境 | POST |  |
| `/api/dream/` | 日记与梦境 | 路径前缀 |  |
| `/api/dream/candidates` | 日记与梦境 | GET |  |
| `/api/dream/review` | 日记与梦境 | POST |  |
| `/api/dream/run` | 日记与梦境 | POST |  |
| `/api/dream/schedule` | 日记与梦境 | GET/POST |  |
| `/api/dream/status` | 日记与梦境 | GET |  |
| `/api/dsh/effort` | 模型选择 | 主人命令 | `/model pin <场景> <模型> <档位>` · 需提供方显式支持推理档位 |
| `/api/dsh/follow-default` | 模型选择 | 主人命令 | `/model default <场景>` |
| `/api/dsh/model` | 模型选择 | 主人命令 | `/model <场景> <模型>` · 临时优先级，永久固定用 /model pin |
| `/api/emotion-shadow/usage` | 情绪与反馈 | GET |  |
| `/api/greeting/test` | 定时问候 | POST | 先预览，第二次带确认码 |
| `/api/images/` | 消息与头像 | 路径前缀 |  |
| `/api/images/message` | 消息与头像 | 工具 | `qq_get_message_images` |
| `/api/memory-card/notify` | 通知与故障处置 | POST | 容量提醒写入本机 |
| `/api/memory/cross-events` | 跨平台材料 | GET |  |
| `/api/mode` | 角色与提示词 | 主人命令 | `/mode <模式>` |
| `/api/notice/timeout` | 通知与故障处置 | POST | 去重并写入本机 |
| `/api/notify/owner` | 通知与故障处置 | POST | 通知进入本机收件箱 |
| `/api/owner-audit` | 操作记录 | GET |  |
| `/api/pending` | 私有工作台 | 主人命令 | `/review list` |
| `/api/preset/sim-prompt` | 角色与提示词 | 管理视图 | `preset` · 保存用 /preset save |
| `/api/preset/sim-prompt/backups` | 角色与提示词 | 主人命令 | `/preset list <模式>` |
| `/api/preset/sim-prompt/restore` | 角色与提示词 | 主人命令 | `/preset restore <模式> <版本>` |
| `/api/presets` | 角色与提示词 | 主人命令 | `/preset show <模式>` |
| `/api/providers/status` | 模型选择 | GET |  |
| `/api/purpose/preview` | 话题与反思 | 主人命令 | `/purpose preview` |
| `/api/purpose/run` | 话题与反思 | 主人命令 | `/purpose run` |
| `/api/purpose/status` | 话题与反思 | 主人命令 | `/purpose status` |
| `/api/restart` | 独立服务与会话归档 | POST 两步确认 | 仅当前服务，显式开启后两步确认 |
| `/api/role` | 角色与提示词 | 主人命令 | `/role use <角色>` |
| `/api/role-mode` | 角色与提示词 | 主人命令 | `/mode` |
| `/api/roles` | 角色与提示词 | 主人命令 | `/role list` |
| `/api/roles/content` | 角色与提示词 | 主人命令 | `/role show <角色>` |
| `/api/roles/create` | 角色与提示词 | 主人命令 | `/role save <新名称> <内容>` |
| `/api/roles/delete` | 角色与提示词 | 主人命令 | `/role delete <名称>` |
| `/api/roles/limit` | 角色与提示词 | 主人命令 | `/role limit` |
| `/api/roles/rename` | 角色与提示词 | 主人命令 | `/role rename <旧名称> <新名称>` |
| `/api/roles/update` | 角色与提示词 | 主人命令 | `/role save <名称> <内容>` |
| `/api/security` | 安全设置 | 工作台 | `/manage/security` · 另有 /manage/harden |
| `/api/send/` | 发送与回执 | 路径前缀 |  |
| `/api/send/group` | 发送与回执 | 工具 | `qq_send_group_message` |
| `/api/send/private` | 发送与回执 | 工具 | `qq_send_private_message` |
| `/api/send/reply` | 发送与回执 | 工具 | `qq_reply` |
| `/api/send/voice` | 发送与回执 | 工具 | `qq_send_voice` |
| `/api/session/reset` | 会话管理 | 主人命令 | `/session new <新名称>` · 开启新会话，保留历史 |
| `/api/sessions` | 会话管理 | 管理视图 | `sessions` |
| `/api/slang` | 黑话词库 | 主人命令 | `/slang list` |
| `/api/slang/batch-` | 黑话词库 | 路径前缀 |  |
| `/api/slang/batch-confirm` | 黑话词库 | 主人命令 | `/slang batch-approve <词1> <词2>` |
| `/api/slang/batch-delete` | 黑话词库 | 主人命令 | `/slang batch-delete <词1> <词2>` |
| `/api/slang/batch-reject` | 黑话词库 | 主人命令 | `/slang batch-reject <词1> <词2>` |
| `/api/slang/clear` | 黑话词库 | 主人命令 | `/slang clear` · 依词表版本再次确认 |
| `/api/slang/config` | 黑话词库 | 管理视图 | `slang` · 查看学习和研究开关，修改用配置文件 |
| `/api/slang/extract` | 黑话词库 | 主人命令 | `/slang extract` |
| `/api/slang/research` | 黑话词库 | 主人命令 | `/slang research <词>` |
| `/api/social` | 会话与关系 | 管理视图 | `rooms` |
| `/api/social/flush` | 会话与关系 | POST | 整理未回复摘录，不发信 |
| `/api/social/state` | 会话与关系 | 工具 | `qq_social_state` |
| `/api/socialV2/` | 私有工作台 | 路径前缀 |  |
| `/api/socialV2/active-members` | 会话与关系 | 工具 | `qq_get_active_members` |
| `/api/socialV2/activity` | 会话与关系 | GET/POST | 暂停或恢复自动社交 |
| `/api/socialV2/agent/verify` | 账户与授权 | 授权规则 | `身份复核` · 使用本机凭证和当前身份，不发放访客代理令牌 |
| `/api/socialV2/capture/inbound` | 情绪采集 | POST | 需 affect.capture |
| `/api/socialV2/capture/prompt` | 情绪采集 | GET | 需 affect.capture |
| `/api/socialV2/check-send` | 账户与授权 | 授权规则 | `发送前校验` · 发送时复核目标、授权与配额，预检查不代表已投递 |
| `/api/socialV2/claude-wake/` | 工作代理 | 路径前缀 |  |
| `/api/socialV2/claude-wake/nudge` | 工作代理 | 工具 | `denia_worker_nudge` · 也保留 claude_nudge 名称，执行已批准任务 |
| `/api/socialV2/claude-wake/request` | 工作代理 | 工具 | `denia_worker_request` · 也保留 claude_request 名称 |
| `/api/socialV2/claude-wake/resume` | 工作代理 | POST | 允许重新申请 |
| `/api/socialV2/claude-wake/run` | 工作代理 | 主人命令 | `/worker run <编号>` |
| `/api/socialV2/claude-wake/status` | 工作代理 | GET |  |
| `/api/socialV2/claude-wake/stop` | 工作代理 | POST | 停止全部并撤销授权 |
| `/api/socialV2/close` | 会话与关系 | 工具 | `qq_close_conversation` |
| `/api/socialV2/collect-sticker` | 表情 | 工具 | `qq_collect_sticker` |
| `/api/socialV2/config` | 私有工作台 | 工作台 | `/manage/settings` · 仅可编辑显式放行的设置 |
| `/api/socialV2/dua/status` | 更新记录 | GET |  |
| `/api/socialV2/emotion-report` | 情绪与反馈 | 工具 | `qq_report_emotion` |
| `/api/socialV2/emotion-rollback` | 情绪与反馈 | 主人命令 | `/emotion-rollback` |
| `/api/socialV2/feedback` | 情绪与反馈 | 工具 | `qq_report_feedback` |
| `/api/socialV2/feedback-clear` | 情绪与反馈 | 主人命令 | `/feedback clear` |
| `/api/socialV2/file-pickup/issue` | 工作区与取件 | 工具 | `qq_issue_file_pickup` |
| `/api/socialV2/files` | 工作区与取件 | 工具 | `qq_read_file` |
| `/api/socialV2/forward-media` | 发送与回执 | 主人命令 | `/outbox forward <目标> <来源> <消息号> <附件号>` · 核验原消息归属，人工预览后确认 |
| `/api/socialV2/forward-message` | 消息与头像 | 工具 | `qq_get_forward_msg` |
| `/api/socialV2/group-frequency` | 群策略 | 主人命令 | `/social rate <群> <百分比>` |
| `/api/socialV2/group-members` | 群成员与补历史 | 工具 | `qq_get_group_members` |
| `/api/socialV2/group-policy` | 群策略 | 主人命令 | `/social tier <群> <分层>` |
| `/api/socialV2/history` | 会话与关系 | GET | 主人会话，分群请用 qq_get_group_history |
| `/api/socialV2/history-catchup` | 群成员与补历史 | 主人命令 | `/qq sync <会话>` |
| `/api/socialV2/history/verify` | 会话与关系 | 工具 | `qq_history_verify` |
| `/api/socialV2/home` | 模拟世界 | 工具 | `qq_home` |
| `/api/socialV2/initial-prompt` | 会话提示词 | GET/POST | 开场背景按授权会话分别设置 |
| `/api/socialV2/limit-mute` | 通知与故障处置 | POST |  |
| `/api/socialV2/mark-read` | 会话与关系 | 工具 | `qq_mark_read` |
| `/api/socialV2/memory` | 记忆检索 | GET |  |
| `/api/socialV2/memory-append` | 记忆检索 | 工具 | `qq_memory_append` |
| `/api/socialV2/memory-book` | 记忆检索 | 工具 | `qq_memory_book` |
| `/api/socialV2/memory-card` | 记忆检索 | 工具 | `qq_memory_card` |
| `/api/socialV2/memory-clear` | 记忆检索 | 工具 | `qq_memory_clear` |
| `/api/socialV2/memory-remove` | 记忆检索 | 工具 | `qq_memory_remove` |
| `/api/socialV2/memory-update` | 记忆检索 | 主人命令 | `/book edit <编号> <内容>` |
| `/api/socialV2/message-detail` | 消息与头像 | 工具 | `qq_get_message_detail` |
| `/api/socialV2/my-recent` | 会话与关系 | 工具 | `qq_get_my_recent_messages` |
| `/api/socialV2/outbox-doc` | 工作区与取件 | 工具 | `qq_publish_outbox_doc` |
| `/api/socialV2/owner/autonomous` | 自主社交 | 工具 | `qq_owner_autonomous` |
| `/api/socialV2/owner/group-speech` | 群策略 | 工具 | `qq_owner_set_group_speech_policy` |
| `/api/socialV2/owner/group-view` | 群策略 | 工具 | `qq_owner_group_view` |
| `/api/socialV2/owner/history` | 会话管理 | GET |  |
| `/api/socialV2/owner/recall` | 记忆检索 | 工具 | `qq_owner_recall` |
| `/api/socialV2/owner/schedule` | 任务与重复投递 | 工具 | `qq_owner_schedule_message` |
| `/api/socialV2/owner/send` | 发送与回执 | 工具 | `qq_owner_send_message` |
| `/api/socialV2/owner/send-sticker` | 发送与回执 | 工具 | `qq_owner_send_sticker` |
| `/api/socialV2/owner/sessions` | 会话管理 | 工具 | `qq_owner_sessions` |
| `/api/socialV2/owner/task/cancel` | 任务与重复投递 | 工具 | `qq_owner_task_cancel` |
| `/api/socialV2/owner/task/update` | 任务与重复投递 | 工具 | `qq_owner_task_update` |
| `/api/socialV2/owner/tasks` | 任务与重复投递 | 工具 | `qq_owner_task_status` |
| `/api/socialV2/owner/verify-sent` | 发送与回执 | 工具 | `qq_owner_verify_sent` |
| `/api/socialV2/owner/version` | 版本 | GET | 独立版版本 |
| `/api/socialV2/prompt` | 会话提示词 | 工具 | `qq_get_prompt` |
| `/api/socialV2/qzone-interact` | 空间动态 | 工具 | `qq_qzone_comment` · 点赞用 qq_qzone_like |
| `/api/socialV2/qzone-request` | 空间动态 | 工具 | `qq_qzone_request_publish` |
| `/api/socialV2/recent` | 会话与关系 | GET | 当前主人会话最近消息 |
| `/api/socialV2/record-sent` | 发送与回执 | 授权规则 | `回执核对` · 仅采信发送链路记录，不可人工补造。用 qq_owner_verify_sent 核对 |
| `/api/socialV2/reset` | 会话管理 | 主人命令 | `/social forget <会话>` · 主人会话用 /session new，清除私人记忆另用 /forget |
| `/api/socialV2/self-image` | 消息与头像 | 工具 | `qq_get_self_image` |
| `/api/socialV2/send-audio-file` | 发送与回执 | 工具 | `qq_send_audio_file` |
| `/api/socialV2/send-burst` | 发送与回执 | 工具 | `qq_send_burst` |
| `/api/socialV2/send-file` | 发送与回执 | 工具 | `qq_send_file` |
| `/api/socialV2/send-image` | 发送与回执 | 工具 | `qq_send_image` |
| `/api/socialV2/send-message` | 发送与回执 | 工具 | `qq_send_message` |
| `/api/socialV2/send-poke` | 发送与回执 | 工具 | `qq_send_poke` |
| `/api/socialV2/send-sticker` | 发送与回执 | 工具 | `qq_send_sticker` |
| `/api/socialV2/send-twitter-media` | 推文 | 工具 | `twitter_send_media` |
| `/api/socialV2/send-voice` | 发送与回执 | 工具 | `qq_send_voice` |
| `/api/socialV2/slang/query` | 黑话词库 | 工具 | `qq_slang_query` |
| `/api/socialV2/slang/submit` | 黑话词库 | 工具 | `qq_slang_submit` |
| `/api/socialV2/snapshot` | 会话与关系 | 工具 | `qq_get_context_snapshot` |
| `/api/socialV2/state` | 会话与关系 | GET | 主人概况，各会话见 qq_social_state |
| `/api/socialV2/states` | 会话与关系 | 管理视图 | `rooms` |
| `/api/socialV2/sticker-image` | 表情 | 工具 | `qq_get_sticker_image` |
| `/api/socialV2/sticker-list` | 表情 | 工具 | `qq_list_stickers` |
| `/api/socialV2/sticker-note` | 表情 | 工具 | `qq_sticker_note` |
| `/api/socialV2/sticker-remark` | 表情 | 工具 | `qq_set_sticker_remark` |
| `/api/socialV2/stickers/manage` | 表情 | 工具 | `qq_sticker_manage` |
| `/api/socialV2/tech-memory-recall` | 记忆检索 | 工具 | `qq_tech_memory_recall` |
| `/api/socialV2/tool-log` | 操作记录 | GET |  |
| `/api/socialV2/tool-log/clear` | 操作记录 | POST | 仅清理工具记录 |
| `/api/socialV2/tts-control` | 声音与语音包 | 工具 | `qq_tts_control` |
| `/api/socialV2/unread` | 会话与关系 | 工具 | `qq_get_unread_messages` |
| `/api/socialV2/voices` | 声音与语音包 | 工具 | `qq_list_voices` |
| `/api/socialV2/wait` | 会话与关系 | 工具 | `qq_wait_for_messages` |
| `/api/socialV2/wake` | 唤醒与限额 | POST | 只生成审核草稿，不发信 |
| `/api/socialV2/wake-config` | 唤醒与限额 | 工具 | `qq_set_wake_config` |
| `/api/socialV2/wake-limits` | 唤醒与限额 | 主人命令 | `/social limits <会话>` |
| `/api/socialV2/workspace` | 工作区与取件 | 工具 | `workspace_capabilities` · 读写用 fs_* 或 workspace_* |
| `/api/status` | 私有工作台 | GET |  |
| `/api/stickers` | 表情 | 管理视图 | `stickers` |
| `/api/stickers/` | 表情 | 路径前缀 |  |
| `/api/stickers/note` | 表情 | 工具 | `qq_sticker_note` |
| `/api/stickers/remark` | 表情 | 工具 | `qq_set_sticker_remark` |
| `/api/stickers/sync` | 表情 | 主人命令 | `/sticker sync` |
| `/api/test-send` | 发送与回执 | 工具 | `qq_owner_send_message` · 需主人确认，使用独立测试目标 |
| `/api/tokens/` | 模型用量 | 路径前缀 |  |
| `/api/tokens/daily` | 模型用量 | GET |  |
| `/api/tokens/recent` | 模型用量 | GET |  |
| `/api/tokens/reset` | 模型用量 | POST | 重置展示，不重置预算 |
| `/api/tokens/series` | 模型用量 | GET |  |
| `/api/tokens/summary` | 模型用量 | GET |  |
| `/api/tokens/turns` | 模型用量 | GET |  |
| `/api/visual-bridge/` | 图像工作端 | 路径前缀 |  |
| `/api/visual-bridge/enable` | 图像工作端 | 工作台 | `/manage/settings` · 启用 selfie 和 worker，重启独立实例 |
| `/api/visual-bridge/heartbeat` | 图像工作端 | 绘图端口 | `/v1/visual/heartbeat` |
| `/api/visual-bridge/job` | 图像工作端 | 绘图端口 | `/v1/visual/claim` · 先 connect，再 claim，结果用 complete 或 fail |
| `/api/visual-bridge/release` | 图像工作端 | 绘图端口 | `/v1/visual/release` |
| `/api/visual-bridge/status` | 图像工作端 | 管理视图 | `visual` |
| `/api/voice/list` | 声音与语音包 | GET |  |
| `/api/voice/packs` | 声音与语音包 | GET |  |
| `/api/voice/packs/` | 声音与语音包 | 路径前缀 |  |
| `/api/voice/packs/activate` | 声音与语音包 | POST |  |
| `/api/voice/packs/cancel` | 声音与语音包 | POST |  |
| `/api/voice/packs/clean` | 声音与语音包 | POST |  |
| `/api/voice/packs/cloud-config` | 声音与语音包 | GET/POST | 独立版提供方设置，未接入旧云账号 |
| `/api/voice/packs/cloud-stats` | 声音与语音包 | GET | 本地计量 |
| `/api/voice/packs/enable` | 声音与语音包 | POST |  |
| `/api/voice/packs/import` | 声音与语音包 | POST | 需要预先暂存离线包 |
| `/api/voice/packs/import-cancel` | 声音与语音包 | POST |  |
| `/api/voice/packs/import-delete-backup` | 声音与语音包 | POST | 仅受控备份 |
| `/api/voice/packs/import-delete-source` | 声音与语音包 | POST | 仅限已暂存的副本 |
| `/api/voice/packs/import-inspect` | 声音与语音包 | POST |  |
| `/api/voice/packs/install` | 声音与语音包 | POST |  |
| `/api/voice/packs/remove` | 声音与语音包 | POST |  |
| `/api/voice/packs/sample` | 声音与语音包 | POST |  |
| `/api/voice/packs/start` | 声音与语音包 | POST | 仅控制自有语音服务 |
| `/api/voice/packs/stop` | 声音与语音包 | POST | 仅控制自有语音服务 |
| `/api/voice/packs/test` | 声音与语音包 | POST |  |
| `/api/voice/rules` | 声音与语音包 | GET/POST |  |
| `/api/voice/send` | 声音与语音包 | 工具 | `qq_owner_send_voice` |
| `/api/voice/tts-check` | 声音与语音包 | POST |  |
| `/api/whitelist` | 安全设置 | 工作台 | `/manage/settings` · 拒绝立即生效，增加权限需重开实例 |
| `/api/workspace/reset` | 独立服务与会话归档 | POST 两步确认 | 仅当前服务，显式开启后两步确认 |
