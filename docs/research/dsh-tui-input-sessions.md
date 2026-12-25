# dsh-tui 输入、插话、Esc 与会话切换研究

> 研究记录，按 dsh-tui v0.21.3（TUI = /tmp/dsh-TUI）与 DSH dsh-v0.4.0-alpha.1（DSH = /tmp/dsh-tag）核验（2026-12-24）；
> 行号对应各自 tag checkout。路径缩写见 [README](README.md)。
> 结论概述：Enter/steer/followup 分流、插话 pending 的 retire 点、Esc 分层、`/new` 运行中拒绝、`/resume` park、
> `/model` 运行中拒绝、命令名正则均成立。语义变化两处：DSH 侧 turn 结束前未消费的插话自 dsh-v0.2.3-alpha.3
> 起回填 next-turn 队首（§2）；「排队消息撤回与两种中断」按 v0.21.3 的完整机制（撤回收据）写在 §2。
> 本文只记录 dsh-tui/DSH 事实，不是 dsh-imi 需求；dsh-imi 的取舍见
> [输入、插话与 `/esc`](../requirements/input-turn-control.md) 和
> [窗口与会话](../requirements/window-and-sessions.md)。

## 1. 一次 Enter 提交

- 普通 Enter：先尝试命令；命令未命中时，`channel.working === true` 走 `steer`，
  否则走 `submit`（followup）。`TUI/src/components/PromptInput.tsx:2288-2300`
- `submit` 固定 followup；`steer` 固定 steer。`TUI/src/dsh-adapter/channel/input-actions.ts:49-77,82-95`
- 一次提交只创建一条 user message；多行输入（Shift+Enter / Option+Enter / Ctrl+J）
  整体作为一条。`TUI/src/dsh-adapter/channel/input-delivery.ts:251-263,275`；
  `TUI/src/components/PromptInput.tsx:2870-2875`（Ctrl+J 换行）
- 已知命令不产生 user message；命令优先于 steer。`TUI/src/components/PromptInput.tsx:2119-2160`
  （`tryRunCommand`）、`:2292-2300`
- Tab = 排队 followup；Ctrl+Enter = 打断当前 turn 并立即 followup。
  `TUI/src/components/PromptInput.tsx:3003-3009`、`:2070-2095`；
  `TUI/src/dsh-adapter/channel/input-actions.ts:393-467`（`interruptAndDeliver`）

## 2. 插话（steer）

- `Agent.steer` 写入当前 turn 的 `next-step`；`followup` 写入 `next-turn`。
  `DSH/packages/core/agent/src/runtime-types.ts:293-304`、`DSH/packages/core/agent-loop/src/agent.ts:177-183`
- steer 不打断当前 step/工具：当前 step 的 assistant 消息落盘、工具批次完成后，
  下一次 `preStep` 才 claim。`agent.ts:291-295`（`preStep` 里 `inbox.claim`）、`:335-340`
- turn 在取走前结束：未开步的 claim 由 `returnClaims()` 回填到 **next-turn 队首**（自
  dsh-v0.2.3-alpha.3 起，见 §9）；crash-orphan（turn/end reason `interrupted`）的 claim 记为
  interrupted，在下一次 agent attach 时恢复。`agent.ts:395-410`（error/abort 路径调
  `returnClaims` `:405`）、`inbox.ts:164-180`（`returnClaim` 回填）、`:169-171`
  （`restoreInterrupted`）、`agent-loop/src/index.ts:379`（attach 时恢复）
- dsh-tui 的用户可见反馈：
  - 提交后立刻显示 pending 行 `⚡ 插话 · 下一步送达`；
    followup 显示 `⏳ 排队 · 回合结束后送达`。
    `TUI/src/i18n.ts:1145-1146`；`TUI/src/components/PromptInput.tsx:4532,4544`
  - 提交后立刻 toast `已插话 · 下一步立即处理`（乐观，不代表真正插入）；中断尚未收敛
    （`cancelPending`）时改提示 `已插话；中断尚未生效，等待回合恢复后再处理`。
    `PromptInput.tsx:1844-1865`；`TUI/src/i18n.ts:1123-1124`
  - pending 行只在 `agent/inbox/claimed` 或 `agent/inbox/discarded` 时 retire；
    `claimed` 是“下一步请求一定会带上它”的最早确认点。
    `TUI/src/dsh-adapter/backend/session.ts:279-292`；
    `TUI/src/dsh-adapter/channel/core/binding-feed.ts:138-146,178`；
    `DSH/packages/core/agent-loop/src/inbox.ts:201-207`
  - dsh-tui 不监听 durable `agent/inbox/spliced`/live `inserted`，也没有
    “插话成功”二次 toast；transcript 的用户气泡要等 durable `user/message`。
    `TUI/src/dsh-adapter/backend/translate.ts:462`
