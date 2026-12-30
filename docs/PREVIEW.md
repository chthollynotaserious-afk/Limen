# 图形预览接口与数据目录

## 启动和停止

从仓库根目录按 [README](../README.md) 安装并构建。`npm --prefix app run dev` 会重建界面并启动服务。已有构建时直接运行 `node denia/preview.mjs`。页面需要同源接口，请打开进程打印的完整地址。双击 HTML 无法连接核心。

[入口](../denia/preview.mjs) 仅读取 `app/dist/index.html`，在 `127.0.0.1` 上选用空闲端口。可用 `--port 43120` 指定端口。等终端打印 `LIMEN_READY`，或检测 `GET /ready` 返回 `{"ok":true}`。就绪只表示页面和本机服务已可用，模型需要单独试连。

- `LIMEN_BUILD_REQUIRED` 表示缺少可读的单页构建。运行 `npm --prefix app run build`。
- `LIMEN_PORT_BUSY` 表示指定端口已占用。去掉 `--port` 或选择空闲端口，保留已有进程。
- `LIMEN_HOME_BUSY` 表示数据根正在使用。要更换入口，先在原终端按 Ctrl+C。不要删除锁文件。
- Ctrl+C 或 SIGTERM 会停止新请求，取消进行中的模型调用，关闭角色进程、数据库和监听端口。角色进程在 IPC 断开时自行结束，正常关闭超过 3 秒时父进程会终止它。自备的本机模型服务独立管理。
- 角色进程意外退出后，可重新同步或刷新页面以重开档案。若服务已退出，请在相同数据根下重新启动，打开新地址。未确认的消息不会自动重发。先核对已经保存的记忆，再决定是否重试。
- 遇到档案不匹配或路径冲突时，停止相关进程，检查数据根与备份。不要移动单个数据库、手工删锁或将旧系统的数据目录指向此入口。

## 复用的核心

| 能力 | 入口与职责 |
| --- | --- |
| 本机启动 | [profiles](../denia/src/preview/profiles.mjs) 持有数据根的 SQLite 锁，记录选中的角色，串行切换。新进程就绪才替换旧进程。 |
| 角色 | [role](../denia/src/preview/role.mjs) 先调用 [selectLimen](../denia/src/limen.mjs) 选择独立目录，清理继承的配置，再加载 [createDenia](../denia/src/core.mjs)。性情复用 `owner.view/change`，休息复用 `owner.setActivity`。 |
| 模型 | [推理连接](../denia/src/preview/inference.mjs) 调用现有 [localModel](../denia/src/model.mjs)，试连和对话共用同一格式。 |
| 对话 | `owner.command('/session new …')` 创建会话，`core.respond` 走 [原有回合逻辑](../denia/src/runtime/turns.mjs) 和 [会话表](../denia/src/runtime/threads.mjs)。 |
| 记忆 | [openStore](../denia/src/store.mjs) 通过 [limenMemory](../denia/src/runtime/limen-memory.mjs) 提供角色内的事务、稳定 ID、版本、撤销和确认回执。图形界面、Limen 命令行和本机工作台共用同一角色库。 |
| 显示 | [Svelte 状态](../app/src/lib/state.svelte.ts) 管理当前快照、输入草稿、失败提示、消散计时和当前窗口的撤销入口。持久化由核心负责。 |

## 本机协议

`GET /` 返回页面与仅供本进程使用的 HttpOnly、SameSite=Strict 会话 Cookie。页面用 `POST /api/<操作>` 发送 JSON，携带同源 Origin、`X-Limen: 1` 和 Cookie。服务校验 Host、来源、转发头、字段、类型和长度。只接收 `application/json`，请求体上限 32 KiB。客户端不应把角色或密钥放进 URL。该回环服务只适用于可信的单用户本机环境，不要对外转发端口。

[字段校验与错误码](../denia/src/preview/protocol.mjs) 和 [客户端类型](../app/src/lib/client.ts) 定义线上格式。成功返回 HTTP 200 与 JSON。失败返回 4xx 或 5xx，含稳定的 `error` 和可显示的 `message`，不回传提供方的错误正文。

