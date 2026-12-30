# Limen

**开发预览 · 尚未发布首个快照**  /  **Development preview · No snapshot published yet**

一个本机运行的角色与对话开发预览。沿用 Svelte 的画面、初见与会消散的对话。每个角色都有独立的性情、模型设置、会话和笔记。初次进入没有人物、账号或示例记忆。

A local development preview for character conversations. Each character starts blank, with a separate persona, model connection, conversation history and notes. The Svelte interface is in Chinese.

## 当前进度 / What changed

在 LIMEN-02 集成版上合入了 [Issue #1](https://github.com/chthollynotaserious-afk/Limen/issues/1) 的修复和回归测试。首次创建角色遇到试连过期时，可以保留填写内容重新试连。连续发送前可以停止排队中的消息。重试同一笔记写入时会复用请求标识，避免重复记录。

「其人」中保存的笔记与每轮实际送给模型的内容有区别。召回最多取最近 32 条有效笔记。模型仍可能把改期后的日期说成原日期。新增测试检查错误回答不会自动写成笔记，模型能否正确回答旧日期仍待验证。详见[预览说明](docs/PREVIEW.md)。

This build integrates LIMEN-02 and the fixes and regression tests from [issue #1](https://github.com/chthollynotaserious-afk/Limen/issues/1). You can retry an expired setup without retyping the profile, stop a queued message and retry a note write without duplicating it. Recall includes up to 32 recent active notes. A model can still mistake a rescheduled date for the original. The regression test checks that a mistaken reply stays out of saved notes.

## 启动 / Quick start

推荐 Node.js 24。使用 22.x 时至少需要 22.23.0。请在本分支的仓库根目录执行，保留 `denia/` 与 `lifesim/` 的相对位置。首次安装或锁文件更新时运行前两行。

Use Node.js 24, or at least 22.23.0 on the 22.x line. Run these commands at the root of this branch. Keep `denia/` and `lifesim/` side by side. Install the locked packages once, then use the last line to build and start the preview.

```sh
npm --prefix denia ci --ignore-scripts --no-audit --no-fund
npm --prefix app ci --ignore-scripts --no-audit --no-fund
npm --prefix app run dev
```

打开终端 `LIMEN_READY` 后面的本机地址。关闭页面后用 Ctrl+C 停止服务。再次运行最后一条命令，打开新显示的地址即可回到上次角色。已构建且前端未变时，可直接用 `node denia/preview.mjs`。

Open the local URL printed after `LIMEN_READY`. Close the tab and press Ctrl+C in the terminal to stop. Run the last command again and open the newly printed URL to resume. With an up-to-date build, `node denia/preview.mjs` starts the server directly.

## 亲自验证 / Try it

1. 在「初见」点「走近」，取名，选填性情。在「试连」前，填入可信的本机服务完整地址和它实际提供的模型名。地址形如 `http://127.0.0.1:8080/v1/chat/completions`。预览不附带模型。「先跳过」只可记事，稍后在「机枢」试连并保存。
2. 点「唤 TA」，输入 `记住：` 后接自己刚想出的事实。到「翻阅 → 其人」核对正文与来源。
3. 关闭页面和服务，重新启动。点「翻阅 → 新对话」，提问时不要带上答案。模型会收到该角色的有效笔记。模型能否正确使用笔记取决于其能力。
4. 在「其人」点「不对」更正，或点「忘了吧」移除。在同一窗口 30 秒内可点「想起来」。每次都新开对话核对。再从「机枢」新建另一个角色验证隔离。

Choose a name and optional personality in **初见**. Supply the full HTTP chat-completions URL and the name of a model already running on your computer. Test the connection with **试连**. **先跳过** leaves chat unconfigured. You can still save notes and connect later from **机枢**.

Send `记住：` followed by a new fact. Check its source under **翻阅 → 其人**. Restart both the page and server, start a new conversation with **新对话**, and ask without repeating the answer. Edit or remove the note under **其人**, or undo a removal within 30 seconds in the same window. Create a second character in **机枢** to check separation.

## 数据与范围 / Scope and storage

- 默认数据根为 `~/.limen`。可把 `LIMEN_HOME` 设为仓库外独立的绝对目录。升级已有 Limen 档案前，请停机备份整个目录。对话消散仅影响显示，移除笔记会让它退出后续召回，已有聊天记录仍保留。
- The preview saves data under `~/.limen` or an absolute `LIMEN_HOME` outside the checkout. Back up existing Limen data while stopped before upgrading. Fading is visual. Removing a note excludes it from recall and leaves earlier transcripts intact.
- 生活模拟未启用，「行迹」入口隐藏。主动联系、定时静默、导入、语音、文件和手机消息未接入。LifeSim, scheduled outreach, quiet hours, imports, voice, file access and phone messaging are inactive.
- [预览接口、数据目录与验证 / API, storage and verification](docs/PREVIEW.md) · [命令行与本机工作台 / CLI and workbench](docs/SPLIT.md) · [原 Denia 入口 / Original Denia entry points](denia/README.md)

## 来源与许可 / Credits

- [Denia](denia/LICENSE) 保留 MIT 及 Derpyu520 和 qq-bridge / QSH contributors 的原署名与附注。The full upstream license and credits are retained.
- [LifeSim](lifesim/LICENSE) 自有源码和合成配置独立采用 MIT。LifeSim's own code and synthetic configuration carry a separate MIT grant.
- [界面与素材 / UI and assets](docs/ASSETS.md) · [核心第三方依赖 / Core dependencies](denia/THIRD_PARTY.md)。核心许可不覆盖界面、草稿和艺术素材。The two backgrounds and arrival film are cleared for use in this repository. No separate redistribution grant is included.
