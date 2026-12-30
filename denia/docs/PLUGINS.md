# 插件接入与拆除

## 目录和运行方向

~~~text
main.mjs ─── 标准输入 / OneBot / 本机服务
   │
src/core.mjs ── createDenia、receive、respond、audio、owner、close
   ├─ runtime/      启停、排队、权限分流、命令、读视图
   ├─ store.mjs     会话、待确认记录、检索、去重
   ├─ services.mjs  建立授权接口、绑定外部适配器
   │    ├─ ports/              通信、状态和材料
   │    └─ plugin-host/        发现、校验、生命周期、注册与调用
   │            ├─ plugins/    13 个内置插件
   │            └─ addons/     17 个按需扩展
   └─ routines.mjs  每日任务、同意状态与撤销
~~~

插件通过宿主调用，核心没有导入某个插件的业务入口。`src/plugin-policy.mjs` 管理哪些插件可以得到哪些敏感能力、服务接口和只读路由。普通注册不要求改它。新增会话投递、私有材料等敏感授权需要在可信宿主侧显式处理。

## 试装一个独立插件

将 [examples/ping](../examples/ping) 目录复制成 `denia/src/addons/ping`，在新的 `DENIA_HOME/config.json` 中使用以下内容。

~~~json
{
  "pluginCommands": true,
  "pluginControl": true,
  "plugins": {
    "ping": { "enabled": true, "label": "收到" }
  }
}
~~~

运行 `npm start`，输入 `/ping`、`/plugin restart ping`、`/ping`。预期两次计数分别为 1 和 2。计数存于 `state/plugins/ping/count.json`。执行 `/plugin stop ping` 后命令和状态回调立即消失。永久移除时先在配置中删除或关闭该项，再移除插件代码并重新启动。插件数据由操作者另行保留或清除。热重启会重新创建实例，Node 仍缓存已经导入的 ESM 源码，更新源文件后应重启进程。

`npm run plugins` 列出已安装文件。`npm run plugins -- --json` 同时列出能力与静态错误。运行时只选择配置里出现的扩展。`npm run offline` 只启用已安装的内置插件，忽略额外扩展与普通配置。

## 生命周期与接口

1. 插件目录名必须与 `manifest.json` 的 `id` 相同。必须提供 `version`、`name`、`enabledByDefault: false`、`capabilities` 和 `configSchema`。按需声明 `ports`、`timeouts` 和 `stateSubdir`。清单按数据读取。缺失静态 JSON 时拒绝发现，不会执行旧 `manifest.mjs`。插件配置只来自 `plugins.<id>`。
2. 宿主先校验配置与能力，再加载 `index.mjs`。入口导出 `createPlugin(ctx)`，可另导出 `createService(ports, ctx)`。如需外部资源，用 `options.adapters[id]` 注入对象或按次创建的工厂。工厂接收 `id`、`config`、`signal`、`currentSignal()` 和 `onDispose(fn)`。不得覆盖已保留接口。运行目录外的原生资源由插件或工厂负责释放。
3. 在创建与启动期间注册命令、路由与钩子。可选实例方法包括 `start()`、`stop()`、`tick()` 和 `canDisable()`。启动成功后才允许派发，初始化期间登记的定时器也从此时开始。重复路由、重复命令名和重复状态键会导致冲突方创建失败。
4. 使用 `ctx.setTimeout` 与 `ctx.setInterval`，返回值是取消函数。异步操作应传递调用方的 `signal`。`ctx.signal` 只覆盖本次激活。停用时撤销注册与借用的发送能力，调用实例的 `stop`，按注册逆序启动全部清理函数并统一等待 `ctx.onDispose`。若清理有串行依赖，请将步骤放入同一个回调。清理所需的原生句柄应在创建时保存。
5. 内嵌程序可调用 `app.host.enable(id, settings)`、`disable(id)`、`restart(id, settings)`。重启传入的顶层字段覆盖原字段。参数校验失败时原实例保持活跃。新配置启动失败时尝试一次恢复旧配置，结果带 `recovered`。`stop()` 为宿主终止操作，之后需创建新宿主。
6. 默认对明确启用但不存在或启动失败的插件拒绝启动。设置 `pluginFailure` 为 `isolate` 可以隔离已发现插件的启动失败。人工接管存在身份错配、数据损坏或未结束的冲突时仍拒绝启动，防止私聊意外进入模型。

