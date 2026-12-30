# 迁移、恢复与定时任务

所有步骤都可以在独立目录中执行。本次验证仅用合成资料和离线源码，未切换线上版本。每个数据目录同一时间只开一个写入实例。使用受信任的私有目录保管快照和备份，源码压缩包中不应包含个人档案。

## 从独立版 0.5 升级

1. 使用已停止写入的副本。保存 0.5 的源码、依赖、完整数据目录和相配的配置，包含仍存在的 SQLite 辅助文件。另复制一份给 1.0。不要在唯一原件上试升级。使用人工接管时先结清会话。
2. 检查副本里的 `config.json`。先用新的私有目录验证 1.0 的基础启动。需要读旧数据时将普通模式的 `DENIA_HOME` 指向升级副本。不要让工作台首次初始化覆盖其他实例的配置。对有身份绑定的档案，保持原有身份，避免将另一账号映射成主人。
3. 核对 `plugins.<id>` 的显式配置。`manifest.mjs` 已停止使用。自定义插件需将清单提取为静态 JSON，保留 `index.mjs` 工厂。取消 `allowLocal8013`，本地整理改用 `useRouter:true` 加已配置的模型，或明确给出 `modelBaseUrl`。后台、账号、投递和安装权限逐项核对。初次试运行保持外部连接关闭。
4. 全量源码中可运行 `node scripts/check-upgrade.mjs /trusted/0.5/denia`。它会执行指定的 0.5 源码，使用独立临时目录和模拟模型。先由 0.5 建库，验证 1.0 能读取笔记和主人历史，重复事件不重放，回执不明和访客消息不会混入主人提示。再由 0.5 打开未被升级的副本验证回退。
5. `npm run config -- /path/to/copy/config.json` 做离线检查。用普通入口启动后验证 `/session list`、`/memory`、`/recall 关键词`、`/plugins`。旧的未分组对话进入 `main` 会话。有模型时再验证正常对话、停机、重启。重新启用外部通道前先核对账号、目标和仍有效的任务。
6. 回退时正常结束 1.0，另存新增资料。用 0.5 源码和未升级的 0.5 备份恢复。源码反向补丁无法撤销数据库变更，也不会撤回通道已经受理的消息。

## 导入旧角色和生活档案

这是可选路径。新用户可以直接使用 `evolution:true` 建立独立的长期记忆与情绪状态。`life:true` 开启生活模拟。原版档案需从操作者提供的离线副本生成快照。

以下接口在 `denia/scripts/migration.mjs` 导出。所有参数使用已解析的绝对路径。输入目录应已存在，目标必须是新路径，不得位于输入树下。请先在私有父目录中准备好足够磁盘空间。

| 接口 | 作用 |
| --- | --- |
| `await capture({character,state,life,diary,dreams,identity}, snapshot, owner)` | 从角色、状态、生活 SQLite 文件、日记、梦境和可选外观档案文件提取允许的材料。省略没有的 `identity` 属性。主人标识为 5 至 16 位数字 |
| `verify(snapshot)` | 核对文件集、摘要、表行数、数据库完整性和外键。摘要只能检测变化，仍需确认来源 |
| `prepare(snapshot, newHome)` | 复制不可变档案至 `continuity/` 并创建工作库、日记等可写副本，返回档案目录 |
| `restore(profile, newFolder)` | 把原档案恢复到另一个新的逻辑目录树并逐文件核对。不会覆盖其他位置 |

`character/persona.md`、`character/memory/memory-card.json`、`state/memory-v2.sqlite`、`state/dhma-events.sqlite` 与生活库为必需材料。每个数据库独立固定读事务，使用 SQLite 备份合并 WAL。不同服务间无法保证同一时刻快照。若源文件发生变化或验证失败，保留原件并从新目录重做。不能把原档案直接链接为工作库。

### 保持脱离账号运行

