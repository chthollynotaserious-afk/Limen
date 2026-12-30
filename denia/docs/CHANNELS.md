# 通道接入和调用协议

## 内嵌文本通道

以下示例可以在 `denia/` 目录通过 `node --input-type=module` 运行。运行前将 `DENIA_HOME` 设成新的私有目录，进程首次导入时就会固定数据根目录。传入的发送器和模型均为本地示例。

~~~js
import { createDenia } from './src/core.mjs';

const app = await createDenia({}, async (key, text) => {
  console.log(key, text);
}, () => {}, {
  identity: { provider: 'demo', self: 'bot', owner: 'user', peers: ['guest'] },
  chat: async (messages, { signal }) => {
    signal.throwIfAborted();
    return '收到 ' + messages.at(-1).content;
  }
});
try {
  await app.receive('你好', 'first', 'private:user');
  await app.receive('你好', 'first', 'private:user');
  console.log(await app.respond('今天好吗', { requestId: 'second' }));
} finally {
  await app.close();
}
~~~

`receive(text, eventId, destination, attachments, metadata)` 通过发送器返回结果。默认会话为主人私聊。通道必须先认证发送人，再将其映射到 `private:<id>` 或 `group:<id>`。同一会话内重复事件不会重复投递。未传入事件号会生成新号，接入方应传入自己的稳定事件号。`respond(text, { requestId, signal })` 供已认证的主人内联对话使用，直接返回回复，并与主人共享上下文。它不能执行命令。

自定义通道的 `provider`、`self`、`owner`、`peers` 和 `groups` 中的标识只接受 1 到 64 位字母、数字、下划线或连字符。`qq` 和 `stdio` 为保留提供方。自定义身份不能与 `onebot` 同时启用。媒体通过第四个参数中的 `sendMedia(key, item)` 发送，`item` 包含 `kind`、`buffer` 和文件所需的 `name`。插件资源可通过 `adapters` 注入，生命周期约定见[插件文档](PLUGINS.md)。

可选 `metadata` 表达已由通道验证的群成员、提及、引用和观察状态。`respond` 支持 `voice`、`desktop`、`web`、`tools`、`phone` 等入口，共用主人会话。合成语音使用 `audio(body,{surface,signal})`。`owner.command` 和 `owner.change` 具有主人权限，不能给未验证身份的调用方。单实例锁由命令行入口持有，嵌入方也需保证数据目录只有一个写入者。

## 本机模型

没有配置模型时，核心可管理笔记、会话与插件。普通闲聊会提示配置模型。启用以下方式之一。

- `model` 用于单个回环兼容端点。`name` 和 `endpoint` 必填，`timeoutMs` 默认 60000，支持 1000 到 300000 毫秒。`schemaMode` 可选 `object`、`schema`、`llama`。需要凭证时用 `tokenEnv` 引用 `DENIA_SERVICE_` 开头的独立变量。
- `managedModel` 用于 POSIX 上的本机 llama-server。将 GGUF 放在该数据目录下的 `models/`，`modelFile` 只填文件名。`executable` 是可信可执行文件的绝对路径。两者应为普通文件。子进程以离线参数运行，通过临时私有 Unix 域套接字提供服务。关闭 Denia 时释放它。启动超时由 `startTimeoutMs` 控制，推理超时由 `timeoutMs` 控制。
- `routing` 可以单独使用，也能与 `managedModel` 同时使用，托管项的标识固定为 `managed`。`model` 与这两项互斥。最多 12 个外接提供方。`routes.owner` 必填，其他场景按需指定。`shadow` 用于独立评审。`guest`、`voice`、`web`、`desktop`、`tools`、`phone`、`background`、`worker`、`agent` 和 `polish` 可分别给出有序候选。

下面两段分别是可加入配置的单模型片段。端口、模型名和文件路径需替换。

~~~json
{
  "model": {
    "name": "my-local-model",
    "endpoint": "http://127.0.0.1:8080/v1/chat/completions",
    "timeoutMs": 180000,
    "maxTokens": 512
  }
}
~~~

~~~json
{
  "managedModel": {
    "executable": "/absolute/path/to/llama-server",
    "modelFile": "local.gguf",
    "compatibility": "classic",
    "threads": 1,
    "context": 4096,
    "maxTokens": 384,
    "timeoutMs": 280000
  }
}
~~~

`classic` 加入 `--no-webui --reasoning-budget 0`，`modern` 加入 `--no-ui --reasoning off`，`basic` 省略这两组参数。所有模式都需要支持 `--offline` 和套接字路径。普通 Windows 实例请使用回环 HTTP 端点。