- 多条插话按提交顺序追加、按顺序 claim；所有 steer 排在已排队 followup 之前。
  `agent.ts:168-175`（`send` 尾插）、`inbox.ts:203-204`（claim：next-step 全取 + next-turn 队首一条）
- 插话失败：`steer()` 抛错时只 toast `send-failed`；草稿已清空。
  `TUI/src/dsh-adapter/channel/input-delivery.ts:437-444`；
  `TUI/src/dsh-adapter/backend/session.ts:354-368`（`submit` 抛错回滚 pending）
- 被 Esc/中断取消时，pending 转 dock（保留、不自动发送）。见下节。
- **排队消息撤回与两种中断**（按 v0.21.3 源码重写）：
  - pending 行对应的本地表是 backend session 的 `pending` Map
    （`TUI/src/dsh-adapter/backend/session.ts:96`）；`removePending(id)` 调
    `agent.inbox.remove(MessageId(id))`，删除成功才从本地表移除（`:110-119`），经
    `capabilities.pendingRetraction.remove` 暴露给 channel（`:206-207`）。
  - `cancel('user')`（Ctrl+C 路径）调 `agent.cancel({ kind: "user" }, { keepInbox: true })`，
    不撤回任何消息，返回的 `stillQueued` 就是全部 pending
    （`TUI/src/dsh-adapter/channel/input-actions.ts:128-147`、`backend/session.ts:372-384`）；
    指南写“`Ctrl+C` 中断时保留队列”（`TUI/guide/dsh-tui-guide/interaction.md:339`）。
    中断后 agent idle、pending 行仍在，下一条消息开新 run 时被领取。
  - `Esc` 且有 pending 时走 `interruptAndDock()`（`input-actions.ts:160-283`）：先把未 dock
    的行标记 docked（`:170-174`），再走 targeted 撤回——DSH 后端逐条 `removePending`
    （从 inbox 删除）并在需要中断时 `agent.cancel({ kind: "user" }, { keepInbox: true })`
    （`backend/session.ts:206-221`）；没有 targeted 能力的后端改 `session.cancel('interrupt')`，
    收据（`outcome` / `stillQueued`）无法确认已撤回的行会被 un-dock 并提示
    `interrupt-failed` / `interrupt-unconfirmed`（`input-actions.ts:214-280`）。
    界面显示“⏸ 已暂存 · 打断后保留，不会自动发送”（`PromptInput.tsx:4556`、
    `TUI/src/i18n.ts:1149`），下一回合不会取走。指南：`interaction.md:331-341`
    （“Esc 中断时，只有后端确认已撤回的消息才会暂存”）。

## 3. Esc

Esc 是分层的，按“面板 > 输入框局部层 > turn 中断”处理：

| 场景 | 行为 | 证据 |
|---|---|---|
| 审批等待 | Esc/Ctrl+C = **拒绝**，不中断 turn，理由文本丢弃 | `TUI/src/components/approvals/ApprovalPanel.tsx:205-208`；`TUI/src/dsh-adapter/approvals.ts:13,552`（`rejected`） |
| 问卷等待 | 第一题 Esc = 取消整批；后续页 Esc = 返回上一页；Ctrl+C = 取消整批 | `TUI/src/components/questions/AskUserQuestionPanel.tsx:564-571`；`TUI/src/screens/Chat.tsx:6533-6556`（Esc：canGoBack → back，否则 cancel；Ctrl+C 恒 cancel） |
| running、无 pending | 中断当前 turn；状态栏 `中断中…`，结束后显示“已打断…”行 | `TUI/src/screens/Chat.tsx:6321-6350`；`TUI/src/screens/StatusLine.tsx:666`；`TUI/src/channel/projection.ts:1168-1182` |
| running、有 pending steer | `interruptAndDock()`：中断 turn、丢弃后端队列、pending 转 dock | `Chat.tsx:6333-6337`；`TUI/src/dsh-adapter/channel/input-actions.ts:160-283` |
| idle | 清草稿；空草稿时双击 Esc 触发时间回溯（rewind picker）；不涉及 turn | `TUI/src/components/PromptInput.tsx:3606-3638`（双击 Esc → `onRewindRequest` `:3623-3634`） |
| idle、手动压缩运行中 | Esc/Ctrl+C = **取消压缩**，显示“压缩已取消”；宿主干净收尾 `compaction/end` | `Chat.tsx:6351-6362`、`:6397-6404`；`TUI/src/dsh-adapter/channel/compaction.ts:49-66`、`:106,172` |