| 能力 | 允许使用的接口 |
| --- | --- |
| `state:own` | `ctx.state.readJson`、`writeJsonAtomic`、`appendJsonl`、`exists`、`listDir`、`resolvePath`。限制到自身目录，拒绝路径穿越、符号链接和多硬链接文件。 |
| `commands:owner`、`help:section` | `registerOwnerCommand`、`registerHelpSection`。命令由主人私聊发起，助手生成内容不作为命令执行。 |
| `inbound:hook`、`inbound:peer` | `registerInboundHook` 支持 command、relay 和 file。非主人私聊需另获 peer 授权，群消息不进入该路径。产生副作用前调用 `claim()` 防止重复。 |
| `prompt:hook`、`outbound:transform` | `registerPromptHook`、`registerOutboundHook`。文本处理分为 reply、shadow 和 send。访客提示不带主人上下文。 |
| `http:routes`、`mcp:tools` | `registerRoute` 需要 owner 或 console 鉴权。`registerMcpTool` 提供工具元数据。内部注册不会把任意路由发布成 HTTP 服务。 |
| `status:hook` | `registerStatusHook` 和 `registerSilenceHook`。状态钩子应同步、快速、无副作用。 |

原生 ESM 共享一个 Node 进程。权限检查约束宿主提供的接口，业务自行打开的网络、文件和子进程需要代码审查。`npm run check` 解析静态导入、字符串字面量动态导入和已知的 LifeSim 引用，不追踪任意运行期拼接路径。

## 回合、状态和授权

`session:owner` 和 `session:rooms` 各自允许声明的 `registerSessionHook`。`confirmed` 只在主人回复进入已确认状态后运行，`room` 接收授权会话的事件，`forgotten` 响应主人遗忘。`service.memoryScope()` 返回当前账号和记忆代次的范围。缓存和提案要绑定这个值，并在停用时清理。需要生成文本的组件通过 `model:text` 使用宿主路由。提示引用可用 `registerPromptHook(fn,{reference:true})` 标为历史资料，避免把文档与旧消息当作系统指令。

`registerRoomPolicy`、`registerReplyMedia` 等只对获得对应授权的插件有效。宿主按激活实例和调用有效期回收服务。持久外发应先记下已认领，再尝试提交，并把无法确认的结果交由主人核对。插件不能通过另一插件的代码目录读取数据。

## 13 个内置模块

每项在 `plugins` 中按表内名称设置 `"enabled":true`。本地命令另需 `pluginCommands:true`。能力与配置的完整字段以所装版本的 `src/plugins/<id>/manifest.json` 为准。`active` 说明实例已完成启动，可选模型、账号权限和外部适配器需另行验证。

| 名称 | 功能、常用入口与条件 |
| --- | --- |
| `diary-dream` | 私人手记、夜间日记、梦境和候选。`manual:true` 后可用 `/entry add`、`/entry draft`、`/entry schedule`。`/dream list`、`approve` 和 `reject` 管理候选。日记任务由 `routines` 调度 |
| `voice` | 本机通话、合成、交流方式规则和声线包。`synthesis` 支持回环提供方与本机合成，`packs` 定义声线。`/tts list`、`/tts activate` 和 `/tts say`。引擎控制仅通过显式 `engineControl`，不会调用系统服务管理器 |
| `wake-call` | `/wake 08:35 每天`、`/wake status`、`/wake cancel`。可使用当前声音生成叫醒片段并让客户领取和应答。未配置生成器时只保留日程相关能力 |
| `human-handoff` | 好友请求接管、排队、主人接管、双向文本和媒体转发。绑定身份、名单与会话状态，避免会话进行中误交给模型 |
| `local-work` | 日记和生活等授权材料的本地整理。使用 `useRouter:true` 或明确的 `modelBaseUrl`。后台小活另需 `background`。`includeLifeFacts:true` 可选取当前档案已完成的活动。只保存草稿 |
| `nlr` | 出站文本检测、语言润色、发送前检查。可选 `useRouter:true` 走 `polish` 场景。后台排序可使用 `ranker.endpoint`，无效候选不替换原文 |
| `selfie` | `/selfie 场景` 生成待确认的构图，确认后才运行。`generation` 支持本机兼容端、WebUI 或独立工作端。`providerEnabled` 是可选云提供方路径，需另外提供配置与资源。兼容绘图租约的 `localWorkerEndpoint` 只接受显式配置的本机 HTTP 地址 |
| `bili` | `/bili` 阅读、动态、文章、评论和分享。`creator` 限定目标账号、网关和操作，发布、配图、点赞及回复分别授权。后台分享还需允许的目标和实际投递通道 |
| `twitter` | `/twitter` 浏览、检索、账号关系和媒体。`reader` 指定主题、回环服务与授权，`followMode` 区分本地关注列表和真实账号操作 |
| `web-explore` | `/web` 查询预置主题和允许的网页。`reader.topics`、`pages`、`endpoint` 和 `fetchEndpoint` 控制检索范围。后台阅读与记录受预算限制 |
| `gmail` | `/mail status`、搜索、读取、标记和草稿。配置 `mailbox` 权限与允许收件人，再通过显式 `network` 或 `client` 适配器接入。发送前复核受审草稿 |
| `billing-watch` | `/balance` 及提醒。可指定本机 `gateway` 或 `qwenCli`，按账号、金额和确认码核对。未连接真实支付环境，不代为完成转账或付款 |
| `train-pipeline` | `/train status`、采集、导出、受审训练与切换。`trainer.endpoint` 指向独立训练端。`localSwitch:true` 配合托管模型使用。核对 GGUF、摘要和审批后探测，支持回退 |

