# Denia 1.0 独立版

Denia 在一个独立的 Node.js 进程里管理会话、记忆、生活模拟、模型调度和插件。可以在没有原 Bridge、DSH、旧项目目录、账号和网络的机器上启动。使用自然语言对话需要本机模型。QQ、邮箱、账号发布和外部设备各自需要单独接入。

## 第一次启动

保留 `denia/` 与 `lifesim/` 两个同级目录。进入 `denia/`，使用 **Node.js 22.23.0 或更新版本**。验收使用 22.23.4，SQLite 和 VM Modules 可能显示实验性提示。

- 带依赖的离线包可直接启动。源码包先运行 `npm ci --ignore-scripts --no-audit --no-fund`。
- 在本机交互终端执行 `npm run workbench`。打开终端显示的 `http://127.0.0.1:<端口>/`，粘贴同一终端的临时管理令牌。按 Ctrl+C 结束。重启会重新分配端口和令牌。
- 首次运行在 `~/.denia-workbench/config.json` 生成本机配置。自定义目录用 `DENIA_WORKBENCH_HOME`。不会读取普通模式的 `DENIA_HOME`。已有配置不会被初始化参数覆盖。非交互环境需通过 `DENIA_ADMIN_TOKEN` 注入独立随机值。
- 工作台按已安装集合启用最多 14 个本地模块，关闭外部账号、后台调度和主动投递。没有模型时可先试笔记、日记、任务、文档或生活模拟。新工作台允许主人对话引用完成的模拟行程，可在 `plugins.world.factMemory` 关闭。令牌只输入自己的工作台，不要分享终端画面。

### 接入本机模型

若已有本机 OpenAI 兼容服务，可在**首次启动时**传入实际地址与模型名。地址只允许明确的本机回环 HTTP。

~~~bash
npm run workbench -- --endpoint http://127.0.0.1:8080/v1/chat/completions --name my-local-model
~~~

Linux 下也可让 Denia 管理自己的 llama-server。在工作台数据目录新建 `models/`，放入受信任的 `local.gguf`，首次运行时传入可执行文件的真实绝对路径。以下示例适用于支持 `--no-webui --reasoning-budget 0` 和 Unix 域套接字的版本。

~~~bash
npm run workbench -- --server /absolute/path/to/llama-server --gguf local.gguf --compatibility classic
~~~

已经启动过工作台时，先退出，在该目录的配置中补入 [model 或 managedModel 配置](docs/CHANNELS.md)，然后直接运行 `npm run workbench`。Windows 可使用回环模型服务。发行包不含推理程序、权重、真实账号、令牌、个人资料或数据库。接入的模型服务能读到发送给它的内容，其外联和留存由服务本身决定。

## 运行方式

| 命令 | 适用场景 | 配置与状态 |
| --- | --- | --- |
| `npm run workbench` | 私人网页工作台 | 独立的 `.denia-workbench`，默认只监听本机管理端 |
| `npm run offline` | 不依赖模型和网络的自检 | 忽略普通配置，在 `~/.denia-sandbox` 启用已安装的内置插件和室内生活模拟 |
| `npm start` | 标准输入交互或显式配置的 OneBot | `DENIA_HOME` 或 `~/.denia-standalone` 下的 `config.json`。无配置时启动零插件核心 |
| `npm run serve` | 无标准输入的独立服务 | 使用普通配置。需要至少一个监听端口或 OneBot，等待 `DENIA_READY` 后再连接 |
| `npm run mcp` | 让只支持 STDIO 的工具客户端接入 | 连接已启动的本机工具端，需要 `DENIA_TOOLS_PORT` 和 `DENIA_TOOLS_TOKEN` |

每份数据目录同时只允许一个实例。交互可输入 `/help`、`/plugins`、`/status`、`/life`、`/remember 今天读到第三章`、`/memory` 和 `/exit`。`/forget` 会清除本地记忆并关闭相应旧档召回，需要保留会话时用 `/session new 新话题`。

## 从功能挑配置

| 我想做什么 | 从这里开始 |
| --- | --- |
| 本地试装、热停用或更换插件 | [最小配置](examples/standalone.json) 与 [插件手册](docs/PLUGINS.md) |
| 开启文件、记忆、任务、审批和模型路由 | [工具配置](examples/local-tools.json)，替换示例模型名和端口。管理与工具令牌必须不同 |
| 在工作台进行中文语音对话 | [语音配置](examples/local-voice.json) 与 [模型和通道手册](docs/CHANNELS.md)，准备语音模型、Python 依赖和 FFmpeg |
| 移入旧档案或从 0.5 升级 | [迁移、演练和回退](docs/MIGRATION.md)，先使用新目录和副本 |
| 查看旧功能对应入口与已验收范围 | [逐组能力对照](docs/PARITY.md) 和 [可复现验收](docs/ACCEPTANCE.md) |

[旧版 217 条路径与独立版入口对照](docs/ROUTES.md)

示例文件分别是一份完整配置。普通模式下复制所选文件到专用目录并命名为 `config.json`。用 `npm run config -- /absolute/path/to/config.json` 在离线状态检查结构、已安装模块、模型路由、端口和必需的监听令牌名。静态检查不会检验真实账号、文件内容、模型兼容性、外部服务或投递能力。

## 只安装需要的模块

完整源树中运行 `npm run plugins` 查看 13 个内置插件与 17 个扩展。用 `npm run assemble -- ../../denia-mini local-work voice` 构建两插件目录，省略所有插件 ID 得到零插件底座。输出的父目录必须已存在，目标必须是新目录。组装不带依赖、测试、工作数据或 Git 历史。离线模块压缩包的安装方法见[运行包说明](docs/RUNTIME.md)。

`pluginCommands` 允许主人命令，`pluginControl` 允许当前进程内的热控制。配置明确启用后，可用 `/plugin stop voice`、`/plugin start voice`、`/plugin restart voice`。扩展按需启用。能加载原生代码的插件应视为受信任代码。

## 验收与边界

`npm run verify` 在完整源树执行依赖边界检查和隔离测试，`npm run smoke` 在禁止网络与子进程的临时环境检查启动。另有真实模型、离线封闭运行、语音、浏览器和工具协议测试。逐项步骤和测试前提见[验收手册](docs/ACCEPTANCE.md)。

离线历史索引包含 217 个路径字面量和 167 个工具名。55 组能力中，32 组为本机实现、15 组包含外部适配、8 组使用独立替代入口。路径数包含前缀和历史变体。旧接口不保证能原样调用。独立版不控制旧宿主，不会重启外部服务。外部平台使用隔离网关和合成数据验收，未验证真实账号、运营商线路、Windows 游戏或线上部署。

启用实际的 OneBot、外部账号、桌面控制、模型服务、自动投递或训练端，可能产生真实操作和费用。先检查白名单、收件人、审批、用量和日志保留。通道受理不能证明收件人已读。结果不确定时先核对回执。

[版本变化](CHANGELOG.md) · [许可证](LICENSE)
