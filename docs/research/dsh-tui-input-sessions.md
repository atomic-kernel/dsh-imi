# dsh-tui 输入、插话、Esc 与会话切换研究

> 研究记录，基于本机 dsh-tui 0.20.2 / DSH 0.2.2-rc.5。
> 本文只记录 dsh-tui/DSH 事实，不是 dsh-imi 需求；dsh-imi 的取舍见
> [输入、插话与 `/esc`](../requirements/input-turn-control.md) 和
> [窗口与会话](../requirements/window-and-sessions.md)。

路径缩写：

- `TUI` = `/home/xyb/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui`
- `DSH` = `/usr/local/lib/node_modules/@deepseek-ai/dsh`

## 1. 一次 Enter 提交

- 普通 Enter：先尝试命令；命令未命中时，`channel.working === true` 走 `steer`，
  否则走 `submit`（followup）。`TUI/lib/types/components/PromptInput.js:1938-1955`
- `submit` 固定 followup；`steer` 固定 steer。`TUI/lib/types/dsh-adapter/channel/input-actions.js:10-57`
- 一次提交只创建一条 user message；多行输入（Shift+Enter / Option+Enter / Ctrl+J）
  整体作为一条。`TUI/lib/types/dsh-adapter/channel/input-delivery.js:152-183`；
  `TUI/lib/types/components/PromptInput.js:2521-2585`
- 已知命令不产生 user message；命令优先于 steer。`TUI/lib/types/screens/Chat.js:2424-2490`；
  `TUI/lib/types/components/PromptInput.js:1762-1862`
- Tab = 排队 followup；Ctrl+Enter = 打断当前 turn 并立即 followup。
  `TUI/lib/types/components/PromptInput.js:2658-2661`、`:1696-1750`；
  `TUI/lib/types/dsh-adapter/channel/input-actions.js:350-407`

## 2. 插话（steer）

- `Agent.steer` 写入当前 turn 的 `next-step`；`followup` 写入 `next-turn`。
  `DSH/node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts:216-228`
- steer 不打断当前 step/工具：当前 step 的 assistant 消息落盘、工具批次完成后，
  下一次 `preStep` 才 claim。`DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:289-293`、
  `:581-605`
- 如果 turn 在取走前结束，消息仍在 `next-step`，下一 turn 的第一个 step 先取走；
  turn 因 error/abort 结束时会停泊，等下一次唤醒。`agent.ts:401-438`、`:274-286`；
  `DSH/node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:255-261`
- dsh-tui 的用户可见反馈：
  - 提交后立刻显示 pending 行 `⚡ 插话 · 下一步送达`；
    followup 显示 `⏳ 排队 · 回合结束后送达`。
    `TUI/lib/types/i18n.js:1082-1083`；`TUI/lib/types/components/PromptInput.js:3973-3985`
  - 提交后立刻 toast `已插话 · 下一步立即处理`（乐观，不代表真正插入）。
    `PromptInput.js:1500-1504`；`TUI/lib/types/i18n.js:1060-1061`
  - pending 行只在 `agent/inbox/claimed` 或 `agent/inbox/discarded` 时 retire；
    `claimed` 是“下一步请求一定会带上它”的最早确认点。
    `TUI/lib/types/dsh-adapter/backend/session.js:237-238`；
    `TUI/lib/types/dsh-adapter/channel/core/binding-feed.js:73-88`；
    `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/inbox.ts:108-113`
  - dsh-tui 不监听 durable `agent/inbox/spliced`/live `inserted`，也没有
    “插话成功”二次 toast；transcript 的用户气泡要等 durable `user/message`。
    `TUI/lib/types/dsh-adapter/backend/translate.js:393`
- 多条插话按提交顺序追加、按顺序 claim；所有 steer 排在已排队 followup 之前。
  `DSH/.../agent.ts:176`、`inbox.ts:108-113`
- 插话失败：`steer()` 抛错时只 toast `send-failed`；草稿已清空。
  `TUI/lib/types/dsh-adapter/backend/session.js:325-328`；
  `TUI/lib/types/dsh-adapter/channel/input-delivery.js:201-206`、`:352-358`
- 被 Esc/中断取消时，pending 转 dock（保留、不自动发送）。见下节。

## 3. Esc

Esc 是分层的，按“面板 > 输入框局部层 > turn 中断”处理：

| 场景 | 行为 | 证据 |
|---|---|---|
| 审批等待 | Esc/Ctrl+C = **拒绝**，不中断 turn，理由文本丢弃 | `TUI/lib/types/components/approvals/ApprovalPanel.js:158-182` |
| 问卷等待 | 第一题 Esc = 取消整批；后续页 Esc = 返回上一页；Ctrl+C = 取消整批 | `TUI/lib/types/components/questions/AskUserQuestionPanel.js:437-444`；`TUI/lib/types/channel/questions.js:284-307` |
| running、无 pending | 中断当前 turn；状态栏 `中断中…`，结束后显示“已打断…”行 | `TUI/lib/types/screens/Chat.js:5686-5718`；`TUI/lib/types/screens/StatusLine.js:426-430`；`TUI/lib/types/channel/projection.js:1065-1076` |
| running、有 pending steer | `interruptAndDock()`：中断 turn、丢弃后端队列、pending 转 dock | `Chat.js:5698-5706`；`TUI/lib/types/dsh-adapter/channel/input-actions.js:123-243` |
| idle | 清草稿；空草稿时双击 Esc 触发时间回溯；不涉及 turn | `TUI/lib/types/components/PromptInput.js:1985-2038`、`:3233-3277` |
| idle、手动压缩运行中 | Esc/Ctrl+C = **取消压缩**，显示“压缩已取消”；宿主干净收尾 `compaction/end` | `TUI/lib/types/screens/Chat.js:5728-5735`、`:5772-5777`；`TUI/lib/types/dsh-adapter/channel/compaction.js:18-22,211`；`dsh-command-compact` 转发 `invocation.signal` |