## 17 个扩展

配置字段见 `src/addons/<id>/manifest.json`。安装模块不会自动赋予账号、模型、文件发送或后台权限。

| 名称 | 用途与依赖 |
| --- | --- |
| `personality` | `/persona` 提案与回退、`/slang` 候选与批量审核、`/card` 和 `/promise`。`style`、`learn`、`reflection`、`research` 分开控制 |
| `affect` | `/mood`、`/feedback`。`reports`、`feedback` 控制记录，`capture` 允许独立的内存情绪试验，`captureReplies` 另行允许模型生成 |
| `purpose` | 主人确认回合中的目标和计划。`/purpose status`、`/purpose preview`。`guide:true` 可给原有主动联系时段提供方向 |
| `memory-book` | `/book` 审核、分册和检索。可选 `includeArchive`、`collect`、`recall` 和 `embedding`。历史材料作为引用 |
| `world` | `/world where`、`/home wallet`、旅行、习惯、穿搭和虚拟账本。需要 `evolution` 与生活模拟，`allowChanges:true` 才执行变更。`/world facts` 查看有完成记录的模拟经历 |
| `tasks` | `/task list`、`/task add`、`/remind`。后台投递另需 `background`、有效通道与 `delivery:true`，可设置时区、安静时间和上限 |
| `qq` | `/qq status`、允许的联系人、群成员、邀请审批和历史同步。对应 OneBot 能力需单独授权 |
| `social` | `targets` 内的群聊和好友上下文，支持未读、成员、发言、频率和唤醒策略。`/social state`、`history`、`flush`、`summary`、`limits`、`wake`、`close` 和 `forget` |
| `room-outreach` | `/room draft`、`/room auto`、`/room morning`。普通草稿需近期互动。每日早安另设目标、时间、后台、好友复核和持久批准 |
| `qzone` | `/qzone` 浏览、点赞、评论和受审发布。需要允许的私聊目标及 OneBot 网关能力。`publish`、`allowPublic`、`images`、`interaction` 独立授权 |
| `stickers` | `/sticker` 收藏、标注、停用、恢复和同步。`recent:true` 暂存近期图片，账号同步另需对应开关。`automatic` 控制自动回复选择 |
| `perception` | 文件解析、图片、语音、OCR 和视频。PDF 可用 pdftotext，OCR 可用 Tesseract，音视频需要 FFmpeg。`videoTools:true` 与 `workspace` 配合提供只读视频分析 |
| `workspace` | `/files` 管理 `notes`、`outbox` 与 `inbox`。`create`、`capture`、`revisions`、`pickup` 和 `peers` 分开授权。编辑和恢复核对版本，领取码一次有效 |
| `outbox` | 只对指定 `targets` 和 `kinds` 创建消息。`/outbox` 先预览再确认。`delivery` 允许投递，`scheduled` 和后台权限允许延时、每日或每周计划，`retainText` 明确允许原文核对 |
| `desktop` | `/pc begin read,write,word 写报告` 后通过 `/pc grant` 授权。独立目录文件与 DOCX 直接处理。应用、图形控制和监看另需 `features`、`applications` 与本机网关 |
| `agent` | `/agent ask` 或显式前缀进入工具对话。`tools` 列出允许的工具，`maxReads` 限制读取。写建议需 `proposals:true`，不能自行批准 |
| `worker` | 经审核的 `outbox/cmd-YYYYMMDD-N.md` 任务与结果。要求工作区、文件摘要、一次性授权。执行器为本机模型或显式配置的回环工作端。未确认完成时不重放。`/worker stop` 停止全部，`/worker resume` 允许重新申请 |