`routing.dailyTokens` 作用于安装目录内共享预算，各提供方可另设 `dailyCalls`、`dailyTokens` 与 `maxTokens`。请求开始时按估计预留，收到有效用量再结算。未结清额度保守计入当日。用量按 UTC 日期统计。`deadlineMs` 是一次路由的总时限，`cooldownMs` 和 `failuresBeforeCooldown` 决定故障冷却。`/models` 查可用模型，`/model owner desk` 设置当前优先项，`/model pin owner desk low` 固定模型与已声明支持的推理档位，`/model default owner` 恢复默认。令牌统计重置不会恢复当日预算。

模型输入可能包含角色、最多 12 轮近期对话、32 条私人笔记、历史片段、生活摘要和已启用插件提供的内容。历史证据以引用形式传入。访客只使用自己的上下文与公开角色。配置前核对推理端的存储和外联策略。

### 按会话分配访客模型

在 `routing.routes.guest` 中明确列出至少两个已授权的本机模型后，可在工作台「模型与用量」设置比例。只影响访客对话与手动起草，主人的对话、语音、工具和后台任务沿用各自的路由。没有显式访客路由时不允许设置比例。规则只改变模型选择，不能扩大账号名单。

- `/weight` 查看本人的规则。`/weight group 30% local smart` 让所有没有单独规则的群聊共用 30% 的 `local` 和 70% 的 `smart`。`/weight private 3:7` 给访客私聊设置默认比例，使用配置中前两个访客模型。
- `/weight group:12345 100 local smart` 只将该群消息交给 `local`。`/模型权重 私聊 12345 关闭` 指定同号私聊只用第二个模型。群与私聊使用各自的键。`/weight group:12345 reset` 移除单独设置。`/权重`、`/比例` 和 `/fastpath` 也可使用。
- 比例按最接近的整数百分数保存，累计不足一次的部分留到下次，进程重启后继续。每条规则独立计数，计算的是首选请求。只要两项占比都大于 0，首选失败、冷却或超出预算时仍可使用同一规则中的另一项。0% 的模型和其他模型不会作为该规则的后备。
- 单独会话优先于同类规则。没有规则时使用现有优先级。访客路由、模型名称或地址变化会使原比例失效。撤回访问、遗忘会话或执行 `/forget` 会按范围清理对应设置。只有主人端可以查看包含会话标识的规则，工具状态不提供这些标识。

## 端口与授权

在普通配置中省略端口即不创建相应监听。`0` 表示临时分配，固定端口应各不相同。`npm run serve` 在标准错误流打印 `DENIA_ENDPOINTS` JSON 和 `DENIA_READY`。使用 SIGINT 或 SIGTERM 收尾。本机服务需要至少一个监听端口或 OneBot。

| 入口 | 配置路径 | 凭证环境变量 | 权限范围 |
| --- | --- | --- | --- |
| 工作台 | `adminPort` | `DENIA_ADMIN_TOKEN` | 主人会话、审批、插件、可选配置编辑 |
| 只读控制台 | `consolePort` | `DENIA_CONSOLE_TOKEN` | 含私人信息的只读视图 |
| 本机应用 | `appPort` | `DENIA_APP_TOKEN` | 主人对话和允许的应用命令 |
| 工具 | `toolsPort` | `DENIA_TOOLS_TOKEN` | MCP 工具，由 `tools` 限定 |
| 语音 | `plugins.voice.callPort` | `DENIA_CALL_TOKEN` | 主人文本通话或音频轮次 |
| 叫醒 | `plugins.wake-call.wakePort` | `DENIA_WAKE_TOKEN` | 日程、领取片段和应答 |
| 绘图工作端 | `plugins.selfie.generation.workerPort` | `DENIA_VISUAL_TOKEN` | 工作端租约及已批准的任务 |
| OneBot | `onebot.endpoint` | `DENIA_ONEBOT_TOKEN` | 出站 WS 连接，权限由网关和本机名单共同限制 |