- 审批/问卷面板打开时 composer 被 suspend，不能输入命令。
  `TUI/lib/types/screens/Chat.js:6345-6354`；`PromptInput.js:3302`、`:3965`
- 审批结果：Esc = `rejected`；turn 中断/teardown = `cancelled`。
  `TUI/lib/types/dsh-adapter/channel/permissions.js:7-9`；
  `TUI/lib/types/dsh-adapter/approvals.js:408-436`
- 问卷结果：Esc/Ctrl+C = `ASK_CANCELLED`；turn 中断 = `ASK_ABORTED`。
  `TUI/lib/types/channel/questions.js:305-327`；
  `TUI/lib/types/dsh-adapter/questions.js:13-15`
- dsh-tui 没有 `/stop`、`/cancel` 命令；输入它们会被当作未知命令 → 普通 user message。
  `TUI/lib/types/commands.js:37-105`；`PromptInput.js:1790-1791`；`Chat.js:4204-4216`

## 4. `/new` 与 `/resume`

- `/new` 在 `state.working` 为真时直接拒绝，提示“回合运行中，无法新建会话”；
  不会停止/取消当前 turn，也不会 dispose 当前会话。
  `TUI/lib/types/dsh-adapter/channel/core/session-switch.js:101-116`；
  `TUI/lib/types/i18n.js:378`
- `/new` 成功后：先生成 session id、领租约、`agents.create`；新会话 adopt 后
  再 dispose 旧会话，旧会话 dispose 不等待。
  `TUI/lib/types/dsh-adapter/channel/session-resume.js:365-408`；
  `session-switch.js:140-186`；`TUI/lib/types/dsh-adapter/channel/binding.js:108-120`
- `/resume` 命令本身只打开 SessionSupervisor，不切换、不停止当前 turn。
  `TUI/lib/types/screens/Chat.js:3243-3279`；`TUI/lib/types/commands.js:319-345`
- 选中会话后（DSH 扩展）：运行中的旧会话 **park 到后台继续跑**；旧会话若 idle 但已有
  user message，也 park；空/已结束的 handle 才 dispose。旧会话 dispose 不等待。
  `TUI/lib/types/dsh-adapter/channel/session-resume.js:126-155`、`:246-250`
- 恢复时 `resetSessionProjection` 清空视图，再重放目标会话的历史；绑定前清订阅，
  用 generation fence 防止旧事件重放。
  `TUI/lib/types/dsh-adapter/channel/session-reset.js:7-17`；
  `session-resume.js:21-41`；`binding.js:149-164`；
  `TUI/lib/types/dsh-adapter/channel/core/binding-feed.js:95-99`
- 恢复失败保留当前会话（只 toast/面板报错，不 adopt 候选）。
  `session-resume.js:106-113`、`:180-205`
- `/new`、`/resume` 在 idle 手动压缩进行中会先 settle 当前前台会话的压缩（提示 `compact-cancelled-switch`），再切换；目标就是当前会话时不切换。
  `compaction.js:17-35`、`:205-221`；`session-resume.js:311-316`；`session-switch.js:110-115`

## 5. 运行中修改模型/推理/权限

- `/model`：运行中拒绝，toast `model-switch-while-working`；不排队、不延后。
  `TUI/lib/types/dsh-adapter/channel/model-switch.js:10-14`、`:39-43`
- `/effort`（dsh-imi 叫 `/reasoning`）：运行中允许，立即写 selection 和 state，
  对下一步生效，已准备步骤不受影响。
  `TUI/lib/types/dsh-adapter/channel/model-actions.js:199-208`；
  `DSH/node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts:47-63`
- `/permission`：运行中允许，立即生效。
  `DSH/node_modules/@deepseek-ai/dsh-permission-presets/lib/types/index.js:184-200`

## 6. 其他命令

- dsh-tui 没有 `/sessions`、`/whoami`；`/status` 输出文本行，`/help` 是输入框上方浮层。
  `Chat.js:3370-3399`；`PromptInput.js:3967`；`TUI/lib/types/components/HelpMenu.js:17-30`
- 命令名解析：`/^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/`；前导空白在 composer 里不作命令。
  `TUI/lib/types/commands.js:380-386`；`PromptInput.js:1763`、`:1941-1950`
- 命令列表包含本地命令、registry 命令和 skills；未命中的斜杠文本才作为普通消息。
  `PromptInput.js:1762-1791`；`Chat.js:4204-4216`
- 未注册命令按普通消息发送。`PromptInput.js:1790-1791`；`Chat.js:4204-4216`

## 7. dsh-imi 的取舍

dsh-imi 如何映射这些行为写在需求文档：

- [输入、插话与 `/esc`](../requirements/input-turn-control.md)
- [窗口与会话](../requirements/window-and-sessions.md)

本文只提供 dsh-tui 事实，不把 dsh-tui 行为直接当成 dsh-imi 需求。

## 8. 未找到 / 未实测

- 未找到 dsh-tui 对 `agent/inbox/spliced`/`inserted` 的订阅。
- 未找到“插话成功”确认型 toast 在 `claimed` 或 `user/message` 时触发。
- 未实测 `agent/pre-step` reject 场景下已 claim 的 steer 是否真的丢失；
  代码没有回插逻辑，但注释称会停泊。
- 未实测 turn error/abort 后停泊的 steer 在终端里的可观察停留时长。
