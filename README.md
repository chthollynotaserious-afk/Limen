# Limen

这里保留 Svelte 5 桌面界面原型、命令行与本机工作台。`app/` 与 `drafts/` 是界面和早期草稿，`denia/` 与 `lifesim/` 是同级的运行时和模拟组件。请保持这两个核心目录的相对位置。

This tree brings together the Svelte 5 desktop prototype, design drafts and local runtime. Keep `denia/` and `lifesim/` side by side. Use Node.js 22.23.0 on the 22.x line or Node.js 24 or newer.

## 界面原型 / UI prototype

```sh
cd app
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run build
```

此合并点仍使用模拟数据。`npm run dev` 可以运行原型，`npm run build` 生成单文件 `dist/index.html`。
At this merge point the prototype uses mock data. Run `npm run dev` for the prototype or build the single-file page.

## 独立核心 / Standalone core

使用 Node.js 22.23.0 或更新版本，在仓库根目录运行以下命令。From the repository root, install the locked dependencies and start a blank character.

```sh
cd denia
npm ci --ignore-scripts --no-audit --no-fund
node limen.mjs --role nova
```

输入 `/remember 周末去看星星` 后用 `/memory` 查看，再用 `/exit` 退出。交互终端中也可用 `npm run limen -- --workbench --role nova` 打开本机工作台，输入终端提供的临时管理令牌。自由对话需本机模型。

Use `/remember` to save a note, `/memory` to read it and `/exit` to stop. The local workbench opens the same character. Keep the one-time admin token private. Conversation requires a local model.

[核心运行方式及检查 / Core runtime and checks](docs/SPLIT.md) · [Denia 原入口 / Denia entry points](denia/README.md)

## 来源与许可 / Credits and licensing

- [Denia 1.0 独立版](denia/LICENSE) · MIT。完整保留 Derpyu520 和 qq-bridge / QSH contributors 的署名及历史附注。The full upstream copyright and notices are retained.
- [LifeSim](lifesim/LICENSE) · 自有源码和合成配置单独采用 MIT。Its own code and synthetic configuration carry a separate MIT grant.
- [第三方依赖 / Third-party components](denia/THIRD_PARTY.md) 各自保留原许可。Individual licenses apply.
- Svelte 界面、草稿与图像、影片未取得上述核心许可的通用授权。项目方允许此仓沿用两张背景图和一段到来影片，未另授权单独分发。The core licenses do not grant rights to the UI, drafts or artwork. The two backgrounds and arrival film are cleared for use in this repository only. No separate redistribution grant is included.
- 界面引用的 IM Fell English、IM Fell English SC、Ma Shan Zheng 和 Noto Serif SC 由 Fontsource 包提供，适用 SIL OFL 1.1。For the fonts, retain the copyright and OFL terms in each installed Fontsource package.