HTTP 服务只监听 `127.0.0.1`，请求携带准确的 `Host: 127.0.0.1:<端口>` 与 `Authorization: Bearer <对应令牌>`。每个 HTTP 令牌使用不同的 32 到 256 个可打印非空格 ASCII 字符，不与 OneBot 共用。可用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` 在私人终端单独生成。避免放入网址、配置、共享日志或命令行参数。POST 请求使用 UTF-8 JSON。服务拒绝重复认证头、代理转发头、跨站来源。仅管理端允许严格匹配的同源浏览器请求。

## 工作台和只读控制台

浏览器打开管理端口根路径。静态页面无需登录，私人请求逐次鉴权，令牌留在当前页面内存。`GET /manage/overview` 返回概览，`POST /manage/view` 例如 `{"name":"timeline","params":{"limit":8}}` 可读取指定视图。`/manage/chat`、`/manage/command`、`/manage/media`、`/manage/video`、`/manage/voice` 和 `/manage/diary` 等入口分别处理对话、命令、媒体及日记。命令必须命中主人白名单，写操作按要求传 `confirm:true`，具体业务仍可能需要第二次审批。

- `adminSettings:true` 与 `adminPlugins` 共同限制可编辑项。`GET /manage/settings` 返回版本号，`POST /manage/configure` 校验版本、备份旧内容并原子写入。通过 `restore:true` 恢复上一次配置。`adminAccess:true` 另行允许调整账号名单。收紧立即生效，扩权要重开。`/manage/security` 和 `/manage/harden` 用于检查和收紧本机目录权限。
- `adminMaintenance:true` 只在工作台入口或 `--serve` 开启。向 `/api/restart` 或 `/api/workspace/reset` POST `{}` 取 `data.code`，60 秒内向同一路径提交 `{"confirm":true,"code":"此前收到的码"}`。202 表示接受请求，等待新的 `DENIA_READY`。在当前进程内关闭并重建服务，管理端口保持不变。其他临时端口需重读。排队中、配置被外部改写或确认失效时拒绝。归档动作还会切换到空白会话，保留历史、长期记忆、持久授权和已确认计划。临时提案和正在连接的客户端会失效。
- 只读端口只接受 GET 精确路径，包括 `/api/status`、`/api/providers/status`、`/api/socialV2/state`、`/api/socialV2/memory`、`/api/standalone/sessions`、`/api/standalone/timeline`、`/api/standalone/routines`、`/api/owner-audit` 和用量视图。详见 `src/runtime/views.mjs` 与 `src/plugin-policy.mjs`。内部注册路由不自动对外开放。

## 工具与审批

配置 `toolsPort`，接入 `POST /mcp`。以 JSON-RPC 2.0 调用 `initialize`、`tools/list`、`tools/call`，按需发送取消通知。STDIO 程序为 `node src/mcp-stdio.mjs`，应从同一个安装目录启动。它连接已有工具服务，无需再次打开数据目录。让客户端直接执行 Node，避免 npm 的横幅混入标准输出。

~~~json
{
  "tools": {
    "ownerData": true,
    "conversation": true,
    "proposals": true,
    "scopes": ["workspace", "activity"]
  }
}
~~~

`ownerData` 授予基础主人数据读取。`conversation` 额外开放主人对话，`proposals` 开放相应建议或草稿。范围可从 `messages`、`memory`、`activity`、`media`、`delivery`、`accounts`、`desktop`、`workspace`、`diary`、`mail`、`research`、`worker` 选择。多个模块参与时需同时具备所需范围。工具清单随插件启停变化，连接端应刷新清单。默认可看进程与用量，开启本地整理时还可能出现其状态工具。请按最小范围配置。

~~~json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"denia_status","arguments":{}}}
~~~

工作流写操作先产生带有效期的提案。主人可通过 `/review list`、`/review show <id>`、`/review approve <id>`、`/review reject <id>` 审核。提案 5 分钟后过期，重启插件或遗忘后失效。批准仅执行预览步骤，发信、外发消息、运行桌面任务等仍可有独立确认。自拍与本地整理使用自己的草稿流程。`denia_worker_nudge` 和兼容别名 `claude_nudge` 只能领取已由主人授权的同一任务。大段文本的暂存引用有时限和权限边界，不跨实例。

## 移动应用与通话

`GET /v1/app/ping` 返回功能列表，`GET /v1/app/avatar` 读取本机 `private/avatar.png`，`GET /v1/app/commands` 列出可用命令。`POST /v1/app/chat` 接收 `text`、可选 `image`、`requestId`，`POST /v1/app/command` 接收 `text`、可选 `confirm` 和 `requestId`。`/v1/app/transcribe` 只识别录音，`/v1/app/voice` 执行语音对话。远程设备需要自行建立受保护的通路。不要把监听端口暴露到公网。

这 6 个历史 `/v1/app/` 入口和下文 3 个 `/v1/wake/` 入口来自单独的手机服务，均不计入主程序 217 条路径。应用端使用 `appPort` 和 `DENIA_APP_TOKEN`，叫醒端使用 `wakePort` 和独立的 `DENIA_WAKE_TOKEN`。两个端都只监听本机回环，客户端要分别设置地址和凭据。应用端直接调用独立版的主人命令、头像与对话，取消了旧服务转发时的 `/internal/command`、`/internal/avatar` 与共享凭证。

- 支持 `/health`、`/version`、`/cost`、`/warnings`、`/logs` 等本机摘要。`/pause` 和 `/resume` 控制社交活动。`/pending`、`/friends`、`/groups` 使用已接入账号的申请和允许名单。
- `/家 钱包`、`/赠送 12`、`/电脑 应用`、`/电脑 任务 状态`、`/训练 状态` 和 `/叫醒 取消` 等快捷指令沿用模块权限。`/电脑 任务 授权 <任务号>` 与 `/电脑 任务 继续 <任务号>` 均须指定目标。写入操作按新版规则另需 `confirm:true`，建议同时提供稳定的 `requestId`。支付、登录、发信和账户扩权不经快捷指令开放。
- `POST /v1/app/transcribe` 使用下文的 WAV 格式。成功响应提供 `text`、处理耗时 `ms` 和录音长度 `durationMs`。每个应用监听端同时处理一段转写，每 60 秒最多受理 6 段。独立版还提供 `POST /v1/app/voice`。

### 本机语音端

配置 `plugins.voice.enabled:true` 和 `callPort`。默认使用 Bearer，现有受信任通话方若需要 `x-denia-internal` 头，可显式选择 `callAuth:"internal"`，值使用独立的 `DENIA_CALL_TOKEN`。不同时接受两种头。

`POST /internal/chat` 接受最多 32768 字节的文本请求。`via` 固定为 `voice`，`text` 长度最多 8192，不能输入命令。可选的 `callId` 与 `requestId` 格式为 `[a-zA-Z0-9_.:-]{1,128}`。

~~~json
{"via":"voice","text":"你好","callId":"call-1","requestId":"utterance-1"}
~~~

成功时响应包含 `ok`、`reply` 与 `requestId`。结果只返回给调用方。相同 `callId` 的下一句会打断前一句。每句使用独立的 `requestId`，主动取消使用 `POST /internal/cancel` 和 `{"requestId":"utterance-1"}`。断开连接也会取消。重复、取消或无可用回复时返回 409，服务拥塞时可能返回 429。`callTimeoutMs` 与模型超时分别生效。

音频通话需启用 `voice.audioCalls`、`perception.speech` 和声音合成。`POST /internal/audio`、`POST /manage/voice` 或 `POST /v1/app/voice` 接受以下结构。`data` 为规范的 Base64，WAV 需 16 kHz、16 位、有符号单声道 PCM，最长 60 秒。成功返回识别文本、回复，以及可用时的音频。纯静音、敏感内容或识别为命令的输入会被拒绝。

~~~json
{"callId":"local","requestId":"audio-1","audio":{"mediaType":"audio/wav","data":"<base64>"}}
~~~

在工作台开始连续通话需授予麦克风权限。浏览器按停顿分句，支持打断、丢弃尾音、挂断和切换页面后释放。语音识别、模型和合成逐轮运行，实际等待时间取决于机器和上下文。此模式不接入运营商线路。

### 本机语音模型与叫醒

| 功能 | 选择 | 准备条件 |
| --- | --- | --- |
| 中文识别 | `perception.speech={"protocol":"sensevoice","model":"asr"}` | `models/asr/` 内的 `model.int8.onnx` 和 `tokens.txt` |
| 中文合成 | `voice.synthesis={"protocol":"melo","model":"tts"}` | `models/tts/` 内的 `model.onnx`、`tokens.txt`、`lexicon.txt`、`phone.fst`、`number.fst`、`date.fst`、`new_heteronym.fst` |
| 其他本地识别 | `{"protocol":"whisper","model":"asr.bin","language":"en"}` | `models/asr.bin` 与 PATH 中的 `whisper-cli` |
| 其他本地合成 | `{"protocol":"espeak","language":"en-us","speed":145}` | PATH 中的 `espeak-ng` |

ONNX 路径使用 `python3 -I -B` 执行随包脚本。将专用虚拟环境的 bin 目录置于 PATH 前部。在该环境中安装 `sherpa-onnx` 与 `numpy`。本次验证组合是 2.0.4 和 1.26.4。媒体转码另需 FFmpeg。语音也可显式连接回环服务。`/tts say <文本>` 需要 `pluginCommands`、`voice.voiceDelivery`、合成器及可发送录音的通道。语音包可通过 `node scripts/stage-voice.mjs <id> <可信的模型目录>` 暂存，核对输出的摘要与文件数后配置到 `voice.packs`，在工作台检查、导入、激活。示例和测试模型不随包提供。

`wake-call.generation={"protocol":"voice"}` 可复用当前声音生成 MP3。启用 `wakePort` 后，取 `GET /wake/schedule`，按就绪的 `key` 下载 `GET /wake/clips/<key>`，用 `POST /wake/ack` 上报 `{"key":"<key>","event":"answered"}`。事件包括 `fetched`、`ringing`、`answered`、`missed`、`ended`。叫醒端需要实际客户端领取、播放及应答。定时工作需单独开启后台权限。

原手机服务的三个叫醒接口也可在 `wakePort` 使用。`GET /v1/wake/next` 返回 `serverTimeMs` 和最近一次尚未响铃的 `next`。没有安排时 `next` 为空。等待合成时 `next.clip` 为空。合成后可从 `next.clip.url` 即 `GET /v1/wake/clip/<key>` 下载 MP3，核对 `bytes` 和 `sha256`。`durationMs` 来自 FFprobe，没有可信时长时为空。`POST /v1/wake/ack` 使用相同 JSON 回执。新旧入口共用去重表，下载与回执仅接受仍在排期或回执窗口内的录音。取消日程后旧地址失效，已经下载到设备的副本需要客户端自行清除。

## OneBot 私聊和群聊

以下均为示例标识。配置有效网关和凭证后，启动会连接该账号并可能真实投递。网关必须是本机回环 WS，`self` 要与登录账号一致。默认断线退出，`reconnect:true` 可启用退避重连。每次重新核验身份，账号不符时停止，未确认的投递不会自动重放。

~~~json
{
  "onebot": {
    "endpoint": "ws://127.0.0.1:6700",
    "self": "20002",
    "owner": "10001",
    "peers": ["30003"],
    "groups": ["40004"],
    "groupPolicy": {
      "40004": { "mode": "mention", "aliases": ["小迪"], "cooldownMs": 1500 }
    },
    "media": { "image": true, "record": false, "file": false, "maxBytes": 2097152 }
  },
  "pluginCommands": true,
  "plugins": { "qq": { "enabled": true }, "human-handoff": { "enabled": true } }
}
~~~

- 群策略支持 `mention`、`all` 和 `off`，可以限制 `members`。`observe:true` 才允许未点名的被动文本进入观察流程。另有 `ignore`、`denyPeers`、`denyGroups`。细分发言策略由 `social` 模块处理。人工接管限获准私聊，使用 `/转人工`、`/接管`、`/结束转人工`。有活动接管时先结束再移除插件。
- `onebot.media` 按需启用 `image`、`record`、`file`、`video`。每条最多 4 个附件，默认合计 2 MiB，可配至 8 MiB。拒绝附件和命令混合。默认读取规范 Base64 字节。`resolveMedia:true` 允许受信网关按消息获取媒体，`allowGroupMedia:true` 才接收群附件。远端文件名不能充当本机路径。OCR、转写、图像和视频分析由 `perception` 及其依赖单独提供。
- 读取联系人、补历史、审批好友、戳一戳、媒体动作、头像、空间和表情等分别需要 `contacts`、`history`、`friendRequests`、`pokes`、`actions`、`avatar`、`qzone`、`stickers` 等开关和对应插件。表情原图及备注分别需要 `stickerImages`、`stickerRemarks`。账号头像可能访问 QQ 的头像服务。不要向不受信任的客户端授予账号范围。
- `/outbox` 的目标和种类需要与通道授权同时满足。引用回复和轻触使用 OneBot 时要有 `onebot.actions:true`。图片、表情与生成图需要媒体权限 `image`，语音和声音文件需要 `record`。发送工作区文件前用 `/files publish notes/test.txt outbox/test.txt`，工具参数 `fileId` 和 `imageRef` 填写 `outbox/` 下的路径。素材转发还要求实际的媒体类型在 `outbox.kinds` 中。排期到期时再次检查授权。通道明确禁用时会在发送前停止。
- `room-outreach` 的 `targets` 只能来自授权名单。`/room draft <会话>` 要求最近 24 小时已确认互动，`delivery:true` 才允许 `/room send <会话> <确认码>`。新消息、超时或重启会使草稿失效。自主问候额外需要 `automatic:true`、后台权限和本次运行内的目标授权。
- 可在该插件单独设置 `"morning":{"target":"private:30003","time":"08:00","name":"小青","catchUpMinutes":90}` 与 `timeZone`。仅允许主人或名单内私聊。每次发送前检查好友关系，需要 `onebot.contacts:true`。`/room morning test` 预览试发，`/room morning on` 预览每日方案，按回显二次确认，`/room morning off` 撤销。每日自动问候还需后台与投递权限，确认过的计划跨重启保留。每日试发最多一次，与自动计划分开。结果未知时停止当天重试。管理端 `POST /api/greeting/test` 只接受本机目标，先提交 `{"confirm":true}` 获取预览，再提交 `{"confirm":true,"params":{"code":"确认码"}}` 试发。

## 暂停社交和整理消息

在「消息与投递」中切换暂停状态，或使用主人命令 `/activity pause`、`/activity resume`、`/activity status`。管理员口支持 GET `/api/socialV2/activity`，POST 提交 `{"confirm":true,"paused":true}`，恢复时把 `paused` 改为 `false`。

- 暂停按本机主人身份保存。暂停会打断未发送的访客推理，阻止后续自动回应和主动问候。已交给渠道的消息无法撤回。主人命令、主人确认的手动投递和已排期投递仍然可用。若也要阻止这些投递，应分别取消排期或关闭渠道。
- 启用 `social` 时，暂停期间仍在本机记录授权会话的消息和未读数。恢复后只处理新触发，不补发。主动问候还需要新的互动和原有授权。
- `/social flush [会话]` 或管理员 POST `/api/social/flush`，提交 `{"confirm":true,"key":"group:club"}`，省略 `key` 则按会话分别处理。`/social summary group:club` 或管理视图 `room-summary` 读取摘录。只在保留窗口内按成员化名摘录最近一批未回复消息，最多六人，供之后的同会话回复参考。整理不调用模型、不发信、不改变未读数，只持久化消息序号和时间。原消息淘汰或关闭上下文后，摘录也随之失效。

## 会话背景和手动起草

在「消息与投递」中选定一个已授权的 `social` 会话。管理员接口使用同一个本机凭证，POST 必须包含 `confirm:true` 和 `key`。会话也可以是获准的私聊。

| 操作 | 主人命令 | 管理员入口 |
| --- | --- | --- |
| 公开开场背景 | `/social initial group:club set 这次讨论植物` 或 `/social initial group:club clear` | GET `/api/socialV2/initial-prompt` 可带 `?key=group:club`。POST 加 `text` 或 `delete:true` |
| 临时后台提醒 | `/social notify group:club 用短句` | POST `/api/console/notify-ai` 加 `message` |
| 手动唤醒一次 | `/social nudge group:club 回应最近的话题` | POST `/api/socialV2/wake`，可带 `reason` |

公开背景限 1200 字，在话题首次允许自动模型唤醒时使用一次。`/social close` 后可再次生效。它可能出现在公开回复中，勿写入个人资料。遗忘会删除背景。群发言指引仍可单独设置。

临时提醒限 500 字，只在内存中保留五分钟，仅提供给本会话下一次手动起草。自动回复不读取它。暂停、结束话题、停用组件和进程退出都会丢弃提醒。手动起草仅使用公开角色、当前会话的最近八条化名摘录和起草要求，每次尝试占用一次唤醒额度。不更改唤醒策略、未读数、发送配额或历史。草稿只展示给主人，模型可能复述提醒，请先审阅，再通过发件箱另行确认。静默、接管、暂停或限额已满时拒绝起草。

## 工作任务暂停

在「审核与记录」中停止全部工作任务，或使用 `/worker stop`。停止会撤销未用授权，打断已经领取的工作，阻止新申请。这个开关按主人和账号持久保存，遗忘会话或重启不会自动恢复。`/worker resume` 允许重新申请，历史授权保持失效。`/worker stop <编号>` 仍可单独撤销一项。外部执行端已接收的请求可能继续运行，请核对执行端回执。

管理口 GET `/api/socialV2/claude-wake/status`，POST 同一前缀下的 `stop` 或 `resume`，请求体 `{"confirm":true}`。这些兼容名称只访问本机 `worker` 组件。工作文件必须由主人逐项批准，不依赖特定第三方客户端。
