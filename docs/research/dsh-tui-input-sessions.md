# dsh-tui 输入、插话、Esc 与会话切换研究

> 研究记录，基于本机 dsh-tui 0.20.2 / DSH 0.2.2-rc.5。
> **版本适用**：以下内容对 dsh-tui 0.21.3 / DSH 0.3.0-rc.2 也适用（2026-12-15 复核，Enter/steer/followup 分流、
> 插话 pending 的 retire 点、Esc 分层、`/new` 运行中拒绝、`/resume` park、`/model` 运行中拒绝、命令名正则均成立）。
> 文中 TUI 路径是 0.20.2 的 `lib/types/*.js`，0.21.x 已打包为 `lib/bundle/`（`chunks/chunk-*.js` + `dsh-adapter/plugin.js`），
> 对应位置只列在文末 [§9 版本差异](#9-版本差异dsh-tui-0213--dsh-030-rc2)；§2 内 0.21.1 复核段的 chunk 名在 0.21.3 已变，见 §9.2。
> 本文只记录 dsh-tui/DSH 事实，不是 dsh-imi 需求；dsh-imi 的取舍见
> [输入、插话与 `/esc`](../requirements/input-turn-control.md) 和
> [窗口与会话](../requirements/window-and-sessions.md)。

路径缩写：

- `TUI` = `~/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui`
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
- 2026-12-13 按 dsh-tui 0.21.1 复核“排队消息撤回与两种中断”（打包产物路径相对 `TUI`，
  行号为该版本；该版本没有 `lib/types/`，实现在 `lib/bundle/`）：
  - pending 行对应的本地表是 adapter 的 `pending`
    （`lib/bundle/chunks/chunk-V4OK6JUQ.js:3658`）；`removePending(id)` 调
    `agent.inbox.remove(id)`，删除成功才从本地表移除（`:3459-3468`）。
  - `cancel("user")`（Ctrl+C 路径）调 `agent.cancel({ kind: "user" }, { keepInbox: true })`，
    不撤回任何消息，返回的 `stillQueued` 就是全部 pending
    （`lib/bundle/dsh-adapter/plugin.js:2144-2155`、`chunk-V4OK6JUQ.js:3669-3673`）；
    指南写“`Ctrl+C` 中断时保留队列”（`guide/dsh-tui-guide/interaction.md:337`）。
    中断后 agent idle、pending 行仍在，下一条消息开新 run 时被领取（lead 实测一致）。
  - `Esc` 且有 pending 时走 `interruptAndDock()`：先对每条 pending 调 `removePending`
    （从 inbox 删除），再 `cancel({ kind: "user" }, { keepInbox: true })`，然后把文本存成
    本地暂存（`plugin.js:2156-2166`，调用点 `:15594-15598`、`:23890-23895`；
    `chunk-V4OK6JUQ.js:3549-3560`）；界面显示“⏸ 已暂存 · 打断后保留，不会自动发送”，
    下一回合不会取走（lead 实测一致）。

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
- `/effort`（dsh-imi 同名）：运行中允许，立即写 selection 和 state，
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

---

## 9. 版本差异（dsh-tui 0.21.3 / DSH 0.3.0-rc.2）

> 结论不变，正文不重写。`lib/types/*.js` 在 0.21.3 的落点：`projection.js` / `input-actions.js` / `input-delivery.js` /
> `session.js` / `binding-feed.js` / `questions.js` 等实现在 `lib/bundle/chunks/chunk-IGTC5ICZ.js`；`PromptInput.js` /
> `Chat.js` / `session-switch.js` / `session-resume.js` / `compaction.js` 在 `lib/bundle/dsh-adapter/plugin.js`；
> i18n 表在 `chunks/chunk-ZGRUS63J.js`；审批面板在 `chunks/chunk-65SMHX5F.js`；问卷面板在 `chunks/chunk-F4QXEEO6.js`。

### 9.1 本文引用的新位置

| 文档位置 | 原 TUI 引用 | 0.21.3 | 行为 |
|---|---|---|---|
| §1 Enter → steer / submit | `PromptInput.js:1938-1955`、`input-actions.js:10-57` | `chunk-IGTC5ICZ.js:3836-3837`（`placement === "steer" ? agent.steer : agent.followup`） | 不变 |
| §1 命令优先于 steer | `Chat.js:2424-2490`、`PromptInput.js:1762-1862` | `plugin.js:14539-14548`（`tryRunCommand`：先 `parseCommandName`，再查 `commandList`） | 不变 |
| §2 pending 行 retire 点 | `session.js:237-238`、`binding-feed.js:73-88` | `chunk-IGTC5ICZ.js:3784-3785`（`agent/inbox/claimed` / `agent/inbox/discarded` → `retire`） | 不变 |
| §3 审批 Esc = 拒绝 | `ApprovalPanel.js:158-182`、`permissions.js:7-9`、`approvals.js:408-436` | `chunk-65SMHX5F.js:7,85,94`（`rejected` / `cancelled`） | 不变；0.21.3 另有 `allow-once` / `allow-always` 两种允许，Esc 仍映射 `rejected` |
| §3 问卷 Esc / Ctrl+C | `AskUserQuestionPanel.js:437-444`、`questions.js:284-327`、`dsh-adapter/questions.js:13-15` | `chunk-F4QXEEO6.js:1028`（`ASK_CANCELLED`）、`:1032`（`ASK_ABORTED`）、`:760` | 不变 |
| §3 idle 取消压缩 | `Chat.js:5728-5735,5772-5777`、`compaction.js:18-22,211` | `plugin.js:24022,24040`（`!channel.working && channel.compaction?.cancellable === true`）；`extensions-5IXX4WWY.js:2291,2343`（`compact-cancelled` = "压缩已取消"） | 不变 |
| §3 无 `/stop` `/cancel` | `commands.js:37-105` 等 | 全 bundle grep 不到 `"/stop"` / `"/cancel"` / `"/sessions"` / `"/whoami"` | 仍成立 |
| §4 `/new` 运行中拒绝 | `session-switch.js:101-116`、`i18n.js:378` | `chunk-CK54PSTV.js:222`（工作门禁表 `new: "new-session-while-working"`）、`chunk-ZGRUS63J.js:346`（"回合运行中，无法新建会话"） | 不变 |
| §4 `/new` 成功后 dispose 旧会话 | `session-resume.js:365-408`、`session-switch.js:140-186` | `plugin.js:4317-4325`（`binding.adopt(candidate, …)` → `plan.adopt` → `disposePrevious("dispose")`） | 不变 |
| §4 `/resume` park 到后台 | `session-resume.js:126-155,246-250`、`binding.js:108-120` | `extensions-5IXX4WWY.js:1854-1882`（`backgroundHandles.set(previousSessionId, handle)` → `disposePrevious("park")` → `notifySessionSwitched("background", …)`）；`chunk-IGTC5ICZ.js:903`（`adopt`，默认 disposition 为 `"dispose"` `:949,991`） | 不变；`plugin.js:5183` 扩展的 `resumeSession` 优先于默认 opener |
| §4 压缩中切换 | `compaction.js:17-35,205-221` 等 | `extensions-5IXX4WWY.js:2240`（`compact-cancelled-switch`） | 不变 |
| §5 `/model` 运行中拒绝 | `model-switch.js:10-14,39-43` | `chunk-CK54PSTV.js:225`、`chunk-ZGRUS63J.js:363`（`model-switch-while-working`） | 不变 |
| §6 命令名正则 | `commands.js:380-386` | `chunk-CK54PSTV.js:269`（`/^\/([a-z][a-z0-9_-]*)(?=$\|[\t\n\r ])/`） | 一字不差 |

DSH 侧行号漂移：`dsh-agent-loop/src/agent.ts:289-293,581-605` → `:290,568-586`；`:401-438,274-286` → `:407-420,271-284`；
`src/inbox.ts:108-113` → `:201-207`；`agent.ts:176` → `:173`（`send()` `:168-175`，wakeup 且 phase 已 abort 时 target 改写为 `next-turn` `:171-172`）。`dsh-permission-presets/lib/types/index.js:184-200` 仍有效（命令 handler `:208-224`，无 working 门禁）；源码 `dsh-permission-presets/src/index.ts` 命令 handler `:287-297`、`set` `:491-493`、`current` `:436`。

### 9.2 §2 内 0.21.1 复核段 → 0.21.3

| 0.21.1 引用 | 0.21.3 | 行为 |
|---|---|---|
| `chunks/chunk-V4OK6JUQ.js:3658`（adapter `pending` 表） | `chunks/chunk-IGTC5ICZ.js:3634`（`removePending`） | 不变 |
| `chunk-V4OK6JUQ.js:3459-3468`（`removePending(id)` 调 `agent.inbox.remove(id)`） | `chunk-IGTC5ICZ.js:3634-3640`；`plugin.js:2126` | 删除成功才从本地表移除 |
| `dsh-adapter/plugin.js:2144-2155`、`chunk-V4OK6JUQ.js:3669-3673`（`cancel("user")` + `keepInbox: true`） | `chunk-IGTC5ICZ.js:3733,3845` | 不撤回任何消息 |
| `plugin.js:2156-2166`、`:15594-15598`、`:23890-23895`、`chunk-V4OK6JUQ.js:3549-3560`（`interruptAndDock()`） | `plugin.js:2169-2175`（定义）、`:2339`（调用点）、`chunk-IGTC5ICZ.js:3723-3733`（逐条 `removePending` 再 `cancel(…, { keepInbox: true })`） | 先删 inbox 再取消；"已暂存"文案在 `chunk-ZGRUS63J.js:149`（`input-refused-held`） |

`guide/dsh-tui-guide/interaction.md:326-339` 的 Ctrl+C / Esc 说明在 0.21.3 未重核。