- 审批/问卷面板打开时 composer 被 suspend，不能输入命令。
  `Chat.tsx:7349-7360`（`promptReplacementOpen`）、`:7972`；`PromptInput.tsx:479-515`
- 审批结果：Esc = `rejected`；turn 中断/teardown = `cancelled`。
  `TUI/src/dsh-adapter/approvals.ts:13`（outcome 注释）、`:552`（rejected 映射）、`:503,510`（cancelled）
- 问卷结果：Esc/Ctrl+C = `ASK_CANCELLED`；turn 中断 = `ASK_ABORTED`。
  `TUI/src/channel/questions.ts:499-506`；`TUI/src/dsh-adapter/questions.ts:13`
- dsh-tui 没有 `/stop`、`/cancel` 命令；输入它们会被当作未知命令 → 普通 user message。
  `TUI/src/commands.ts:64-138`（命令清单）、`PromptInput.tsx:2119-2160`（未命中 → 文本）
- 中断在途时重复 Esc：提示 `interrupt-pending`，超过看门狗窗口后提示 `interrupt-stuck`
  （指名 `/restart`）。`Chat.tsx:6338-6346`；`TUI/src/i18n.ts:255-257`

## 4. `/new` 与 `/resume`

- `/new` 在 `state.working` 为真时直接拒绝，提示“回合运行中，无法新建会话”；
  不会停止/取消当前 turn，也不会 dispose 当前会话。
  `TUI/src/dsh-adapter/channel/core/session-switch.ts:236-239`；`TUI/src/i18n.ts:410`
- `/new` 成功后：先领租约（`plan.reserve`）、`binding.prepare` 打开会话；新会话 adopt 后
  再 dispose 旧会话，旧会话 dispose 不等待。
  `session-switch.ts:224-303`（`binding.adopt` 尾 `disposePrevious('dispose')` `:294`）；
  `TUI/src/dsh-adapter/channel/binding.ts:120-131`（“Neither path waits”）
- `/resume` 命令本身只打开会话监督屏（`/resume`/`/home`/`/agentview` 同一屏），不切换、不停止当前 turn。
  `TUI/src/screens/Chat.tsx:3898-3936`；`TUI/src/commands.ts:69`
- 选中会话后（DSH 扩展）：运行中的旧会话 **park 到后台继续跑**；旧会话若 idle 但已有
  user message，也 park；空/已结束的 handle 才 dispose。旧会话 dispose 不等待。
  `TUI/src/dsh-adapter/channel/session-resume.ts:225-253`（`backgroundHandles.set` `:251`、
  `disposePrevious('park')` `:252`）、`:237`（`parkSubagents`）；`binding.ts:120-131`
- 恢复时 `resetSessionProjection` 清空视图，再重放目标会话的历史；绑定前清订阅，
  用 generation fence 防止旧事件重放。
  `TUI/src/dsh-adapter/channel/session-reset.ts:41`；`session-resume.ts:120`；
  `TUI/src/dsh-adapter/channel/core/binding-feed.ts:62,160`
- 恢复失败保留当前会话（只 toast/面板报错，不 adopt 候选）。
  `session-switch.ts:375-379`（`resumeFailed`）；`session-resume.ts:150-165`
- `/new`、`/resume` 在 idle 手动压缩进行中会先 settle 当前前台会话的压缩（提示 `compact-cancelled-switch`），再切换。
  `TUI/src/dsh-adapter/channel/compaction.ts:49-66`（`settle`：中止压缩并等最多 3s）