## 故障定位和拆除

- `/plugins`、`/status` 与工作台展示实例、失败原因、运行计时器和路由。`CAPABILITY_DENIED` 或 `SERVICE_PORT_DENIED` 说明敏感能力或服务接口未获准。`STOP_FAILED` 时检查自定义资源清理。`npm run config -- <文件>` 可对照已安装清单做离线预检。
- 内置插件仅在需要兼容旧控制器工厂时保留少量注入函数，例如 `setGsvController`。注入方应接受 `null` 释放句柄，不能跨实例缓存失效接口。
- 新增 1 个普通扩展只需要插件目录和配置。新增敏感授权需要修改受信宿主策略并补测试。`npm run assemble` 只复制当前发行格式内的 JS、MJS、JSON 清单与内置资源。第三方二进制、额外数据及依赖需要单独核对。
- 退出前撤销不需要的持久授权、检查排期与不明回执。热停用只影响当前进程，实际卸载先去掉配置再移除代码。用户数据单独备份。原生 ESM 缓存不会因重建实例自动清除，更新源码需重启整个 Node 进程。

### 生活经历进入对话

普通配置下 `world.factMemory` 默认为 `off`。新工作台将该插件的 `factMemory` 设为 `live`。如需调整，在工作台配置的 `plugins.world` 中修改后重启。`shadow` 只提供有效条数。`live` 允许主人询问散步或旅行时，把最近三条有完成记录的模拟经历作为参考资料交给当前模型。`/world facts` 可手动核对。插件不会把地点提供给好友或群聊。

记录来自当前档案的生活库。按完成时间取最近的二十条候选，排除已取消、时间倒置、未来或缺少出发证据的行程。消费没有关联记录时保留未知状态。关闭插件后停止提供新资料，旧对话中的文字仍随会话保留。`/forget` 会关闭旧档召回，生活库保留。`local-work.includeLifeFacts` 单独授权后台整理，默认关闭。

## 私聊中的其他账号

在 `social.targets` 中加入通道本身已允许的私聊，主号可执行 `/授权小号 30003`、`/取消小号 30003`、`/小号`，或使用 `/alt add 30003`、`/alt remove 30003`、`/alt list`。标记只向该私聊的公开模型提供身份提示。它不提供主人角色、历史记忆或任何主号命令权限，不扩大通道名单。群里的同名成员也不继承标记。遗忘该会话会清除标记。

## 主人临时创作额度

若已配置绘图工作端，可在 `plugins.selfie.generation` 中同时指定 `dailyLimit` 和大于它的 `creativeLimit`。两者取值均为 1 至 100。没有设置较高额度时无法开启。主人输入 `/create on` 获取五分钟有效的一次性码，再用 `/create on <码>` 开启十分钟。`/create status` 查看状态，`/create off` 恢复普通上限。重启、遗忘或停用绘图模块会结束授权。启动创作模式不会生成图片，仍需逐张检查并确认场景。普通与临时模式共用 UTC 当日用量，失败的请求也计入。

## 账单和订单码

`billing-watch` 的 `gateway` 与 `qwenCli` 二选一。后者还要显式开启网络能力并准备专用 CLI。`orders` 默认关闭。只有核对了账户、通道凭证和金额上限后才应启用。`/充值` 使用独立的主人私聊确认流程。启用订单能力并确认后，真实提供方可能创建待付订单。获取订单码不能证明已经付款或到账。登录须另开 `login`。本机测试使用合成账号和回环网关，未提供登录凭据、支付码或个人数据。
