# 本机应用伴随程序

可选配套程序。Denia 的文本、DOCX 操作不依赖这个目录。只有需要控制专用窗口时才单独安装。默认只管理自己启动的 Chromium 临时上下文。可选 Windows 适配另需本机配置和逐步授权。

## 安装和验证

在本目录的 Node.js 22 环境下执行

```sh
npm ci --ignore-scripts
./node_modules/.bin/playwright-core install chromium
npm test
```

浏览器的系统库由本机提供。验证使用新目录，依次执行任务授权、打开、观察、控件输入、鼠标与键盘、点击、截图、保存、重启、读取文稿及拒绝重复动作。验证不需要账号、外部站点、图形桌面或正在运行的 Denia 实例。

## 使用

1. 准备仅本人可访问的独立数据目录，将绝对路径设为 `DENIA_DESKTOP_HOME`。不要在不同主人之间共用此目录。将独立随机令牌通过 `DENIA_SERVICE_DESKTOP` 仅提供给本程序和 Denia，至少 32 个可打印 ASCII 字符。不要写进配置。
2. 目录里可以放 `config.json`，例如 `{"port":0,"headless":true,"pages":[]}`。在有图形桌面的本机可设置 `headless` 为 `false`。启动 `npm start`，从就绪行取得回环地址。接入固定配置时也可以选用本机未被占用的固定端口。
3. 配置 Denia 的 `pluginCommands` 为 `true`。把下例中的端口替换为实际值，在 `plugins` 中启用模块。

```json
{
  "desktop": {
    "enabled": true,
    "features": ["read", "write", "word", "apps", "gui"],
    "applications": ["editor"],
    "gateway": {
      "endpoint": "http://127.0.0.1:26901/action",
      "tokenEnv": "DENIA_SERVICE_DESKTOP",
      "timeoutMs": 30000
    }
  }
}
```

在工作台的桌面任务页申请并授权 `apps,gui`，随后使用 `/pc open_app editor`、`/pc ui_type editor body 文字`、`/pc ui_click editor save`。每一步都要在两分钟内单独确认。保存会返回副本编号，供 `/pc open_doc editor 编号` 重新打开。`/pc ui_snapshot editor` 读取当前控件，`/pc screenshot editor` 可在工作台预览。窗口大小为 1024 × 660。可用的控件是 `title`、`body`、`blank` 和 `save`。本机副本上限为 200，保留在此目录中的 SQLite，须单独管理。结束任务收回 Denia 的操作权限，窗口会在切换任务、程序退出或五分钟无操作后关闭。

`reader` 是可选的静态网页阅读窗口。必须同时在本程序的 `pages` 写入完整、规范的 HTTPS 地址，并在 Denia 的 `desktop.applications` 和 `desktop.sites` 授权应用及主机名。只准直接访问指定页面，禁止脚本、重定向、子资源、弹窗和下载。启用此模式需要系统支持 Chromium 沙箱。不给它提供私有网址、凭据或个人浏览器档案。

## 观察应用

在 Denia 中设置 `background: true` 和 `plugins.desktop.watch: true`，在进行中的授权任务内确认 `/pc watch_app editor`。每个窗口至少间隔一分钟查询一次。查询只读，不重复执行先前操作。停止、关闭或无法核对时，提醒会写入工作台。暂停、过期、结束任务后停止观察。观察会使配套浏览器窗口保持活跃。

## Windows 启动器和 MAA 实验性支持

需要交互式 Windows 桌面、独立安装的 Python 3、pywinauto 和 psutil。运行在普通用户会话中。预先核对应用来源和 MAA 任务预设，关闭已有同名实例。本版只支持使用 Windows UI Automation 公开指定按钮的程序。原生窗口、游戏和更新操作尚未实机验证。`python -I -B driver-check.py` 在模拟窗口上验证进程绑定和控件检查。

在伴随程序的本机配置中可另设以下字段。路径和散列必须由本机管理员逐一核对并填写。可用 PowerShell 的 `Get-FileHash -Algorithm SHA256` 取得文件摘要，填入小写十六进制字符串。

