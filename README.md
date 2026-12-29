# Limen

在本机创建空白角色，保存对话与笔记。命令行和工作台共用当前角色的数据。新角色使用独立目录，无需 QQ、语音、图片服务或外部设备。

Create a blank character on your machine. The CLI and workbench share its local history and notes. Each character has its own storage. No messaging account, media provider or external device is required.

## 快速开始 / Quick start

保留 `denia/` 和 `lifesim/` 两个同级目录。使用 Node.js 22.23.0 或更新版本。Keep the two directories side by side. Use Node.js 22.23.0 or newer.

```sh
cd denia
npm ci --ignore-scripts --no-audit --no-fund
node limen.mjs --role nova
```

在命令行输入以下内容。Try these commands in the CLI.

```text
/role save nova 你是一名天文导览员，用简洁的中文回答。
/remember 周末去看星星
/memory
/exit
```

再次运行 `node limen.mjs --role nova`，用 `/role show` 和 `/memory` 查看之前保存的内容。改用 `--role sky` 会打开另一份独立档案。也可在交互终端启动工作台。

Start the same role again to read the saved card and notes. Use a different name for a fresh workspace. To try the workbench, run this in an interactive terminal.

```sh
npm run limen -- --workbench --role nova
```

在浏览器打开终端显示的回环地址，输入本次管理令牌。请勿分享令牌。自由对话需要本机模型。以下检查会自动启动临时模拟模型，验证角色隔离与重启恢复。

Open the loopback address printed in your terminal and enter the temporary admin token. Keep it private. Conversation requires a local model. This test starts a temporary mock model and verifies isolation and persistence.

```sh
node --test --test-concurrency=1 tests/limen.test.mjs
```

参阅 [运行方式、边界与完整检查 / Runtime and checks](docs/SPLIT.md)。`npm start` 和 `npm run workbench` 仍使用 [Denia 原入口 / original Denia entry points](denia/README.md)。

## 来源与许可 / Credits and licensing

Limen 基于 Denia 1.0 独立版与同级 LifeSim 模拟器。Limen builds on Denia standalone 1.0 and the sibling LifeSim simulator.

- [Denia](denia/LICENSE) · MIT。完整保留 Derpyu520 和 qq-bridge / QSH contributors 的署名及历史附注。The upstream copyright and notices are preserved in full.
- [LifeSim](lifesim/LICENSE) · 自有源码和合成配置单独采用 MIT。LifeSim's own code and synthetic configuration carry a separate MIT grant.
- [第三方依赖 / Third-party components](denia/THIRD_PARTY.md) 各自保留原许可。Their individual licenses apply.