## 5. 运行中修改模型/推理/权限

- `/model`：运行中拒绝，toast `model-switch-while-working`；不排队、不延后（打开选择器
  的异步查找完成后还会再查一次）。`TUI/src/dsh-adapter/channel/model-switch.ts:30,43`；
  `TUI/src/i18n.ts:427`
- `/effort`（dsh-imi 同名）：运行中允许，立即写 selection 和 state，
  对下一步生效，已准备步骤不受影响。
  `TUI/src/dsh-adapter/channel/model-actions.ts:257-268`（`setEffort`）、`:220-231`（`applyEffort`）；
  `DSH/packages/core/agent/src/runtime-types.ts:38-44`（请求配置的 `reasoningEffort`）
- `/permission`：运行中允许，立即生效。
  `DSH/packages/interaction/permission-presets/src/index.ts:272-297`（命令 handler，
  无 working 门禁，立即 `apply`）

## 6. 其他命令

- dsh-tui 没有 `/sessions`、`/whoami`；`/status` 输出文本行，`/help` 是输入框上方浮层。
  `Chat.tsx:4022`（`case 'status'`）；`TUI/src/components/HelpMenu.tsx:10`
- 命令名解析：`/^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/`；前导空白在 composer 里不作命令。
  `TUI/src/commands.ts:453-458`；`PromptInput.tsx:2119-2122`
- 命令列表包含本地命令、registry 命令和 skills；未命中的斜杠文本才作为普通消息。
  `PromptInput.tsx:2119-2160`（`tryRunCommand`：`commandList` / hidden / local 判定，
  未知 → `false` 落回文本）
- 未注册命令按普通消息发送。`PromptInput.tsx:2119-2160`、`:2300`

## 7. dsh-imi 的取舍

dsh-imi 如何映射这些行为写在需求文档：

- [输入、插话与 `/esc`](../requirements/input-turn-control.md)
- [窗口与会话](../requirements/window-and-sessions.md)

本文只提供 dsh-tui 事实，不把 dsh-tui 行为直接当成 dsh-imi 需求。

## 8. 未找到 / 未实测

- 未找到 dsh-tui 对 `agent/inbox/spliced`/`inserted` 的订阅（backend 只订
  `claimed`/`discarded`，`backend/session.ts:291-292`）。
- 未找到“插话成功”确认型 toast 在 `claimed` 或 `user/message` 时触发。
- `agent/pre-step` reject 场景下已 claim 的 steer：dsh-v0.4.0-alpha.1 源码注释明确
  “blocked 结束就是这批输入的结局——pre-step 拒绝弃置已 claim 的消息”
  （`DSH/packages/core/agent/src/consumed-work.ts:40-49`）；未 claim 的 steer 留在
  inbox 等下次 wake（`runtime-types.ts:298-301`）。未实测运行时表现。
- 未实测 turn error/abort 后回填到 next-turn 队首的 steer 在终端里的可观察停留时长。

## 9. 版本沿革

- **TUI 侧**：「两种中断」按 v0.21.3 的完整撤回收据协议写在 §2（targeted 撤回 + `interrupt` 收据 +
  un-dock 兜底）；该机制在 v0.21.1 已存在（v0.21.1..v0.21.3 间 `input-actions.ts` 无改动）。
- **DSH 侧（0.2.2-rc.5 → dsh-v0.4.0-alpha.1）**：
  - 插话 claim 的结算自 **dsh-v0.2.3-alpha.3** 起（da3ba0f245 "recover inbox claims
    before step start"）：turn 在 step/start 前结束时，未开步的 claim 由 `returnClaims()`
    回填 next-turn 队首；此前行为是消息留在 `next-step`、由下一 turn 的第一个 step 先取走。
    crash-orphan（reason `interrupted`）的 claim 记为 interrupted，在下一次 agent attach 时
    `restoreInterrupted()` 恢复（`agent-loop/src/index.ts:379`）。
  - `send()` 的「wakeup 且 phase 已 abort → target 改写 next-turn」不变
    （`agent.ts:168-175`）；`cancel` 的 `keepInbox` 语义不变（`agent.ts:192-204`、
    `runtime-types.ts:47-54`）；`permission-presets` 命令无 working 门禁不变。