```json
{
  "windows": {
    "python": "C:\\Example\\python.exe",
    "arknights": {"path": "C:\\Games\\Launcher.exe", "sha256": "替换为启动器的64位摘要"},
    "maa": {"path": "C:\\Tools\\MAA.exe", "sha256": "替换为MAA的64位摘要"},
    "allowUpdates": false
  }
}
```

Denia 的 `plugins.desktop` 还需同时设置 `applications: ["arknights","maa"]`、`daily: true`、`features: ["apps"]`。将 `gateway.timeoutMs` 设为 60000。授权后只打开启动器可使用 `/pc open_app arknights`。要执行已选任务，另行确认 `/pc arknights_daily arknights`，每个任务至多调用一次。没有收到回执时，应先检查实际窗口状态。结束任务不会强制停止已启动的应用。

程序按文件路径、摘要、PID 和进程创建时间核对身份。它只接受固定操作，按可见控件名称调用启动游戏、关闭公告和 Link Start，在观察到运行状态后返回。默认遇到更新提示即停，只有本机显式授权 `allowUpdates` 后才可调用指定的更新按钮。文件变更会使原摘要失效。按钮不唯一、进程变化、权限不足或界面不受支持时需要本机处理。不会自动登录、修改任务预设、代替用户处理付费确认或强制结束进程。需在原任务关闭空闲的助手时，另行确认 `/pc close_app maa`。

## 个人桌宠窗口

在 Windows 伴随程序的 `windows` 中，可只设 `python` 和 `pet`。`pet` 与上述应用条目一样，仅接受 `path`、`sha256`。可与成对的启动器和 MAA 共用，三项路径必须不同。只选择自己信任的现有桌宠程序。另在 Denia 的 `applications` 列出 `pet`，授权 `apps` 任务后，使用 `/pc open_app pet`、`/pc watch_app pet` 和 `/pc close_app pet` 申请步骤。关闭只适用于本任务启动的单窗口进程。`/pc unwatch_app pet` 停止之后的状态查询。不会强制结束进程或向桌宠传入控制参数。

## 目标电脑的电源请求

此功能默认关闭，仅适用于本人在场的 Windows 交互终端。**真正同意后，Windows 可能立即关机或重启。请先保存所有工作。** 无人值守的电脑请保持关闭。普通 `apps`、`gui` 权限均无法发起这类操作。

1. 确实需要此功能时，在目标 Windows 电脑的伴随程序本地配置中单独加入 `"allowLocalPower":true`。要求标准输入和提示输出均连接本机交互终端。不要重定向终端输入。此选项与 `windows` 的应用列表相互独立。
2. 在 Denia 的 `plugins.desktop.features` 另行允许 `power`。使用上文带凭据的回环 `gateway`。建议将 `gateway.timeoutMs` 设为 60000，并预留至少两分钟的任务有效期。电源权限只能独立申请，不能与文件或界面操作混用。
3. 在工作台申请只含电源权限的任务，或用 `/pc begin power 本机确认` 和 `/pc grant <任务号>`。一次任务只允许一条电源请求。`/pc power restart` 请求重启，`/pc power shutdown` 请求关机。两分钟内还需单独 `/pc confirm <步骤码>`，之后开始 60 秒倒计时。期间使用 `/pc cancel` 可撤销。暂停、过期或关闭任务会撤销未送达的请求，重启不会恢复倒计时。
4. 倒计时结束只会向经授权的伴随程序请求本机确认。目标电脑的人核对提示后可按回车拒绝。真正同意时须在目标电脑的终端输入本次随机短语，短语只在该终端出现。有效期至多 45 秒，还受任务和网关时限限制。超时、拒绝、连接中断或输入不符时不会继续。伴随程序没有强制关闭应用选项。操作一旦交给系统，就不能保证撤销。`accepted` 表示已受理，`unknown` 需在本机核对，均不会自动重发。

完整验收使用模拟终端和模拟设备，覆盖真实 60 秒等待、重复提交、取消、过期、断连、接受与拒绝。未执行实际电源操作，也未在真实 Windows 电脑验证。
