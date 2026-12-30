# Limen 的启动与数据边界

在 `denia/` 目录运行下列命令。`baseline/limen-core-01` 保存独立核心基线，`feat/limen-core-split` 增加 Limen 入口。图形预览见[接口与数据目录](PREVIEW.md)。原有 Denia 命令继续按原配置启动。

## 创建和重开角色

```sh
node limen.mjs --help
node limen.mjs --role nova
```

首次打开会创建空白档案。名称为 1 至 40 个字母或数字，可包含汉字，首字符后还允许下划线和短横线。保留 `default` 和常见设备名。省略 `--role` 时使用 `local`。名称只用作档案标识，模型不会自动获得人物经历、主人身份或账号。

1. 输入 `/role save nova 你是一名天文导览员，用简洁的中文回答。`，再用 `/role show` 检查。工作台可在「角色与模式」直接编辑。
2. 输入 `/remember 周末去看星星`，用 `/memory` 读回。配置模型后可直接对话。
3. 用 `/exit` 结束命令行。工作台用 Ctrl+C 停止。重新打开同名角色后，用 `/memory` 或工作台的「对话」查看记录。
4. 启动 `node limen.mjs --role sky` 会选择独立角色。每个进程固定一个角色，同一档案只允许一个写入进程。`/session new` 用于同一角色内的会话分组，角色笔记仍会共享。

`/forget` 会清除当前角色的卡片、模式提示词、会话内容和笔记，并停用旧的历史检索。新笔记的自动召回仍按当前角色的开关执行。模型连接设置和必要的运行记录仍会保留。此命令无法撤销，图形预览中的单条笔记删除另有 30 秒撤销期。

## 连接本机模型

无需安装模型即可运行下方的模拟测试。使用真实模型时，请先确认本机服务可信，再把示例地址和模型名替换为实际值。

```sh
node limen.mjs --role nova --endpoint http://127.0.0.1:8080/v1/chat/completions --name my-local-model
```

仅接受明确的 HTTP 回环地址和完整请求路径。地址和模型名会写入当前角色的 `limen.json`，再次显式传入两项可修改绑定。不要在 URL 中放凭据。模型会收到当前角色说明、笔记和相关对话。只连接自己信任的服务。

也可在支持 Unix 域套接字的系统上使用 `--server <绝对路径> --gguf <文件名>`。把自备模型放在当前角色的 `models/` 目录中。服务程序仅在本次启动有效，每次都需显式指定。它使用单独的临时工作目录、环境变量白名单和本机套接字。关闭时回收本进程启动的子进程。未随附模型或可执行程序。

## 启动方式

| 命令 | 数据目录，相对于数据根 | 行为 |
| --- | --- | --- |
| `node limen.mjs --role nova` | `roles/nova/` | 只开命令行，加载本角色的模型设置 |
| `node limen.mjs --workbench --role nova` | `roles/nova/` | 开回环工作台，复用同名命令行档案 |
| `node limen.mjs --serve --role nova` | `roles/nova/` | 同一管理接口，支持非交互启动 |
| `node limen.mjs --offline --role nova` | `offline/nova/` | 单独的沙盒，拒绝模型参数，不启动工作台 |

数据根默认为 `~/.limen`。自定义时将 `LIMEN_HOME` 设为仓库外的绝对路径。每个档案都有独立的 `limen.json`、`denia.sqlite`、锁和状态目录。请限制本机访问权限。角色目录不接受符号链接或多重硬链接文件。

工作台只在当前进程启用随机本机管理端口。交互终端会显示临时令牌。非交互启动请用安全的环境注入渠道提供独立随机的 `LIMEN_ADMIN_TOKEN`，长度为 32 至 256 个可打印、非空格 ASCII 字符。避免把令牌写在命令参数、日志或仓库内。关闭服务后再切换入口。

## 实际拆分

| 边界 | Limen 的行为 | 继续复用 |
| --- | --- | --- |
| 启动 | [入口](../denia/limen.mjs)先调用[配置选择](../denia/src/limen.mjs)，处理启动参数和旧环境，再加载业务模块。工作台不套用 Denia 初始模块清单，离线模式也不会自动启用插件。 | [启动生命周期](../denia/src/launch.mjs)、SQLite 锁、工作台令牌与本地模型校验 |
| 角色 | 每个角色只有一张可编辑的卡。命令和管理接口在同一处拒绝改名、切换或创建第二张卡。空卡和当前模式无有效段落的卡使用中性说明。 | [角色卡与版本](../denia/src/runtime/roles.mjs)、段落筛选、模式提示词 |
| 对话与记忆 | 每个角色有独立数据库和本机通道标识。运行时核对数据库绑定。默认关闭 LifeSim、演化、后台任务和所有可选插件。 | [会话装配](../denia/src/runtime/session.mjs)、[对话](../denia/src/runtime/turns.mjs)、[存储](../denia/src/store.mjs)、本机模型调度 |
| 工作台 | 只显示核心页面。空白角色可以直接保存说明，模型未配置时可以查看和编辑笔记。 | 原有回环 HTTP 服务、管理接口和前端组件 |

### 尚存耦合与迁移

- Denia 和 LifeSim 在导入时分别计算数据位置。Limen 会清除继承的 `DENIA_*`、`DSS_*` 和 `LIFESIM_*` 配置，将进程内两个兼容目录变量指向已选角色。源代码、协议名、部分界面术语和数据库文件名保留了上游命名。请通过入口启动新进程，避免在已加载的宿主里热切换数据根。
- 插件清单和适配器仍随源码提供。原入口继续支持它们。Limen 的对话链不依赖账号、语音、自拍或设备。本分支未支持在 Limen 中启用这些连接。
- Limen 不自动导入旧档案，拒绝重叠的旧数据根、旧配置和迁移标记。原有[显式迁移工具](../denia/docs/MIGRATION.md)只用于单独的 Denia 副本。没有直接导入 Limen 的转换器。不要把旧数据库放入新角色目录。
- 回退前请停机并完整备份。需要原始独立核心时，在另一份干净检出中选择 `baseline/limen-core-01`，按 [Denia 指南](../denia/README.md) 使用全新的数据目录。返回拆分版须单独使用升级前备份，旧版无法读取新笔记表。

## 复现

使用 Node.js 22.23.0 或更新版本。完整媒体测试还需要 FFmpeg 和 ffprobe。没有 npm 缓存时，首次安装可去掉 `--offline`，沿用锁文件并保持安装脚本关闭。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node --test --test-concurrency=1 tests/limen.test.mjs
npm run verify
npm run smoke
node scripts/check-parity.mjs
npm --prefix ../lifesim test
```

[专项测试](../denia/tests/limen.test.mjs)使用临时目录、真实 SQLite、回环 HTTP 模拟模型和模拟子进程。它检查角色 A → B → A 的请求体与历史、旧目录哨兵、服务模式、错误档案和精简目录启动。`npm run verify` 已包含这些用例。`smoke` 和 `parity` 检查原有完整模块与接口，结果不代表 Limen 默认启用了它们。

图形预览的[自动化检查与真实模型复验](PREVIEW.md#验证与复验)使用单独的临时目录。请另行验证所选模型的长上下文处理能力。