在 `prepare` 创建的目录中单独放入 `config.json`。下列标识须替换为与原档匹配的机器人和主人标识。使用 `npm start`，或按需加入管理端口后使用 `npm run serve`。`ownerBinding` 只选择已有的主人命名空间，不建立 OneBot 连接。

~~~json
{
  "continuity": true,
  "ownerBinding": { "self": "20002", "owner": "10001" },
  "life": true,
  "evolution": true,
  "background": false,
  "pluginCommands": true,
  "plugins": {
    "diary-dream": { "enabled": true, "manual": true }
  }
}
~~~

- `ownerBinding` 与 `onebot` 互斥，迁移档案不另设 `persona`。档案有机器人标识时也核对机器人。`/profile` 与 `/recall` 读取主人范围，群资料和外部平台原始队列不会整体注入聊天。
- 关闭 `evolution` 时以冻结的生活库和情绪快照读取，保持 `background:false`。开启后在工作副本上持续演化，允许组合插件命令和独立的后台授权。`/forget` 会清除相应的本地工作记忆、使相关提案失效并关闭旧档召回，原档案和独立备份仍然存在。
- 完整源码中可运行 `node scripts/rehearse.mjs /private/snapshot`，标准输入通过私有管道提供只有 `owner` 和 `self` 的 JSON 后结束。脚本创建临时工作副本，禁止网络，验证 13 个内置插件、去重、纠正、断开账号、重启双库召回、生活时钟推进 90 分钟、同一时刻重放、影子评审、夜间任务和档案恢复。只输出阶段与数量，正常结束自动清理。若需从零生成合成样本，请运行 `node --test tests/rehearse.test.mjs`。

## 生活、主动联系与夜间任务

- `publicOutdoors:true` 配合 `evolution:true` 启用公开场景。`world.allowChanges:true` 允许主人更改模拟生活。商店、旅行、储蓄和账本均使用虚拟资金。生活事实读取另受 `DENIA_LIFESIM_WORLD_AUTHORITY=1` 与 `DENIA_LIFESIM_FACT_MEMORY=shadow` 或 `live` 控制。`live` 只提供带事件证据的已完成活动。
- `routines` 是独立演化调度，需 `evolution:true`。配置其中的任务会启动分钟检查，和普通插件的 `background` 开关分开。需要生成内容时配置本机模型。示例 `"routines":{"social":true,"ownerDelivery":false,"diary":true,"dream":true}`。日记和梦境要启用 `diary-dream`。停用提供任务的插件会取消相应工作。
- `social` 在伦敦时间 14 时到 19 时前检查，每天最多认领一次。默认只生成私人草稿。要主动投给主人，还需 `ownerDelivery:true`、可用通道和主人本次运行执行的 `/outreach on`。`/outreach off` 立即撤销。睡眠、忙碌、新消息和情绪否决都可能阻止投递。`/routines` 查看状态。好友与群聊问候、已批准的定时发件计划分别由其插件管理。
- 日记、梦境和候选审核按本机日程及睡眠线索运行。`/entry schedule` 查看计划，`/dream list` 查看私人候选。候选需要审核，不会自动发布。手动任务和定时任务共用去重记录。异常中断后先核对已有条目、回执和任务状态。
- `routines.shadow:true` 另需 `shadowModel` 或相应路由。影子评审不替换主回复，不写主情绪。`state/emotion-a-shadow.off` 可停用它。每日上限 24 次。草稿、影子日志和梦境按私人资料保管。

### 数据位置

普通模式、离线沙盒和工作台使用各自的数据根目录。记忆库、封存规则、日记、生活状态和绘图用量默认都随当前档案定位。独立版忽略旧的 `DENIA_MEMORY_DB`、`DENIA_STATE_DIR`、`DENIA_SEALED_FILE`、`DENIA_VISION_USAGE_FILE` 和 `DENIA_LOCAL_WORKER_URL`。导入请使用副本。绘图、训练等带独立路径配置的可选插件需要逐项核查路径。
