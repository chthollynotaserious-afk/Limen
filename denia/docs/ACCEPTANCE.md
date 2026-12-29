# 可复现验收

本手册用于完整源码。测试资料全部可在临时目录中生成。验收范围是独立进程、离线模型与模拟通道。账号、移动设备、外部服务和生产环境单独列作未实测范围。

## 核心与模块

进入 `denia/`。已有离线依赖时跳过安装。需要单独的 Node.js 22.23.0 或以上环境，完整音视频用例还需 PATH 中的 `ffmpeg` 与 `ffprobe`。

~~~bash
npm ci --ignore-scripts --no-audit --no-fund
npm run verify
npm run smoke
npm run plugins -- --json
node scripts/check-parity.mjs
npm run config -- examples/local-tools.json
npm run config -- examples/local-voice.json
npm --prefix ../lifesim test
~~~

- `verify` 解析模块依赖，检查固定宿主地址和越权引用，然后依次运行 `tests/*.test.mjs`。测试运行器使用临时 HOME，清除继承的账号变量。检查末尾的失败、取消与跳过数。缺少媒体工具时相关用例会跳过。
- `smoke` 禁止创建网络连接、监听端口和子进程，验证离线启动、生活模拟、笔记保存和遗忘。
- `check-parity` 核对 [离线功能清单](PARITY.md) 的来源、分组和测试路径，防止遗漏或重复。具体故障条件由测试验证，单纯数量相等不能证明接口兼容。
- [工具调用样本](../tests/contracts/tool-requests.json) 由 [工具场景测试](../tests/tool-scenarios.test.mjs) 使用。合成媒体和内容都在本机生成。真实文件与授权测试另有专门用例。样本中的动态 ID 在测试时替换。196 项调用包括 90 项集中审批提案和 2 项预期拒绝。这个批次拒绝所有集中提案，核验没有发生对外发送。[审批对照](../tests/contracts/review-groups.json)记录了这 90 个名字，每次验收都和真实调用结果比对。
- 第二轮使用可用的临时文件、摘要、任务号和模拟通道重做全部 90 项提案。覆盖[文档与文件](../tests/approval-files.test.mjs) 35 项、[消息与账号](../tests/approval-delivery.test.mjs) 29 项及[主人操作](../tests/approval-owner.test.mjs) 26 项。每项经本机审批，立即重放同一个审批号应失败。投递、发布、桌面动作、取件和任务执行仍保留各自的授权或确认。两项工作端调用在获单次授权后另行验收。绘图有单独的审批号，两次确认只允许一次合成端调用。
- [工作区迁移演练](../tests/rehearse.test.mjs) 生成合成人格、记忆和生活库。版本升级另用 `node scripts/check-upgrade.mjs /trusted/0.5/denia`，需要受信任的 0.5.0 源码。详细步骤见[迁移手册](MIGRATION.md)。

## 强隔离运行

在支持非特权用户命名空间的 Linux 上，准备 bubblewrap、动态链接的 Node 和本项目依赖。运行 `bash scripts/check-isolation.sh`。脚本创建空插件包和全模块包，使用新的文件系统和网络命名空间，只开放回环网卡。包和必要动态库只读，运行目录在临时内存文件系统。验证两次启动、状态保持、已提交事件去重、插件拆装和授权端口。

~~~bash
bash scripts/check-isolation.sh "$SERVER" "$GGUF" classic
bash scripts/check-model.sh "$SERVER" "$GGUF" 280000
bash scripts/check-agent.sh "$SERVER" "$GGUF" classic
~~~

变量分别指向本机已经校验的 llama-server 与 GGUF 文件。第一条增加隔离工具代理验证。第二条使用独立 Unix 域套接字验证情绪判别、日记、梦境与候选筛选，额外依赖 curl。第三条单独验证真实模型读取 `notes/test.txt`、正确回答展览地点，以及生成“取快递”提案。检查批准前待办数为 0，批准后为 1。脚本会在结束时清理自己启动的推理进程。`classic`、`modern` 和 `basic` 的差异见[模型说明](CHANNELS.md)。

## 语音、识别和合成

~~~bash
bash scripts/check-speech.sh "$SERVER" "$GGUF" "$SENSEVOICE_DIR" classic "$MELO_DIR"
bash scripts/check-speech.sh "$SERVER" "$GGUF" "$WHISPER_BIN" classic
bash scripts/check-pack.sh "$MELO_DIR"
~~~

中文样本使用[中文语音配置](../examples/local-voice.json)，替换模型路径、兼容选项、测试时限与输出长度，使用随机令牌和临时端口。检查本地应用、管理端及叫醒日程。用 MeloTTS 生成问题，转为 16 kHz 单声道，交给 SenseVoice、GGUF 和 MeloTTS。再次识别返回 WAV 并检查“北京”。英文测试需要 whisper-cli、对应权重、eSpeak NG 和 FFmpeg。声线包测试涵盖暂存、摘要核对、安装、合成、删除与恢复。结果仅代表测试模型及样本，不代表自然环境识别准确率或持续实时性能。

## 真实客户端互通

工具与界面验收程序在 `companions/qa/`，使用自己锁定的依赖。这些依赖无需安装到 Denia 的生产运行目录。

~~~bash
npm ci --prefix companions/qa --ignore-scripts --no-audit --no-fund
node companions/qa/run.mjs ../acceptance-output
~~~

需要预先准备与该版本 Playwright 匹配的 Chromium 和本机图形运行库。可通过 `PLAYWRIGHT_BROWSERS_PATH` 指定已有浏览器缓存。默认使用 Linux 用户缓存。指定的报告目录必须尚不存在，省略则自动清理。每个场景各用一个新的临时用户目录，测试浏览器只允许访问临时管理端。

- MCP SDK 分别经 Streamable HTTP 和 STDIO 核对所有工具名、参数结构、实例状态及发送提案。两个协议返回的清单应完全一致。
- Chromium 在桌面与手机宽度各检查 16 个页面。覆盖临时授权登录、连续语音、角色、笔记、文档下载、设置恢复、声线、服务重开和会话归档。音频输入使用浏览器模拟设备。
- 第二个浏览器场景使用合成群聊和收件箱，验证群策略、限流、早安试发、周期排期、工作端任务、表情管理及移动端布局。
- 本机桌面伴随程序的独立验收见[桌面说明](../companions/desktop/README.md)。Windows 驱动测试只使用模拟控件。没有启动真实游戏、执行真实桌面日常或操作第三方账号。

## 边界判断

完整验证的依据包括源代码边界、删减安装、隔离运行、实际模型推理和真实协议客户端。外部账号使用本地模拟端，不能由此确认站点当前兼容性、账号权限、计费、设备麦克风、外部训练效果或公网投递。旧宿主的任意令牌、远程工作树操作及系统进程控制均不开放。独立服务提供本机受限的替代入口。