| 操作 | 请求字段 | 成功结果 |
| --- | --- | --- |
| `state` | 空对象 | 当前快照，未选择角色时 `role` 为 `null` |
| `probe` | `endpoint, name` | `{"ok":true}`，只试连，不保存 |
| `create` | `role, persona, model` | 创建并选中空白角色，返回快照 |
| `switch` | `role` | 选择已有角色，返回快照 |
| `model` | `role, model` | 保存试连过的连接或以 `null` 断开，返回快照 |
| `persona` | `role, revision, persona` | 性情版本必须与 `personaRevision` 一致，返回快照 |
| `session` | `role` | 同一角色的新会话快照 |
| `settings` | `role` 及布尔值 `rest`、`recall` 中的至少一个 | 返回快照 |
| `remember` | `role, requestId, text` | 持久化并返回快照 |
| `edit` | `role, id, revision, text` | 更新指定记录，返回快照 |
| `remove` | `role, id, revision` | 快照及 `removed`，含角色、ID、删除后的版本和 `undoUntil` 毫秒时间戳 |
| `undo` | `role, id, revision` | 使用删除后的版本恢复，返回快照 |
| `chat` | `role, session, requestId, text` | `role, session, requestId, reply` |
| `cancel` | `role, session, requestId` | `{stopping: boolean}` 表示是否已向匹配的等待发出停止信号 |

快照包括 `roles, role, persona, personaRevision, model, session, memories, recall, rest`。角色名是不可改的档案标识，支持 1 至 40 个字母、汉字或数字，首字符后可有短横线或下划线。避开保留名。性情最多 1000，笔记最多 500，普通对话最多 8192 个 UTF-16 代码单元。每条笔记含 `role, id, revision, text, createdAt, source`。来源描述记录的写入途径。网页两处手动录入均标作「手动记住」。

每次新发送由页面生成 `requestId`。手动重试复用原 ID。对已确认的同角色、同会话、同正文消息，核心返回原回执。未提交的失败请求可能再次调用模型。角色内串行处理，浏览器按消息 ID 展示结果。跨标签切换导致的 `ROLE_CHANGED` 或 `SESSION_CHANGED` 可通过「同步当前角色」恢复，不会转发旧消息。休息期间拒绝聊天，已有档案选择沉默时会明确提示。主动联系默认关闭，夜间静默计划没有接入。

- 「停止等待」可中断排队中或正在推理的指定对话。以原 `chat` 的结果为准。收到 `CHAT_CANCELLED` 才表示本轮未保存。已经确认的回执仍有效，模型已收到的内容无法撤回。页面断线不会自动取消或重发。
- 收不到确认时，先点「重试」核对原回执。输入框为空时也能「取回原文」，原样送出沿用原编号，改写后作为新消息。失败消息和未送草稿只在本窗口内按角色和会话暂存。切换角色后回来可继续。另一个标签已换会话时，同步后可在旧稿中查看原文，需自己决定是否重新输入。
- 「其人」和「机枢」中的编辑草稿也只在本窗口按角色保留。离开机枢再回来要重新试连。刷新或关页会失去这些临时内容。已保存的性情、模型设置、记忆和已确认的聊天不受影响。

## 模型与临时密钥

在「初见」或「机枢」填写 `model` 的两个字段。`endpoint` 是带端口和路径的 HTTP 回环地址，主机限 `127.0.0.1` 或 `[::1]`。`name` 必须是本机服务识别的模型名。提供方须接收非流式的 `model, messages, stream, max_tokens` 对话请求，并在 `choices[0].message.content` 返回非空文本。仅连接可信的、不会转发私人数据的本机服务。

试连只发送「你好」，不带角色与历史。空回复、截断、错误状态、格式不符、断线或超时均不算通过。最近一次成功试连的地址与名称在当前进程内 10 分钟有效，修改输入后需重试。重启会保留保存过的连接，不保证提供方仍在线。默认超时 30 秒，可在启动前设置 `LIMEN_MODEL_TIMEOUT_MS` 为 1000 至 180000 的整数毫秒。

需要认证时，通过受控的本机进程环境临时注入 `LIMEN_MODEL_TOKEN` 和 `LIMEN_MODEL_ENDPOINT`。后端只向完全匹配的端点发送 Bearer 凭据，不跟随重定向。请勿把凭据填入地址、模型名、角色资料、聊天内容或命令行。没有接入 Windows 凭据管理器。停止服务后还应在提供环境的宿主中撤销临时配置。模型和调用日志的保留方式由提供方决定。

