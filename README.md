# Limen

Limen 从 Denia 1.0 独立版和同级 LifeSim 模拟器起步。这里保存经过公开化整理的源码基线。两个目录需要保持同级。Denia 的会话、记忆、插件及本机工作台使用原有入口和数据目录。

Limen starts from Denia standalone 1.0 and the adjacent LifeSim simulator. This baseline keeps both directories side by side and uses the original Denia entry points and data locations.

## 安装与离线检查 / Install and check

使用 Node.js 22.23.0 或更新版本。首次安装需要 npm 仓库或已填充的缓存。完整媒体测试需要 FFmpeg 和 ffprobe。

Use Node.js 22.23.0 or later. Installation needs registry access or a populated npm cache. Install FFmpeg and ffprobe for the full media tests.

```sh
cd denia
npm ci --ignore-scripts --no-audit --no-fund
npm run verify
npm run smoke
node scripts/check-parity.mjs
npm --prefix ../lifesim test
```

在交互终端用全新数据目录试用工作台。可以先试笔记功能。自由对话需要另接本机模型。令牌和账号配置仅保存在本机。

Try the workbench from an interactive shell with a fresh data directory. Notes work without a model. Conversation requires a local model. Keep tokens and account settings local.

```sh
DENIA_WORKBENCH_HOME="$(mktemp -d)" npm run workbench
```

详见 [Denia 使用指南 / Denia guide](denia/README.md) 和 [接入说明 / Integration notes](denia/RULES.md)。

## 来源与许可 / Credits and licensing

- [Denia](denia/LICENSE) · MIT，保留 Derpyu520 和 qq-bridge / QSH contributors 的原始署名与附注。The upstream copyright and notices are preserved in full.
- [LifeSim](lifesim/LICENSE) · LifeSim 自有代码与合成配置单独采用 MIT。LifeSim's own code and synthetic configuration carry a separate MIT grant.
- 第三方依赖各自适用原许可。Third-party packages retain their own terms. See [third-party notes](denia/THIRD_PARTY.md).
