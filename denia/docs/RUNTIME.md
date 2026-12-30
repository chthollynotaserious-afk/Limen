# Denia 1.0 模块运行包

保留 `denia/` 和 `lifesim/` 两个同级目录。以下命令在 `denia/` 中执行，要求 Node.js 22.23.0 或更高版本。

1. 解压离线底座到空目录。源码装配目录若没有 `node_modules/`，先运行 `npm ci --ignore-scripts --no-audit --no-fund`。
2. 检查发行包摘要和模块清单。选择需要的模块压缩包，解压到与底座相同的根目录。模块带 `denia/src/plugins/` 或 `denia/src/addons/` 前缀，语音和绘图还可能带 `denia/scripts/` 下的辅助程序。全新安装无需覆盖已有文件。
3. `npm run plugins` 只读清单。`npm run verify` 检查依赖边界并在临时目录禁止网络、子进程后自检。`npm run offline` 在 `~/.denia-sandbox` 启用已安装的内置插件和生活模拟。可输入 `/plugins`、`/life` 和 `/exit`。
4. 在交互终端执行 `npm run workbench`，跟随终端地址进入本机管理页。该入口使用 `DENIA_WORKBENCH_HOME` 或 `~/.denia-workbench`。首次启动仅为已安装的常用本地模块生成设置，未安装插件时也可打开。需要模型时按[通道手册](CHANNELS.md)准备配置。运行中新增的模块需显式配置。
5. 普通模式运行 `npm start`。数据目录是 `DENIA_HOME` 或 `~/.denia-standalone`。在该目录的 `config.json` 中逐项启用插件。`npm run config -- /path/to/config.json` 可检查配置。`npm run serve` 需要设置端口和各自的凭证，或配置 OneBot。

### 更新和移除

添加新模块前先停机。删除模块前先结束活动接管、撤销不需要的持久投递与计划，关闭配置项并停机，再移除对应源码和该模块独有的辅助脚本。插件状态在数据目录中单独保管。插件是同进程原生代码，务必核对来源。

运行包不含完整开发测试、第三方模型、浏览器端测试环境或桌面伴随程序。请使用同版本完整源码复测或演练升级。

[插件接口与权限](PLUGINS.md) · [模型和通道](CHANNELS.md) · [档案和回退](MIGRATION.md) · [许可证](../LICENSE)
