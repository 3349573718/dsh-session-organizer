# dsh-session-organizer

> 面向 **DeepSeek Harness（DSH）** 的会话工作区归档与彻底删除插件：让每个 DeepSeek Harness 会话拥有自己的专属文件夹；删除会话时，把会话、子代理和文件一起清干净。
>
> **开发说明：本插件在开发与调试过程中采用 DeepSeek 模型辅助完成（代码编写、问题排查与文档整理均由 DeepSeek 模型协助）。**

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-plugin-1082ff)](https://github.com/deepseek-ai/deepseek-harness)
[![Windows](https://img.shields.io/badge/platform-Windows-lightgrey)](https://github.com/3349573718/dsh-session-organizer)
[![GitHub](https://img.shields.io/badge/GitHub-dsh--session--organizer-blue)](https://github.com/3349573718/dsh-session-organizer)

DeepSeek Harness（DSH）自带的「归档」只是把会话从侧边栏藏起来，并不会删除会话记录、投影缓存、工作区登记和散落在工作区里的文件。时间一长，就会出现「会话已经删了，磁盘上还留着一堆东西」和「产物散落在工作区，不知道属于哪个会话」的问题。

`dsh-session-organizer` 用两条线解决它：

1. **事前隔离**：按「归档根目录 → 工作区文件夹 → 会话专属文件夹」组织产物，并向模型注入写入规则，尽量让本会话产生的文件都留在自己的文件夹里。
2. **事后清理**：在 DSH 侧栏打开「会话清理」，全量预览一个会话（或一批主会话及其子代理）在磁盘上的所有内容，可选备份、输入 `DELETE` 确认，然后自动退出 DSH、离线删除、复核并重启。

---

## 目录结构

```
E:\DSH-工作区\                          ← 归档根目录（可用环境变量覆盖）
├── _index.md                           ← 全局索引
├── _trash\                             ← 旧事件回收站
├── .registry.json                      ← 会话与文件夹归属登记
├── DSH\                                ← 工作区文件夹（对应 E:\DSH）
│   └── 20261224-181707_标题_d039dcfd\   ← 会话专属文件夹
│       ├── _session.md                 ← 本会话清单与跨会话引用
│       └── ...
└── 碧蓝航线配队出装\                     ← 另一个工作区文件夹
    └── ...
```

默认归档根目录是 `E:\DSH-工作区`，可以用 `DSH_SESSION_ORGANIZER_ROOT` 覆盖。每个顶层普通会话自动创建专属文件夹；子代理（`subagent`）和侧边对话（`side`）不单独建夹，在清理面板中归入父会话统一处理。

## 功能特性

### 会话归档与软约束

- **自动建夹**：会话创建时在对应工作区文件夹下建专属文件夹，并生成 `_session.md`。
- **标题跟进**：标题生成或重命名后，把标题补进文件夹名（`<时间>_<标题>_<短ID>`，只改一次）。
- **全局索引**：自动维护根目录 `_index.md`。
- **写入规则注入**：提示本会话产物写入自己的文件夹；跨会话/跨工作区引用只记路径，不复制文件。
- **旧删除事件兜底**：DSH 原生删除事件只把文件夹移到 `_trash\`，不物理删除；彻底删除走下面的清理面板。

### 会话清理与彻底删除

- **左侧「会话清理」面板**，以及会话右键「彻底删除会话…」。
- **主会话 + 子代理归组**：按 `parentSession` 把子代理折叠进主会话行，行内显示「含 N 个子代理」；不单独占行，也不会漏删。
- **多选批量**：可勾选多个主会话，支持搜索、全选当前、清空；顶部显示已选数量、子代理数与合计大小。
- **全量只读预览**：预览不只是文件名列表。左侧显示该会话真实所在的工作区文件夹和专属子文件夹，可「在资源管理器中打开」或「查看文件夹全部内容」；逐文件可看文本、Markdown、JSON、图片；`.jsonl.zstd` 会话存档会自动逐帧解压成可读对话。只读，不修改任何文件。
- **可选备份**：默认勾选；整批生成一份 manifest v3 备份，主会话与子代理一起备份，回滚时可整批或勾选其中几个恢复。
- **`DELETE` 强确认**：必须在输入框键入纯英文大写 `DELETE`，才解锁最终删除按钮。
- **离线清理**：确认后自动优雅退出 DSH，由计划任务拉起离线 helper 删除，逐个复核残留，再自动重启 DSH。
- **备份与回滚**：面板列出历史备份，勾选后回滚；回滚前先退出 DSH，只写回备份内容，不删除删除之后新产生的会话，也不覆盖其他会话的新改动。
- **保守整夹清理**：只有工作区文件夹只属于所选会话、且这一层每个顶层条目都正好是已登记的专属文件夹/旧壳时才允许清理整个工作区文件夹；混有任何未归属/未登记内容就禁用，只清专属文件夹和 DSH 数据。
- **结果透明**：`warnings` / `partial` 会显示为「部分完成」，不会跳过内容却报成功；结果包含每个会话的错误、警告和剩余项。

## 彻底删除会清掉什么

一个会话在磁盘上不只有一份记录。本插件清理以下位置：

| # | 位置 | 说明 |
|---|---|---|
| 1 | `E:\DSH-工作区\<工作区>\<会话专属文件夹>\` | 会话产物文件夹（含登记过的别名旧壳） |
| 2 | `~/.dsh/sessions/<slug>/<session-id>/` | DSH 会话存档（含子代理会话目录） |
| 3 | `~/.dsh/storages/session_projcache/sessions/<session-id>.json` | 标题/投影缓存 |
| 4 | `~/.dsh/storages/workspace.json` | 侧栏工作区登记：`sessionIds`、`archivedSessionIds`、`pinnedSessionIds` |
| 5 | `E:\DSH-工作区\.registry.json` | 本插件的会话/文件夹归属登记 |
| 6 | `~/.dsh/cache/session-search/` | 会话搜索缓存（sqlite，下次启动自动重建） |
| 可选 | `E:\DSH-工作区\<独占的工作区文件夹>\` | 仅当整夹白名单校验通过时，连同整个工作区文件夹一起清理 |

> 注意：`billion-context` 索引、`cost-meter` 账本和 bridge 日志**不在本插件的清理范围内**。它们属于 DSH 或其他扩展组件的存储；如你使用了这些扩展，请另行清理或使用专门插件。

## 安装

### 桌面端（推荐）

本插件通过 DSH 桌面 profile 的 bundle 机制加载：

1. 将本仓库放到本地目录，例如 `E:\DSH\dsh-session-organizer`；
2. 在 `%USERPROFILE%\.dsh\profiles\desktop\package.json` 的 `dependencies` 中加入：
   `"dsh-session-organizer": "link:E:/DSH/dsh-session-organizer"`
3. 在 `dsh.profile.bundles` 数组中加入 `"dsh-session-organizer"`；
4. 在 profile 目录执行 `pnpm install`（或确认 `node_modules` 下已链接到本地插件目录）；
5. 重启 DSH，侧栏出现「会话清理」入口。

### Web / CLI profile

如果使用的 DSH 版本支持 GitHub 安装源，可执行：

```powershell
dsh plugin --profile web add github:3349573718/dsh-session-organizer
```

然后重启 DSH。桌面端 profile 由官方 Desktop 客户端管理，优先使用上面的本地路径方式或客户端插件入口。

## 使用

1. 点击左侧「会话清理」，或右键任意会话 →「彻底删除会话…」。
2. 勾选要删除的主会话。当前正在查看的会话会标记「当前会话 · 不可删除」，不可勾选；子代理自动随父会话处理。
3. 点击「预览删除」。检查工作区文件夹、专属文件夹、DSH 存档、标题缓存、子代理明细以及可选的「同时清理整个工作区文件夹」。
4. 按需查看具体内容：打开文件夹、查看文件夹全部内容、逐文件预览文本/图片/解码后的会话对话。
5. 确认备份选项。默认勾选备份；如果工作区满足整夹白名单，还可勾选整夹清理。
6. 在确认区输入大写 `DELETE`，点击确认删除。DSH 会在几秒内退出，离线 helper 完成删除与复核后自动重启 DSH。完成后在面板顶部查看结果。
7. 如需恢复：打开「备份与回滚」，选择备份或其中的单个会话，点击回滚。

### 备份位置

备份保存在：

```
%USERPROFILE%\.dsh\session-delete-backup-<时间>\
```

其中 `manifest.json` 记录每个会话的专属文件夹、工作区归属路径、会话存档、标题缓存、工作区登记与归档/置顶状态，以及可选的工作区文件夹整夹快照。

### 回滚

面板「备份与回滚」会自动退出 DSH 后恢复；也可以在 DSH 完全退出后手动执行：

```powershell
powershell -ExecutionPolicy Bypass -File "<插件目录>\ps\dsh-session-cleanup.ps1" -Rollback "<备份目录>" -Json
```

回滚是合并式恢复：只写回备份内容，不会删除删除之后新建的会话，也不会覆盖其他会话的新改动。

### 离线 helper 命令

面板是离线 helper 的前端，也可以直接调用脚本。执行删除前请退出 DSH，或加上 `-AutoRestart` 让 helper 代你优雅退出并在结束后重启：

```powershell
$ps1 = "<插件目录>\ps\dsh-session-cleanup.ps1"

# 批量离线删除（先备份；可选整夹清理；完成后自动重启）
powershell -ExecutionPolicy Bypass -File $ps1 -SessionIds "session-aaaa,session-bbbb" -Execute -Backup -CleanWorkspaceFolder -AutoRestart -Json

# 回滚
powershell -ExecutionPolicy Bypass -File $ps1 -Rollback "<备份目录>" -Json
```

常用参数：

| 参数 | 说明 |
|---|---|
| `-SessionIds <ids>` | 逗号分隔的主会话 ID 列表（配合 `-Execute` 使用） |
| `-Execute` | 真正执行删除；不带时是只读检查 |
| `-Backup` | 删除前生成备份 |
| `-CleanWorkspaceFolder` | 在满足独占白名单时整夹清理工作区文件夹 |
| `-Rollback <dir>` | 从备份目录回滚 |
| `-AutoRestart` | 优雅退出 DSH，结束后自动重启 |
| `-SkipRestart` | 结束后不重启 DSH |
| `-Json` | 以 JSON 输出结果 |

## 安全机制

- **当前会话锁定**：列表禁用当前会话，服务端 `/preview` 与 `/delete` 二次拒绝，不能通过构造请求绕过。
- **首次使用强制说明**：首次打开面板弹出使用说明，勾选「我已了解删除不可逆」前不能关闭；顶部常驻不可关闭的风险提示条。
- **多进程保护**：检测到多个 DSH 主进程同时运行时拒绝预览和删除，避免 `workspace.json` 内存副本互相覆盖。
- **服务端二次校验**：预览与删除都在服务端再次校验会话 ID、路径归属和整夹清理白名单；helper 还会独立复核顶层条目，拒绝越界整夹清理。
- **只读预览**：所有文件预览接口不会修改任何文件，服务端限制路径必须属于该会话工作区/专属文件夹/DSH 数据。
- **找不到的路径只警告不误删**：归档根目录外的文件夹只提示，不删除、不复制进备份。

## 已知限制

- **仅支持 Windows**：依赖 PowerShell 5.1+、Windows 计划任务、Win32 窗口消息来优雅退出 DSH。
- **DSH 会退出并重启**：删除过程中界面会短暂断开，这是为了保证 `workspace.json` 不被运行中的进程写回。
- **当前会话不能删除**：请先切换到其他会话。
- **不要同时开两个 DSH 窗口操作同一 profile**；插件会检测并阻止，但手动改文件时仍需注意。
- **不处理** `billion-context`、`cost-meter`、bridge 日志，也不清理非本插件登记的工作区外文件。
- **整夹清理不是默认行为**：必须满足独占白名单；有未登记/未归属内容时会自动退回为只清理会话专属文件夹。
- **备份是可选项**：取消勾选备份后删除不可恢复，请先确认预览内容。

## 兼容性

- 面向 Windows 桌面版 DSH，使用当前 profile bundle 加载方式。
- 已在真实 DSH 桌面端上验证：真实会话与真实小项目走通「预览 → 勾选备份与整夹清理 → 输入 `DELETE` → 自动退出 → 离线清理 → 自动重启 → 回滚恢复 → 取消备份再次删除」全链路，并确认删除后无残留、回滚可恢复文件与会话存档。

## 开发与检查

- `lib/index.js`：Host 端 ESM 插件（归档逻辑、清理 API、路径校验）。
- `lib/api.js`：清理预览/删除/备份/回滚的服务端实现。
- `lib/client.js`：客户端 UI（无构建依赖，手写 ModuleLoader 包格式；React 与 `ui-primitives` 取自 DSH 的静态模块表）。
- `ps/dsh-session-cleanup.ps1`：离线删除/回滚 helper（UTF-8 BOM，PowerShell 5.1 兼容）。

提交修改前可做语法检查：

```powershell
node --check lib/index.js
node --check lib/api.js
node --check lib/client.js
powershell -NoProfile -Command "[void][System.Management.Automation.Language.Parser]::ParseFile('ps\dsh-session-cleanup.ps1',[ref]$null,[ref]$null)"
```

## 致谢与借鉴

本项目参考了以下作者的开源 DSH 插件，详细说明与协议见 [NOTICE.md](NOTICE.md)：

| 作者 / 插件 | 开源协议 | 借鉴或采用内容 |
|---|---|---|
| [kkkkk-tubu/dsh-deep-purge](https://github.com/kkkkk-tubu/dsh-deep-purge) | MIT | 离线清理 helper 的调度、退出→删除→重启流程、备份/回滚结构、首次引导、常驻提示与 `DELETE` 强确认思路；本项目 helper 基于其脚本框架改写并扩展 |
| [DDDMUC/dsh-delete-session](https://github.com/DDDMUC/dsh-delete-session) | MIT | 多选批量删除、子会话一并处理、当前/占用会话保护、风险确认与产出文件处理等交互参考 |
| [hkkz9522/dsh-session-manager](https://github.com/hkkz9522/dsh-session-manager) | MIT | 会话管理、删除安全校验与 README 组织结构参考 |
| [dream12347/dsh-session-manager](https://github.com/dream12347/dsh-session-manager) | MIT | 项目首页、功能分层、安装与兼容性章节写法参考 |
| [kingcharleslzy-ai/dsh-purge](https://github.com/kingcharleslzy-ai/dsh-purge)（原作者：小杨 / YuJunZhiXue） | MIT | 社区插件 `NOTICE.md` 与署名方式参考 |

DeepSeek Harness 本身不随本仓库分发。本项目是独立非官方插件，不代表 DSH 官方立场。

## 开源协议

[MIT](LICENSE)。保留上游 `dsh-deep-purge` 的 MIT 版权声明，详见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。
