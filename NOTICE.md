# NOTICE

## 关于数据删除

`dsh-session-organizer` 的「会话清理」会**永久删除**所选会话的数据。面板默认提供备份选项，但如果不勾选备份，删除后没有回收站，也没有撤销。首次打开面板会强制显示使用说明，必须确认「我已了解删除不可逆」后才能继续。

删除前请确认：

1. **当前正在查看的会话不可删除。** 列表会锁定，服务端 `/preview` 与 `/delete` 也会二次拒绝。
2. **DSH 会在删除时退出并自动重启。** DSH 在内存中持有 `workspace.json`，运行中直接改文件会被下一次界面操作写回，因此需要离线 helper 在 DSH 完全退出后执行删除。
3. **同一 profile 不要同时打开多个 DSH 主进程。** 插件会检测并阻止，但手动改文件时仍需注意。
4. **整夹清理是保守的。** 只有工作区文件夹只属于所选会话、且顶层每个条目都正好是已登记会话文件夹/旧壳时才允许；只要混有未归属内容就只清理会话专属文件夹，未归属内容原样保留。
5. **不处理的范围。** 本插件不修改 `billion-context` 索引、`cost-meter` 账本和 bridge 日志；这些不是本插件的数据范围。如果以后 DSH 或其他插件改变了存储位置，清理范围以 `ps/dsh-session-cleanup.ps1` 中实际列出的路径为准。

## 借鉴与采用说明

本项目在设计和实现时参考了以下开源 DSH 插件，并按照各自协议保留署名。除明确注明“基于/改写”的部分外，其余为产品交互、README 结构与安全思路的参考，未直接复制源码。

| 作者 / 仓库 | 协议 | 借鉴/采用内容 |
|---|---|---|
| [kkkkk-tubu/dsh-deep-purge](https://github.com/kkkkk-tubu/dsh-deep-purge)（Copyright (c) 2026 kkkkk-tubu） | MIT | 本项目的离线清理 helper `ps/dsh-session-cleanup.ps1` 的计划任务调度、DSH 优雅退出→离线删除→自动重启流程、备份/回滚目录结构和 `DELETE` 强确认、首次使用引导、常驻风险提示条等设计，基于其公开思路与脚本框架改写，并扩展了会话专属文件夹、`.registry.json`、子代理归组、全量内容预览、保守整夹清理、会话搜索缓存清理等能力。原项目 MIT 版权声明已保留在 [LICENSE](LICENSE) 中。 |
| [DDDMUC/dsh-delete-session](https://github.com/DDDMUC/dsh-delete-session)（Copyright (c) 2026 DDDMUC） | MIT | 多选批量删除、子会话一并处理、当前/占用会话保护、删除确认与产出文件处理等交互和安全设计参考；未直接复制源码。 |
| [hkkz9522/dsh-session-manager](https://github.com/hkkz9522/dsh-session-manager)（Copyright (c) 2026 dsh-session-manager contributors） | MIT | 会话管理、删除安全校验、安装说明和公开 README 的组织结构参考；未直接复制源码。 |
| [dream12347/dsh-session-manager](https://github.com/dream12347/dsh-session-manager)（Copyright (c) 2026 dsh-session-manager contributors） | MIT | 项目首页、功能分层、安装与兼容性章节的写法参考；未直接复制源码。 |
| [kingcharleslzy-ai/dsh-purge](https://github.com/kingcharleslzy-ai/dsh-purge)（原项目作者：小杨 / YuJunZhiXue） | MIT | 社区项目的 `NOTICE.md` / 贡献者署名方式与开源说明参考；未复制源码。 |

如果认为本项目的某处实现与你的项目过于接近，欢迎通过 Issue 联系补充或调整署名。

## 第三方组件与宿主

本插件不打包第三方代码。客户端脚本通过 DSH 的静态模块表使用宿主的 React 与 `ui-primitives`，并只通过 DSH 公开的插件插槽、本地 HTTP 服务和 profile bundle 机制工作。

本项目是采用 DeepSeek Harness（DSH）插件机制的独立非官方插件，不打包或重新分发 DeepSeek Harness 本体。DeepSeek Harness（DSH）本身不随本仓库分发，也不在本项目 MIT 许可证覆盖范围内；其使用受 DSH 自身条款约束。本项目不代表 DSH 官方立场。

## 开发说明

本插件在开发与调试过程中**采用 DeepSeek 模型辅助完成**：需求拆解、代码编写、问题排查、测试与文档整理均由 DeepSeek 模型协助完成。

## 商标

“DeepSeek”“DeepSeek Harness”“DSH”仅用于说明兼容性，不主张任何商标权利。