## 存储、召回和删除

`LIMEN_HOME` 默认为 `~/.limen`。请使用仓库外的独立绝对路径。此版本不加密本机档案，需限制文件访问。预览服务在根目录保存 `preview.json` 和 `.runtime.sqlite`。每个 `roles/<名称>/` 下的 `limen.json` 记录角色及可选连接，`denia.sqlite` 保存性情、会话、记录和版本。`offline/` 是命令行专用的独立沙盒。打开旧版 Limen 档案时，只升级同一角色库里原有的笔记，分配 ID，并标明升级时间。不导入 Denia 数据。

- 「新对话」在本角色内创建会话。新会话不带旧聊天。继续原会话时仅带上下文分界之后最近的至多 12 个已确认回合。未归档会话上限为 64，达到上限可在本机工作台归档非当前会话。
- 输入「记住：」加正文或 `/remember` 加空格和正文，直接写入笔记。普通对话不会自动成为笔记。开启召回时，每次从数据库取最近新增的至多 32 条有效笔记（更正不改变顺序，「其人」标出召回范围），以 `notes` 与对应的 `noteIds` 发送。短笔记集合还附有同一快照的中文说明，帮助小模型区分记录与指令。关闭召回时两个数组均为空，省略笔记说明。
- 编辑和删除校验角色、ID 与版本。旧草稿会收到冲突提示。更正、删除或关闭召回时，模型上下文从当前回合之后重新起算，避免旧回复把旧值带回。其他同文记录仍独立有效。没有另存一份笔记向量索引或跨会话问答缓存。
- 删除立即停止该条记录的自动召回。删除后的 30 秒内可用返回的新版本撤销。界面撤销入口只存在于当前窗口，刷新即丢失。超时后，核心下次打开或列出笔记时会清空该条的正文，保留防止重复提交所需的标识。旧聊天、其他记录、磁盘残留、备份和提供方副本可能仍有相关内容。这里不承诺永久擦除。
- 回退前先停机，保留整份数据根和升级前的备份。用另一份检出和新的数据根检查旧版。需要原档案时，仅对匹配版本恢复其备份，避免新旧程序交替写同一目录。

## 验证与复验

以下命令在仓库根目录执行。先完成 README 的依赖安装。完整核心验证需要 FFmpeg、ffprobe 等命令行工具。

```sh
npm --prefix app run check
npm --prefix app run build
npm --prefix app test
npm --prefix denia run verify
npm --prefix denia run smoke
node denia/scripts/check-parity.mjs
npm --prefix lifesim test
```

[接口回归](../app/tests/preview.test.mjs) 使用合成数据和回环模型替身。LifeSim 用例已在核心验证中运行，单独复跑用于核对。若单独运行核心专项测试，请在 `denia/` 下执行 `node --test --test-concurrency=1 tests/limen*.test.mjs`。

[浏览器验收](../denia/companions/qa/limen-check.mjs) 使用已锁定的 Playwright。请提供已安装的 Chromium，可用 `CHROMIUM_PATH` 指向可执行文件。可在命令末尾传入一个仓库外尚不存在的证据目录，父目录需可写。测试会启动临时预览与本机替身，记录合成场景中的模型输入、数据库核对和截图。

```sh
npm --prefix denia/companions/qa ci --ignore-scripts --no-audit --no-fund
node denia/companions/qa/limen-check.mjs
node denia/companions/qa/limen-transitions.mjs
node denia/companions/qa/limen-recovery.mjs
```

[真实模型复验](../app/tests/live-model.mjs) 需另行启动可信、无需认证的本机服务。替换下方地址和模型名。测试使用独立临时数据根和随机值，以本机转发器原样传递请求，检查服务收到的有效记录、唯一问题、核心返回值与模型原答。它会关闭并重启预览，依次验证重启、暂停召回、更正、另一角色、撤销和删除。任一回答不符合要求时会以非零状态退出。请单独评估每个模型。

```sh
node app/tests/live-model.mjs --endpoint http://127.0.0.1:8080/v1/chat/completions --name my-local-model
```
