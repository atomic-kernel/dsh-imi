# 研究文档

> 这些是 DSH / dsh-tui 的行为研究，不是 dsh-imi 的需求或设计。
> 最终需求见 [requirements](../requirements/README.md)，最终设计见 [design](../design/README.md)。

基线版本：DSH 0.2.2-rc.5；dsh-tui 0.20.2。各文中的行号对应基线。

**2026-12-15 复核：以下全部研究对 DSH 0.3.0-rc.2 / dsh-tui 0.21.3 也适用**（行为结论全部成立；相对基线唯一的实质变化是
`agent/request` 不再是自动压缩入口，见 [压缩、inbox 通知与错误事件](dsh-compaction-events.md) §6）。
两版的差异只是文件搬家与行号漂移，各文末尾的「版本差异」只列有变动的引用，正文不重写。两处布局变化：

- **DSH 0.3.0-rc.2**：`@deepseek-ai/dsh-session` 不再是插件，`Session.append` / `commit` 实现迁到 `dsh-session-store/src/index.ts`
  （`dsh-session/src/index.ts` 只剩接口）；`dsh-tools/src/executor.ts` 与 `dsh-tools/lib/types/batch.js` 已删（`execute` 搬到
  `dsh-tools/src/index.ts`，batch 逻辑在 `dsh-tools/src/batch.ts`）；`dsh-tool-fs` / `dsh-tool-fs-search` / `dsh-subagent` /
  `dsh-llm-deepseek` / `dsh-llm-pi-ai` 的源码按模块拆分，引用改指 `src/` 下对应文件。
- **dsh-tui 0.21.x**：JS 实现从 `lib/types/*.js` 打包为 `lib/bundle/`，`lib/types/` 只剩 `.d.ts`。chunk 文件名是 hash，每个版本都会变；
  0.21.3 的落点见下表。

### dsh-tui 0.21.3 bundle 定位表（`TUI/lib/bundle/`）

| 0.20.2 `lib/types/…` | 0.21.3 |
|---|---|
| `channel/projection.js`、`dsh-adapter/backend/session.js` / `translate.js` / `binding-feed.js`、`dsh-adapter/channel/input-actions.js` / `input-delivery.js` / `core/session-switch.js` / `core/binding.js` / `projection-helpers.js`、`dsh-adapter/fresh-agent.js`、`dsh-adapter/present-tool.js`、`channel/questions.js` | `chunks/chunk-IGTC5ICZ.js` |
| `components/PromptInput.js` / `HelpMenu.js`、`screens/Chat.js`、`commands.js`、`dsh-adapter/channel/session-resume.js` / `session-reset.js` / `model-switch.js` / `model-actions.js` / `compaction.js` / `workspace-actions.js`、`utils/workspaceRoot.js` | `dsh-adapter/plugin.js` |
| `sessionMounts.js`（`session-mounts.json`） | `chunks/chunk-WFZ7UMB3.js` |
| `i18n.js` | `chunks/chunk-ZGRUS63J.js`（zh/en 文案表） |
| `components/messages/AssistantToolUseMessage.js` / `AssistantThinkingMessage.js`、`channel/transcript.js`、`dsh-adapter/context-occupancy.js`（→ `chunks/chunk-B7QTI5TL.js`） | `chunks/chunk-W5WWQMDH.js` |
| `dsh-adapter/trajectory/projection.js` | `chunks/chunk-HNF7XZTQ.js` |
| `components/approvals/ApprovalPanel.js`、`dsh-adapter/permissions.js` / `approvals.js` | `chunks/chunk-65SMHX5F.js` |
| `components/questions/AskUserQuestionPanel.js`、`dsh-adapter/questions.js` | `chunks/chunk-F4QXEEO6.js` |
| `sessions/workspaceCounts.js` | `chunks/chunk-HQY4OBLN.js` |
| `settings/definitions.js` | `chunks/chunk-VCSHXAQI.js` |
| `dsh-adapter/channel/compaction.js`、`sessions/workspaceCounts.js` 的 `hasPrompt` 派生、`/resume` park 路径 | `chunks/extensions-5IXX4WWY.js` |
| `screens/StatusLine.js` 的默认值（`tps: false`、ctx 百分比 `min(999, …)`） | `chunks/chunk-ASWVSN3G.js` |
| 工作门禁表（`new-session-while-working`、`model-switch-while-working`）、`parseCommandName` | `chunks/chunk-CK54PSTV.js` |
| `src/preset-patch.ts`（`name` / `PRESET_PATCH_MODULE`） | `chunks/chunk-L2ZXGI7N.js` |
| `src/presetPrefs.ts`、`src/dsh-adapter/packaged-presets.ts`、`src/dsh-adapter/bundled-presets.ts`（名册注册、`readPresetPatch` / `presetPatches` / `patchDefinition`）、`rosterOf` | `chunks/chunk-IGTC5ICZ.js` |
| `switchPreset`（`/preset <id>` 的切换流程） | `chunks/extensions-5IXX4WWY.js` |

`dsh-agent-event-sequence.md` 是核心主线：turn/step/tool 的文法、配对和顺序。其他文件是专题补充；与主线冲突时以主线为准。

路径缩写：

- `DSH` = `/usr/local/lib/node_modules/@deepseek-ai/dsh`
- `TUI` = `~/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui`
- `TSRC` = dsh-tui 源码 checkout（v0.21.2，git tag；2026-12-19 起本机 `../dsh-TUI` 为 `main@62060fb6`，2026-12-18，
  比 v0.21.3 tag 多 348 个提交、version 字段仍写 0.21.3，`acpBackendsStore.ts` 等为 tag 后新增）。源码路径行号与
  `TUI/lib/bundle/` 打包产物**无对应关系**；按源码写成的文档（如
  [会话树、分叉与时间回溯](dsh-tui-tree-fork-rewind.md)）直接引 `TSRC/src/...`。

## 研究文件

- [事件序列](dsh-agent-event-sequence.md)（核心）：单 Agent 的核心事件文法、tool/step/turn 配对、`agent/status` 顺序、稳定打印与源码证明。
- [异步消息](dsh-async-events.md)：`job/settled` 与 `tool-jobs` 通知、subagent/inbox splice、异步事件的顺序边界。
- [压缩、inbox 通知与错误事件](dsh-compaction-events.md)：`compaction/*` 顺序与 payload、idle 手动压缩、`agent/inbox/claimed/discarded`、`agent/error`。
- [窗口与偏好](dsh-tui-window-prefs.md)：进程/偏好/会话三层、启动与 resume、空会话、默认 cwd、多窗口。
- [profile 插件的模块解析与兼容门](dsh-profile-resolution.md)：宿主依赖闭包 + Node 解析器拦截、`peerDependencies` 只作兼容门、豁免文件（按 DSH 0.3.0-rc.4 写成）。
- [输入、插话、Esc 与会话切换](dsh-tui-input-sessions.md)：Enter/steer/followup、插话确认点、Esc 分层、`/new`/`/resume`、运行中命令 gate。
- [assistant 输出通道](dsh-output-channels.md)：durable `assistant/message` / `assistant/attempt`、live `agent/assistant-stream`、信息差、per-step 语义。
- [思考显示与计时](dsh-tui-thinking.md)：思考边界、多 reasoning block 合并、复活计时、回放。
- [工具显示](dsh-tui-tools.md)：presenter/card、bash/read/write/edit、通用 fallback、工具生命周期、并行。
- [指标与状态](dsh-metrics-status.md)：tps、ttft、ctx、status 事件顺序。
- [Agent preset](dsh-tui-presets.md)：官方名册来源与注册、preset-patch 行、`/preset` 与 `switchPreset`、`agentPresets` 服务面（按 0.21.3 写成，无 0.20.2 行号）。
- [会话树、分叉与时间回溯](dsh-tui-tree-fork-rewind.md)：`/tree` / `/fork` / `/rewind` 的行为与实现：统一 create-with-seed 机制、切口算法（turnBoundary / rewindTarget / forkTarget）、三动作等价性、seed 构造与合成闭合、会话家族事实（按 0.21.2 源码写成）。
- [图片 / 文件附件](dsh-attachments.md)：DSH `ctx.attachments` 子系统——输入图片 / 输入文件 / 输出图片三条链路、会话日志里的 block 形状、官方 `experimental/im` 的入站出站做法、暂存与落盘细节，以及 dsh-imi 实现前的现状（按 0.3.0-rc.4 源码写成）。
- [Computer Use（cua）栈](dsh-cua.md)：`cua.patch.yml` 的 7 行、`ui-cua` 的 volatile 开关、`blockSystemInput` 的确切语义、走 User Questions 的审批与超时、不询问的两个办法、config editor 的运行时写入规则（按 0.3.0-rc.4 写成）。
- [证据索引](evidence-index.md)：所有关键路径和行号。

## 外部 IM 协议调研

真实 backend 的第三方协议调研放在各 backend 目录，不混入 DSH/dsh-tui 研究：

- [QQ 开放平台机器人接入调研](../../backends/qq/docs/research/qq.md)
- [微信个人号机器人（iLink 接口）接入调研](../../backends/wechat/docs/research/wechat.md)
- [Telegram Bot 接入方式调研](../../backends/telegram/docs/research/telegram.md)
- [飞书企业自建应用机器人接入调研](../../backends/feishu/docs/research/feishu.md)

## 使用原则

- 研究文档可以包含“dsh-tui 有但 dsh-imi 不用”的行为；不要把它当需求。
- 具体到 dsh-imi 的取舍写在 `docs/design`。
- 引用代码时保留路径和行号；路径以基线版本为准，新版位置写在各文末尾的「版本差异」，同一引用不在正文写两份。
