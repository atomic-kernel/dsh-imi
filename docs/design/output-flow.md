# 输出状态机、FIFO 与发送链

> 实现设计；对外行为见 [完整块与输出顺序](../requirements/output-flow.md)、[状态显示与转变时序](../requirements/status-flow.md)。
> 本文 §1.3 steer 成功、§5.7 idle 与 §9 顺序对应 status-flow 的实现；块/FIFO/临时零间隔对应 output-flow。
> 核心事件依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)。
> 异步事件依据见 [DSH 异步消息](../research/dsh-async-events.md)。
> 伪代码中的用户可见文案（D、错误、发送失败、K、工具/N）以 requirements 对应文档为准，本文只引用。
> 压缩、inbox 与错误事件依据见 [DSH 压缩、inbox 与错误事件](../research/dsh-compaction-events.md)。

## 1. 事件源与触发接口

### 1.1 事件

| 事件 | 用途 |
|---|---|
| `session/event` `assistant/message` | 创建 A；清掉已 claim 但未可见的输入；audit claimed 投递；按需标记用户输入/`turnZero` 目标；用 `data.stream`/`data.usage` 记录该 step 指标 |
| `session/event` `assistant/attempt` | 创建 E；从 `stream` 取 reasoning/text |
| `session/event` `tool/call` | 非问卷：吸收进 A，或创建 B；按 callId 记录 block 归属。问卷工具：只登记隐藏 callId，不建 A 段/B |
| `session/event` `tool/result` | 非问卷：按 callId 找到对应 A/B；没有可接收块时创建 C；查不到记录时按孤立 result 忽略。问卷工具：命中隐藏 callId 后静默忽略，不建 C/不告警 |
| `session/event` `step/start` | drain A/B；生效 0 时 flush，>0 时确保 timer；ttft 的 t0 |
| `session/event` `turn/start` | 触发 turnZero；drain + flush 上一 turn；清 `callRegistry`/`suppressedCalls`；清缺失 end 的 compactionZero |
| `session/event` `turn/end` | 不 flush；清掉本轮不可能再产生目标的用户输入/`turnZero` 原因；audit claimed 投递；`blocked` 且仍有 pending 时发实时 `消息可能未送达`；错误按 turn 去重（`turn/end` 无 step） |
| `session/event` `request/context` | 更新 `ctxWindow`；`ctxUsed` 取值见 §2 指标更新 |
| `agent/status` `running → idle` | 强制重置全部 interval 原因；关闭 A/B；flush idle 或发 D |
| `agent/status` `idle → running` | 只更新 status、`runSeq++`，不发气泡 |
| `agent` `agent/inbox/claimed` | 主 agent 领取用户消息：`pendingAnchors` → `claimedAnchors`；delivery entry 标记 claimed；按 §1.3 确认 steer 成功；不显示 |
| `session/event` `user/message` source `user` | 模型可见：只有已登记的 id 才从 pending/claimed 移入 `visibleAnchors`，并删除 delivery entry；不显示 |
| `session/event` `user/message` 异步 source | 创建 N；作为普通完整块进入 FIFO |
| `session/event` `user/message` source `compact-checkpoint` | 压缩摘要的模型可见副本；已由 K_summary 从 `compaction/summary` 渲染，忽略 |
| `session/event` `user/message` 其他 source | 忽略 |
| `session/event` `compaction/start` | `compactionZero` 生效；取消 timer、flush FIFO、生效 interval 置 0；创建 K_start。`turn` 可为 `null`（idle 手动压缩） |
| `session/event` `compaction/summary` | 按 `/show-compact` 且在摘要 render 非空时创建 K_summary；**不结束**压缩零间隔 |
| `session/event` `compaction/end` | 仅当压缩原因 active 时结束并重算 interval；无 active 时忽略；不显示 |
| `session/event` `compaction/prune` | log-only；不显示 |
| `session/event` `agent/inbox/spliced` | 不直接显示；诊断/去重；不参与锚点 |
| `agent` `agent/inbox/discarded` | 移除对应 pending/claimed 锚点和 delivery entry，发通用失败；无等待目标时结束用户输入原因 |
| `session/event` `job/settled` | log-only；不显示，不创建气泡 |
| `agent` `agent/error` | payload `{ turn, step, error }`；同一 turn 先到先发，立即实时发送 |
| `agent` `agent/created` / `agent/disposed` | `created` 只诊断，不自动 pin；`disposed` 当前 main 时 reset |

- **主 agent = 当前会话的 agent。** 一个 dsh-imi 进程只维护一个当前会话（见 [架构与设计原则](architecture.md) §3），所以主 agent 至多一个；`/new`、`/resume` 只是切换它，不并存。
- 其余 live/session 事件不进入输出状态机：`step/end`（no-op）、`system/message`、`request/header`、`job/*`、`agent/assistant-stream`、`agent/inbox/inserted` 等。
- 识别条件：`session/event` 只接受 `session === status.mainAgent.session`；`agent/status`、`agent/inbox/*`、`agent/error` 只接受 `agent === status.mainAgent`；`agent/created` 只作诊断，不自动 pin；只接受 `agent.session.header.origin !== 'subagent'` 的 agent（子 agent 的 Session 带 `origin: 'subagent'`，不是当前会话）。插件启动/晚加载由 core 从 `ctx.agents.list()` 取非 subagent 的当前 agent，并显式 `attachMainAgent`（正常至多一个）。子 agent 的 session 不进入这条流水线。
- §5 的 handler 片段都假定已按本节过滤；订阅层统一过滤一次，片段内不重复。
- 插件晚加载只处理 attach 之后的 live 事件，不重放历史。
- `session/event` 和 `agent/status` 都是同步回调链；处理函数里不要 `await` 后再入队。
- `agent/status` 用 `{ prepend: true }`，避免其他 listener 在 idle 回调里重入 `followup()` 导致 idle 气泡晚入队。
- `agent/inbox/claimed`、`agent/inbox/discarded`、`agent/error` 都按当前主 agent 过滤。
- 异步 `user/message` 在 `step/start` 之后、该 step 的 `assistant/message` 之前写入；N 进入 FIFO 时 `openBlocks` 已由 `step/start` 清空。
- `compaction/start` 创建 K_start；`compaction/summary` 创建 K_summary。两者都是普通完整块。`compaction/end` 不产生气泡。
- K_summary 只从 `compaction/summary.summary` 渲染，不显示随后的 `compact-checkpoint` `user/message`；`compaction/summary` 是 log-only 事件，不能和 `compact-checkpoint` 重复显示。
- `compaction/start` / `compaction/summary` / `compaction/end` 都是 log-only session 事件；前两个可产生 K_start/K_summary，end 在压缩原因 active 时统一结束压缩零间隔。
- `compaction/start.turn = null` 表示 idle 手动压缩：没有 `turnZero`；K 块 footer 取当前 status（通常 `idle`），但不构成 idle 标记、不发 D。
- `compaction/summary` 只显示 K_summary，不清除 `compactionZero`；`compaction/end` 负责清除并重算 interval。两者不做 id 配对，按 live 事件顺序处理。
- `compaction/end` 只在 `compactionZero == true` 时清除并 apply；无 active 的 end 直接忽略，避免无谓取消/重启 FIFO timer。
- `agent/inbox/claimed` 只把消息从“未 claim”移到“已 claim、待可见”；它不直接满足目标条件。只有同一 id 的 `user/message` 出现，才认为模型可见。另有 §1.3 的 steer 成功确认。
- 已 claim 但在该 step 的 `assistant/message` 之前没有 `user/message` 的消息，视为不会产生目标 A：创建 A 时移除；到 `turn/end` 仍未出现的也移除。
- 一个 A 可以同时是 `userInputZero` 和 `turnZero` 的目标，因此 A/FifoItem 用 `targetGenerations` 保存多个目标 generation。

### 1.2 Core 触发接口

输出状态机对外暴露以下同步接口：

```text
onUserInput(messageId)           // imi_core_input 判定为会作为 steer/followup 投递的普通消息时
onUserAnchorDiscarded(messageId) // 该消息在可见前被移除/取消/投递失败
onInteractionStart() -> token    // 审批/用户提问真正需要用户输入时
onInteractionEnd(token)          // 回答、取消、超时、fail-closed
setOutputInterval(sec)           // /output-interval
resetOutputState()               // 仅插件退出/明确丢弃当前输出状态
attachMainAgent(agent)           // main 存在时 reset+pin；main 为空只 pin；core 调用
sendRealtime(text) -> Promise<boolean>  // core 发送实时提示；交互提示必须 await

// 状态机 -> core
onUserAnchorLost(messageId)      // claimed 未可见；core 发一次通用未送达提示
```

- `onUserInput` 必须在投递给 agent **之前**调用（当前 DSH：`agent.followup/steer`），且传入同一条 `UserMessage` 的 id；不能先投递后注册。
- 所有权：`runSeq`/`delivery` 归 **core 输入层**；`pendingAnchors`/`claimedAnchors`/`visibleAnchors`/目标 A 归输出状态机。core 必须在同一 pre-delivery 步骤（`onUserInput` 前后均可，但不能晚于 agent 投递）为同一条消息登记 `delivery`，`onUserInput` 本身只处理 interval 锚点，不写 `delivery`。
- `onUserAnchorDiscarded` 由 core 在用户可见前调用。core 负责删除 delivery entry；输出状态机只清理 `pendingAnchors`/`claimedAnchors`，如果已无等待输入和目标 A，立即结束用户输入原因。可见提示由 core 在调用点决定：同步 steer 拒绝发 `[插话] 未送入`，其它投递失败发通用 `[发送失败]`。它只用于用户可见前的失败；消息已经写成 `user/message` 后调用不生效，不能撤回已可见输入。
- `onInteractionStart` 在交互提示发送前调用；交互提示本身走实时输出；返回值是本次交互 token。
- `onInteractionEnd(token)` 在交互 settle 后调用，不等待后续 `assistant/message`；token 不匹配（reset/idle 后）时忽略。
- `setOutputInterval` 只改配置值，不清除任何临时零间隔原因。
- `attachMainAgent` 是唯一把新会话 agent 变成 `mainAgent` 的入口：`mainAgent` 非空时先 `resetOutputState()` 再 `pin(agent)`；`mainAgent` 为空（首次会话、`/new` 后、插件启动/晚加载）只 `pin(agent)`，不 reset，避免清掉 `onUserInput` 刚激活的 `userInputZero`。`agent/created` 不自动 pin 候选 agent；插件晚加载必须显式调用 `attachMainAgent`。
- `sendRealtime` 就是发送链的 `enqueue`：返回本条逻辑消息的最终 `send` 结果；普通实时输出可忽略，交互提示必须 await，交互仍 active 且 false/抛错时走 fail-closed。`output.closed` 时 resolve false，不静默丢失调用者。
- `onUserAnchorLost` 只传 id，不传正文；core 只需发一条通用 `[发送失败] 消息未送达。`，不区分原因/条数。`/esc`、`/resume` 的批量丢弃由 core 合并为一次通用提示。
- 除 `sendRealtime` 外，以上接口同步；不得先 `await` 再改状态。

### 1.3 steer 成功确认与 run 代次

> 需求：`[插话] 已进入当前回合` 只属于当前 run，必须在该 run 的 idle 标记之前；run 已 idle 后才被领取的消息不再算成功（见 [status-flow](../requirements/status-flow.md) §2/§3、[input-turn-control](../requirements/input-turn-control.md) §3.3）。
> 本节只定义 core 输入层与 `agent/inbox/claimed` 的握手；不新增 FIFO/flush 类型，成功气泡走实时旁路。

事实：

- `agent/inbox/claimed({ agent, message, turn })` 在消费它的 `preStep` 发出，早于 `step/start`；它是“下一步一定会带上它”的最早确认点，dsh-tui 也在这里 retire pending 行。
- 一个 `running` 区间可包含多个 `turn`；`idle → running` 才开始新 run。
- `user/message source=user` 是模型可见点，晚于 claim；本方案不等待它来发成功气泡（claim 的乐观性见“已知边界”）。

core 输入层状态（最小投递台账）：

```text
runSeq: number
delivery: Map<MessageId, { claimed: boolean, steerRunSeq?: number }>
```

- `runSeq` 在 `agent/status idle → running` 时递增；同一 running 区间（含多 turn）不变；初始/reset 为 0。
- `delivery` 记录所有普通输入（steer 和 followup），只存 id、是否 claimed、steer 的提交 `runSeq`；不存正文、kind、顺序。成功气泡只对 steer。
- 所有普通输入由 core 输入层在调用 `onUserInput` 的同一 pre-delivery 步骤登记（早于会话创建/投递）；`onUserInput` 本身只处理 interval 锚点。steer 额外记录提交时 `runSeq`；followup 只用于投递异常感知。`on input deliver` 不重复登记。
- 未送达只发一条通用 `[发送失败] 消息未送达。`，不要求列内容/原因/条数。`/esc`、`/resume` 的批量丢弃由 core 合并为一次。
- **停泊**只指 error/abort 后 pending 仍留在 inbox；`agent/inbox/discarded`（含 `/esc`、`/resume` 的 abort）仍走通用失败，不是停泊。
- `delivery` 的 **pending** 跨 idle 保留；idle 只清 `userInputZero` 的 interval anchors，claimed 未可见由 reset/audit 报失败并删除。新 run claim 后若没有 `user/message`，A/turn-end/idle 仍能发现并报一次通用失败。turn 因 error/abort 结束时 pending 可能停泊，等下一次唤醒；不额外发失败（错误/中断气泡即异常信号）。

流程：

```text
on input deliver(message, kind):
    // delivery entry 已在 core pre-delivery 步骤登记
    if kind == 'steer':
        rec = delivery.get(message.id)
        if rec != null: rec.steerRunSeq = runSeq   // 必须在 steer 前记录，claim 可能晚于提交
        try: agent.steer(message)
        catch:
            delivery.delete(message.id)
            onUserAnchorDiscarded(message.id)
            enqueue('[插话] 未送入：<原因>')
    else:
        try: agent.followup(message)
        catch:
            delivery.delete(message.id)
            onUserAnchorDiscarded(message.id)
            reportDeliveryFailure()   // 通用失败

on agent/inbox/claimed (main agent):
    rec = delivery.get(message.id)
    if rec == null: return
    rec.claimed = true
    if output.closed: return
    if rec.steerRunSeq != null && status == 'running' && runSeq == rec.steerRunSeq:
        enqueue('[插话] 已进入当前回合')

on session/event user/message source user:
    delivery.delete(message.id)   // 模型可见，投递完成

on agent/inbox/discarded (main agent):
    if delivery.has(message.id): onUserAnchorLost(message.id)

on A 创建 / turn/end / idle:
    auditDeliveryClaims()

on resetOutputState / agent 替换 / backend stop:
    flushDeliveryFailures()
    delivery.clear()

auditDeliveryClaims():
    for id in [...delivery.keys()]:
        if delivery.get(id)?.claimed: onUserAnchorLost(id)   // core 合并成一条通用失败

onUserAnchorLost(messageId):
    if delivery.has(messageId):
        delivery.delete(messageId)
        core.reportDeliveryFailure()   // 不要求正文

flushDeliveryFailures():
    for id in [...delivery.keys()]: onUserAnchorLost(id)
```

- `agent/inbox/claimed` 的三个处理必须在同一 handler 内完成：`pendingAnchors → claimedAnchors`、`delivery.claimed = true`（不删除）→ steer 成功判定；不得先删 delivery。`agent/inbox/discarded` 同理：interval anchor 清理和 delivery 删除/通用失败必须一起做，不能只做一半。§5.1 的锚点生命周期是同一个 handler 的另一半；实现时必须合并为一个 listener，不能拆成两个。
- `onUserAnchorLost` 只表示“这条投递失败/丢失”；core 只需发一次通用 `[发送失败] 消息未送达。`，不区分原因、不列内容。
- `reportDeliveryFailure()` 是 core 的出口：合并范围是**同一个同步回调栈**；状态机一次事件处理里无论调用多少次 `onUserAnchorLost`，core 只 enqueue 一条通用失败。`flushDeliveryFailures()` 对 `delivery` 中所有 unresolved 调一次 `onUserAnchorLost`，同样由 core 合并。
- `auditDeliveryClaims` 只处理 claimed；pending 保留到后续 claim/discard。idle 不清 `delivery`；error/abort 停泊的 pending 等下一次唤醒，不额外发失败。reset/会话切换由 core `flushDeliveryFailures()` 后清空。
- `/esc`、`/resume` 主动丢弃：core 调 `discardQueuedInputs()`（或等价 inbox 删除），有丢失时只发一次通用失败；批量期间抑制逐条 `onUserAnchorLost`，避免多条通用气泡。
- 同一 run 的后续 turn claim：`runSeq` 不变，仍发成功气泡；`turn/start`/`step/start` 不推进 `runSeq`。
- idle 之后新 run claim：`runSeq` 已递增，抑制成功气泡；普通消息写成 `user/message` 后按 status-flow §3.1 作为 idle→running 证据。例外：idle 手动压缩期间收到的消息，即使在新 run 中 claim/可见，也不作为证据，只看该 run 的状态气泡。
- 顺序：claim 在 `preStep`，早于 `step/start`、`turn/end`、`running → idle`；成功气泡在 claim 回调同步入发送链，因此一定在 idle 标记之前。
- 文案保留 `[插话] 已进入当前回合`；“当前回合”指真正领取它的 turn（同一 run 的后续 turn 也算）。
- 与 dsh-tui 的差异：dsh-tui 提交时乐观 toast、claim 时 retire pending，没有二次成功 toast；dsh-imi 的确认更晚、更严格，idle 之后的 claim 不再算成功。这是有意的差异。

已知边界：

- claim 后 `agent/pre-step` reject/rewrite 不会写成 `user/message`；成功气泡可能已经发出。A 创建/`turn/end`/idle 的 `auditDeliveryClaims()` 会发现 claimed 未 visible，core 发一条通用失败。
- 成功气泡自身发送失败：按 `[发送失败]` 处理，不重试。
- `/new`、`/resume`、主 agent 替换：先快照有投递异常的 id，core 合并成一条通用失败，再清 `delivery`；旧消息不再发成功气泡，已入发送链的成功气泡不能撤回。
- 插件晚加载：不重建 `delivery`；attach 前已提交的 steer 不补成功气泡。

## 2. 运行时对象

```text
A = {
  kind: 'assistant', id, turn, step,
  reasoningText, thinkingMs, text,
  toolSegments: ToolSegment[],
  metrics: BlockMetrics,
  deadline, timer, closed,
  targetGenerations?: {      // 可同时命中多个原因
    userInput?: number,
    turn?: number,
  },
}

B = {
  kind: 'tool', id, callId, name, argsRaw,
  result?: ToolResult,
  metrics: BlockMetrics,
  deadline, timer, closed,
}

C = { kind: 'result', id, callId, name, argsRaw, result: ToolResult, metrics: BlockMetrics }

E = { kind: 'attempt', id, reasoningText, text, metrics: BlockMetrics }

N = { kind: 'async', id, source, text, metrics: BlockMetrics }

K = { kind: 'compact', id, phase: 'start' | 'summary', text, metrics: BlockMetrics }

D = { kind: 'status', status: 'idle', text: '[状态变更] idle' }

BlockMetrics = { ttft?, tps? }   // ttft/tps 均为 step 口径；tps 不做 turn 累计

ToolResult = { text, time, isError, error?: { name, code, reason? }, meta? }

ToolSegment = {
  rec: CallRecord,           // callId/name/argsRaw/owner
  result?: ToolResult,       // 晚到/已关闭时不在 A 里，走 C
}

FifoItem = {
  id, kind: 'assistant' | 'tool' | 'result' | 'attempt' | 'async' | 'compact',
  text, metrics: BlockMetrics,
  targetGenerations?: {
    userInput?: number,
    turn?: number,
  },
}

OutputFifo = {
  items: FifoItem[],          // 已渲染；footer 在 flush 时生成
  flushTimer,                 // 生效 interval > 0 的一次性定时器
  timerToken: 0,              // 每次 cancel/重设定时器递增，失效旧 callback
}

IntervalState = {
  configuredSec,              // /output-interval 设置值
  generationCounter: 0,       // 单调递增，用于目标 A 失效
  userInputZero: {
    generation,
    pendingAnchors: Set<MessageId>,  // 已登记，尚未被 agent claim
    claimedAnchors: Set<MessageId>,  // 已 claim，尚未写成 user/message
    visibleAnchors: Set<MessageId>,  // 已成为 user/message，尚未等到目标 A
    targetAId: string | null,
  } | null,
  turnZero: {                 // turn/start 原因
    generation,
    targetAId: string | null,
    open: boolean,             // turn/end 后为 false；空目标若此时关闭则直接结束
  } | null,
  interactionZero: boolean,   // 审批/问答原因
  interactionGeneration: 0,   // 交互 token；reset/idle 后旧 token 失效
  compactionZero: boolean,    // compaction/start..end
  // effectiveSec 派生，不单独存储
}

StatusState = {
  mainAgent: Agent | null,
  status: 'idle' | 'running',
  lastStatus?: 'idle' | 'running',
  runSeq: 0,                  // idle -> running 时递增；§1.3 用
}

DeliveryState = {
  delivery: Map<MessageId, { claimed: boolean, steerRunSeq?: number }>,   // core 输入层维护；§1.3
}

MetricsState = {
  ctxUsed, ctxWindow,
  lastUsage?: { inputTokens, cacheReadTokens?, cacheWriteTokens? },
  latest: BlockMetrics | null,
}

LastError = { turn } | null

OutputState = { closed: boolean }   // 插件退出/backend stop 后置 true

SendChain = { queue: { text: string, resolve: (ok: boolean) => void }[], pumping: boolean }
```

- `effectiveSec() = (userInputZero != null || turnZero != null || interactionZero || compactionZero) ? 0 : configuredSec`。
- `openBlocks` 只含 A/B，按创建顺序；C/E/N/K 创建即完整块；D、实时输出绕过 FIFO。
- A/B/C/E/N/K footer 在 flush 时生成；D、实时输出无 footer。
- `FifoItem.metrics` 是块关闭/创建时的快照；flush 只取最后一块的 tps/ttft，ctx/status 取 flush 时当前值。
- 只有 A 可以成为目标 A（`targetGenerations`）；`targetAId` 只防重复选目标。
- `A.toolSegments` 每个 call 一个 `ToolSegment`；`tool/result` 按 `callId` 回填，render 按 call 顺序输出 `call + result` 单元。
- `OutputState.closed` 只由插件退出/backend stop 置 true；`resetOutputState`（会话切换）不置 closed。
- 指标更新：`assistant/message` 用 `data.stream`/`data.usage` 记录该 step 快照和 `lastUsage`；`request/context` 更新 `ctxWindow`；`step/start` 记 ttft 的 t0。`ctxUsed` 在取值（flush）时优先读 `contextPressure` 投影的 `projectedTokens ?? pressureTokens`，缺失时回退 `lastUsage.inputTokens + (lastUsage.cacheReadTokens ?? 0) + (lastUsage.cacheWriteTokens ?? 0)`；压缩后 flush 自然读到新投影。计算口径见 [状态与底栏](../requirements/status-footer.md)。`metrics.clear()` 清空 `ctxUsed`/`ctxWindow`/`lastUsage`/`latest`。
- `BlockMetrics` 的 `ttft`/`tps` 按 [状态与底栏](../requirements/status-footer.md) §4/§5 口径，从 `assistant/message` 的 `data.stream`（用 `time0 + dt` 重建 record 时间）和 `data.usage.outputTokens` 计算；`latest` 在 A 结算时更新为该 step 快照，C/E/N/K 用 `latestSnapshot()` 取当前/最近值；算不出时省略/`--`。


## 3. 工具调用登记（tool/call）

```text
CallRecord = {
  callId, name, argsRaw,
  owner: { kind: 'A' | 'B', blockId: string },
}

callRegistry: Map<CallId, CallRecord>   // turn/start 或 idle 清理
suppressedCalls: Set<CallId>            // 问卷工具的隐藏调用；与 callRegistry 同生命周期
clearCallRegistry(): callRegistry.clear(); suppressedCalls.clear()

isQuestionnaireTool(name) = name === 'ask_user_question'
```

- 工具调用只以 `tool/call` 为事实源：到达时按 callId 创建记录，`name`/`argsRaw` 取 `tool/call` 的 `name`/`arguments`，创建时即绑定 owner（A 吸收或 B）。
- 问卷工具例外：`ask_user_question` 的 `tool/call` 不创建 CallRecord/owner，只把 callId 放入 `suppressedCalls`；对应的 `tool/result` 先删 `suppressedCalls`，命中后静默返回，不建 C、不告警。
- `tool/result` 用 `data.message.source.callId` 查记录；再用 owner.blockId 找到具体开放块。
- 多个 B 可以同时开放；result 必须绑定到 owner.blockId，不能按“当前 B”或块类型猜测。
- 记录保留到下一个 `turn/start` 或 idle，用于识别晚到结果；之后清理。
- 没有 callId 或查不到记录：孤立 result，只 `logger.warn`，不产生气泡；恢复路径为没有 `tool/call` 的 call 补的合成结果也走这里。
- 查不到记录的孤立 result 不影响 A 的窗口，也不触发 A 提前关闭。
- owner 指向的块已关闭或不在 `openBlocks`：按 C 发送。

## 4. 完整块处理

### 4.1 A：assistant/message

```text
A = createAssistantBlock(data)       // data: { turn, step, message, stream, usage?, interrupted? }
openBlocks.push(A)
A.targetGenerations = {}

// 已 claim 但到 A 仍没有 user/message 的输入，不会产生目标 A
if interval.userInputZero != null
   && interval.userInputZero.claimedAnchors.size > 0:
    for id in interval.userInputZero.claimedAnchors: onUserAnchorLost(id)
    interval.userInputZero.claimedAnchors.clear()
auditDeliveryClaims()
settleUserInputReason()

// 用户输入原因：等所有输入可见/移除后才选目标
if interval.userInputZero != null
   && interval.userInputZero.pendingAnchors.size === 0
   && interval.userInputZero.claimedAnchors.size === 0
   && interval.userInputZero.visibleAnchors.size > 0
   && interval.userInputZero.targetAId == null:
    A.targetGenerations.userInput = interval.userInputZero.generation
    interval.userInputZero.targetAId = A.id

// `turnZero`：与本 turn 的用户消息可见性无关
if interval.turnZero != null
   && interval.turnZero.targetAId == null:
    A.targetGenerations.turn = interval.turnZero.generation
    interval.turnZero.targetAId = A.id

if toolSettleDelayMs == 0:
    pushComplete(close(A))
else:
    A.deadline = now + toolSettleDelayMs
    A.timer = setTimeout(() => pushComplete(close(A)), toolSettleDelayMs)
```

- 内容只取 reasoning/text；全部 reasoning 合并成**一个**思考块，`thinkingMs` 按 [dsh-tui 思考计时](../research/dsh-tui-thinking.md) 的累计活跃区间口径，用 `data.stream` 重建（与 dsh-tui 本地 wall clock 可能有少量偏差；算不出省略）；多个 text 按顺序合并。
- A 的展示内容由 reasoning/text 和非问卷 `tool/call` 工具段组成；工具段只由窗口内、同一 turn/step 的非问卷 `tool/call` 创建；问卷工具不建工具段；没有 `tool/call` 的恢复合成结果按孤立 result 丢弃。
- 渲染顺序：思考、正文、按 call 顺序的 `call + result`；`A.toolSegments` 每个 call 一项，没结果的只渲染调用头，晚到/已关闭走 C。
- `now = Date.now()`，`deadline = now + toolSettleDelayMs`；即使没有 tool-call 也启动窗口。`toolSettleDelayMs = 0` 时 A/B 立即关、随后 result 走 C。
- A 在 idle、下一个 `step/start`、下一个 `turn/start`、窗口超时时关闭；`turn/end` 不提前关闭。
- A 渲染为空（`/show-*` 后无可见内容）时关闭阶段丢弃；`/show-*` 只影响 render，不改变创建/窗口/目标/入队；工具段先 `/show-tools` 后 `/show-tools-result`。
- 用户输入目标只在 pending/claimed 为空、visible 非空、尚无目标时选；claimed 后没有 `user/message` 由 A 创建或 `turn/end` 按丢失清理（pre-step reject/rewrite 无 discarded，见 [压缩、inbox 与错误事件](../research/dsh-compaction-events.md) §3）。
- `turnZero` 目标独立选；同一个 A 可带两个 generation；目标变空时清 `targetAId`、等下一 A，不恢复 interval；旧 generation 的目标晚发不会恢复原因。
- A 的 `metrics` 取该 step 的 ttft/tps，没有则 footer 显示 `--`。

### 4.2 tool/call

```text
if isQuestionnaireTool(data.name):
    suppressedCalls.add(data.callId)   // 不建 A 段/B/CallRecord；结果到达时静默忽略
    return

if A 开放 && data.turn == A.turn && data.step == A.step && now < A.deadline:
    rec = createRecord(data, { kind: 'A', blockId: A.id })
    callRegistry.set(data.callId, rec)
    A.toolSegments.push({ rec, result: null })
else:
    if A 开放:
        if now < A.deadline: logger.warn('tool/call outside A window', { turn: data.turn, step: data.step })
        pushComplete(close(A))
    B = createToolBlock(data)
    rec = createRecord(data, { kind: 'B', blockId: B.id })
    callRegistry.set(data.callId, rec)
    openBlocks.push(B)
    if toolSettleDelayMs == 0:
        pushComplete(close(B))
    else:
        B.deadline = now + toolSettleDelayMs
        B.timer = setTimeout(() => pushComplete(close(B)), toolSettleDelayMs)
```

- 吸收判断用 `tool/call` 自己的 `turn/step` + A 的 deadline，不依赖 timer 回调；`CallRecord` 创建时即绑定 owner，不存坐标。
- 窗口外每个非问卷 call 独立成 B；多个 B 按创建顺序关闭/FIFO（result 模型顺序 + deadline 单调），不能按 result 到达顺序或“当前 B”重排。
- B 的 render 先过 `/show-tools`：call 不可见时丢弃；可见时 `/show-tools-result` 只过滤结果段，仍保留调用头。
- B 的 `now`/deadline/timer 同 A；`toolSettleDelayMs` 不受 interval 原因影响；`metrics` 在创建时记录当前/最近快照。

### 4.3 tool/result

```text
if suppressedCalls.delete(callId):
    return                            // 问卷工具结果；不建 C、不告警

rec = callRegistry.get(callId)
if rec == null:
    logger.warn('orphan tool/result', { callId, turn, step })
    return

block = findOpenBlock(rec.owner.blockId)

if block?.kind == 'A':
    if now < block.deadline:
        seg = block.toolSegments.find(s => s.rec.callId == rec.callId)
        if seg != null:
            seg.result = result
        else:
            logger.warn('tool result without segment', { callId, turn, step })
            pushComplete(createC(rec, result))
    else:
        pushComplete(close(block))
        pushComplete(createC(rec, result))
else if block?.kind == 'B':
    if now < block.deadline:
        block.result = result
        pushComplete(close(block))
    else:
        pushComplete(close(block))
        pushComplete(createC(rec, result))
else:
    pushComplete(createC(rec, result))
```

- A 的 result 在窗口内按 `callId` 回填；A 已关闭/窗口已过/找不到 segment（告警）则走 C。
- B 的 result 到达即关闭 B；B 已关闭或窗口已过则走 C。
- 查不到记录的孤立 result 在开头直接返回；不创建 C，也不影响 A 的窗口/目标。恢复路径为没有 `tool/call` 的 call 补的合成结果也按此处理。
- `ToolResult` 从 `tool/result` 的 `message`/`error`/`meta` 构造：`text` 取结果文本、`isError` 取 `message.isError`、`error` 保留 `name/code/reason`。错误渲染按 [工具与渲染](../requirements/tools-and-rendering.md) 优先用 `error` 拼 `name: code — detail`（`detail` 取 `error.reason`）；`name`/`code`/`detail` 任一缺失时回退结果文本，结果文本也为空时用 `（未知错误）`。
- C render 先过 `/show-tools`：call 不可见时不渲染（不能只发 `（无输出）`）；call 可见但 result 被过滤时为空；只有 call 可见、非错误且结果文本 trim 为空才渲染 `（无输出）`；错误文本按上述字段级回退规则，不按整个 `error` 对象是否存在判断。
- `createC(rec, result)` 必须用 `metrics.latestSnapshot()` 填充 `metrics`；C 的 footer 指标取创建时当前/最近值。
- 问卷工具：`isQuestionnaireTool(name)` 命中时在 `tool/call` 只把 callId 放入 `suppressedCalls`，不建 A 工具段/B/CallRecord；对应的 `tool/result` 先看 `suppressedCalls`，命中后删除并静默返回，不建 C、不告警。A 仍可因正文/其它工具成为目标 A；只有问卷调用的 A 按空块规则丢弃。`suppressedCalls` 与 `callRegistry` 一起在 `turn/start`、idle、reset 清理。

### 4.4 E：assistant/attempt

```text
E = renderAttempt(data.stream)
if E 渲染后可见内容非空: pushComplete(E)
else: skip
```

- E 不创建 timer，不进入 `openBlocks`，不吸收工具。
- E 没有特殊 idle 规则：作为普通完整块参与 idle 聚合；E-only idle 时按 FIFO 规则折 idle footer。
- E 不参与目标 A，也不改变 interval 原因。
- 生效 interval 0 下 E 立即 flush；>0 下 E 进入 FIFO，可能被聚合。
- E 的指标快照取创建时的当前/最近值；可见内容按 `/show-thinking` 过滤后的 render 结果判断。

### 4.5 N：异步通知

```text
on async user/message:
    if source not in whitelist: return
    text = renderAsyncNotice(message)
    if text.trim() empty: return
    N = { kind: 'async', id: `async:${message.id}`, text, metrics: metrics.latestSnapshot() }
    pushComplete(N)              // 普通 FifoItem；无 targetGenerations
```

- N 在 `user/message` 回调里同步 `pushComplete`，不得 `await` 后再入队；只走 FIFO，不做实时旁路。
- N 不创建 timer，不进入 `openBlocks`，不吸收工具，不改变 interval 原因/目标。
- N 的 footer 在 flush 时生成，状态取 flush 参数。
- N 在 idle 聚合气泡里时位于 idle footer 上方。
- N 的 `user/message` 在 `step/start` 之后；此时 `openBlocks` 为空，N 入 FIFO 后排在更早的块之后。
- N 不恢复 `userInputZero`/`turnZero`/`interaction`/`compactionZero`；不消耗任何原因的目标 A；N 在生效 0 下立即 flush 是普通块行为。
- N 与实时命令没有稳定先后；运行中的 N 可能需要等待下一次 flush，唤醒型 N 依赖 `turn/start` 的临时零间隔立即 flush。
- N 的指标取创建时快照；是聚合最后一块时 footer 用该快照。
- N 的来源过滤见第 6 节；格式/20 行截断见 [工具与渲染](../requirements/tools-and-rendering.md)。

### 4.6 K：压缩开始块与压缩摘要块

```text
makeCompactStart(data):
    return { kind: 'compact', id: nextId(), phase: 'start', text: `[压缩] 已开始压缩。`, metrics: metrics.latestSnapshot() }

makeCompactSummary(summaryText):
    return { kind: 'compact', id: nextId(), phase: 'summary', text: `[压缩摘要]\n` + summaryText, metrics: metrics.latestSnapshot() }   // summaryText 已是非空 render 结果
```

- `compaction/start` 创建 K_start；`compaction/summary` 创建 K_summary。两者都是普通 FifoItem，
  没有 `targetGenerations`；正常路径按 `session/event` 的 seq 顺序处理，K_start 先入 FIFO；晚加载例外见下条。
- K_start 总是生成；K_summary 仅在 `showCompact`（`/show-compact`）为 on 且
  `render(data.summary).trim()` 非空时生成。前缀 `[压缩摘要]` 不算摘要内容，空摘要不能只发前缀。
- K_summary 从 `compaction/summary.summary` 渲染；不显示随后的 `compact-checkpoint`
  `user/message`，避免同一摘要重复。
- K_start/K_summary 不创建 timer，不进入 `openBlocks`，不吸收工具，不参与目标 A，不改变 interval 原因。
- `K_summary` 只显示，不结束压缩零间隔；interval 由 `compaction/end` 恢复；缺失 end 时见 5.5/5.7/5.11 的兜底。
- 两者 footer 都在 flush 时生成。
- 压缩期间临时零间隔生效（相关原因进入 active），flush 时机见 5.10。
- 指标取创建时的当前/最近值；是聚合最后一块时 footer 使用该快照。
- `compaction/summary` 是 log-only 事件；`compaction/prune` 不显示。
- `compaction/start.turn = null` 时按 idle 手动压缩处理：没有 turn 目标；K 块 footer 取当前 status（通常 `idle`），但不构成 idle 标记、不发 D。
- `compaction/summary` 与 `compaction/start` 按 seq 顺序到达，不做 id 配对；插件晚加载错过 start 时仍显示 attach 之后到达的 K_summary，但不补 K_start，也不建立压缩零间隔。

## 5. Interval 状态机与 OutputFifo

### 5.1 原因、生效值与锚点

```text
// userInputZero / turnZero / interactionZero / compactionZero 各自贡献 0/1
effectiveSec():
    return (interval.userInputZero != null
        || interval.turnZero != null
        || interval.interactionZero
        || interval.compactionZero) ? 0 : interval.configuredSec
```

- 原因集合可以叠加；集合非空时生效 interval 为 0，最后一个原因清除后恢复 `configuredSec`。
- 同一类原因重复触发只更新自身状态（用户输入的 generation/anchors/target，`turnZero` 的 generation/target，交互的 token，压缩的置位），不新增计数。
- `configuredSec` 只由 `/output-interval` 修改；`onUserInput`、`turn/start`、交互开始/结束、压缩开始/结束、idle 都不改配置值。

```text
activateUserInputZero(opts):
    u = interval.userInputZero
    if u != null:
        u.generation = ++interval.generationCounter
        u.targetAId = null
    else:
        interval.userInputZero = {
            generation: ++interval.generationCounter,
            pendingAnchors: new Set(),
            claimedAnchors: new Set(),
            visibleAnchors: new Set(),
            targetAId: null,
        }
        u = interval.userInputZero
    if opts?.pendingAnchor:
        u.pendingAnchors.add(opts.pendingAnchor)
    cancelFlushTimer()

activateTurnZero():
    t = interval.turnZero
    if t != null:
        t.generation = ++interval.generationCounter
        t.targetAId = null
        t.open = true
    else:
        interval.turnZero = {
            generation: ++interval.generationCounter,
            targetAId: null,
            open: true,
        }
    cancelFlushTimer()
```

- 每次用户输入只推进 `userInputZero.generation`；每个 `turn/start` 只推进 `turnZero.generation` 并置 `open = true`。两者互不覆盖。
- `pendingAnchors`/`claimedAnchors` 在 active 状态下保留；新的用户输入不会丢掉尚未可见的消息。
- `clearUserInputZero()`：仅清除用户输入原因；其它原因不受影响。
- `clearTurnZero()`：仅清除 `turnZero`；其它原因不受影响。
- `clearCompactionZero()`：`compactionZero = false`；仅清除压缩期间临时零间隔，其它原因不受影响。
- `resetIntervalReasons()`：先对 `userInputZero.claimedAnchors` 中的每个 id 调用 `onUserAnchorLost(id)`（core 合并成一条通用失败），再清空四个原因（`userInputZero = null`、`turnZero = null`、`interactionZero = false`、`compactionZero = false`）、`interactionGeneration++`、取消 output timer；不改 `configuredSec`。`delivery` 中的 pending 不清，claimed 由 `onUserAnchorLost` 删除。

锚点生命周期：

```text
on agent/inbox/claimed:
    // delivery entry 标记 claimed（见 §1.3），不删除
    if agent == status.mainAgent && interval.userInputZero != null:
        if interval.userInputZero.pendingAnchors.delete(message.id):
            interval.userInputZero.claimedAnchors.add(message.id)

on session/event user/message source user:
    // delivery.delete(message.id)（见 §1.3）
    // 模型可见；同时防御 claimed 事件缺失；只认已登记的输入 id
    if interval.userInputZero != null:
        known = interval.userInputZero.pendingAnchors.delete(message.id)
            || interval.userInputZero.claimedAnchors.delete(message.id)
        if known:
            interval.userInputZero.visibleAnchors.add(message.id)

on agent/inbox/discarded:
    // delivery.delete + 通用失败（见 §1.3）
    if agent == status.mainAgent && interval.userInputZero != null:
        removed = interval.userInputZero.pendingAnchors.delete(message.id)
            || interval.userInputZero.claimedAnchors.delete(message.id)
        if removed: settleUserInputReason()

onUserAnchorDiscarded(messageId):
    // core 已删除 delivery；输出状态机只清 anchors；可见提示由 core 在调用点发（见 §1.3）
    if interval.userInputZero != null:
        removed = interval.userInputZero.pendingAnchors.delete(messageId)
            || interval.userInputZero.claimedAnchors.delete(messageId)
        if removed: settleUserInputReason()

settleUserInputReason():
    if interval.userInputZero != null
       && interval.userInputZero.pendingAnchors.size === 0
       && interval.userInputZero.claimedAnchors.size === 0
       && interval.userInputZero.visibleAnchors.size === 0
       && interval.userInputZero.targetAId == null:
        clearUserInputZero()
```

- `agent/inbox/claimed` 只把消息从 `pendingAnchors` 移到 `claimedAnchors`，不直接满足目标；同一 id 的 `user/message` 只对已登记 id 生效，移入 `visibleAnchors` 才表示模型可见。
- 同一 `agent/inbox/claimed` 还要把 `delivery` entry 标记 `claimed = true`，不要删除；`user/message` 由 core 删除 delivery；`discarded` 由 core 删除 delivery 并报一次通用失败；`onUserAnchorDiscarded` 由 core 删除 delivery 后调用，状态机只清 anchors；提示由 core 在调用点发。
- 已 claim 但到该 step 的 `assistant/message` 前仍没有 `user/message` 的输入，不会产生目标 A：创建 A 时清掉 `claimedAnchors`；如果还有 `visibleAnchors`，用户输入原因继续等 A；只有三者都空且没有目标时才结束。
- `turn/end` 时仍未出现的 `claimedAnchors` 和 `visibleAnchors` 都清除：本轮不能再选新的目标 A。如果已有目标 A（`targetAId` 非空），保留该目标等它发送/变空；`pendingAnchors` 可留到下一个 turn。
- 消息在 claim 前被移除时由 `agent/inbox/discarded` 清理；core 投递失败时调用 `onUserAnchorDiscarded`。两者都要同时更新两侧：core 删除 delivery，状态机清 pending/claimed anchors；可见提示由 core 在调用点发（steer 同步拒绝发未送入，其它发通用失败，core 可合并）。只有确实移除了某个 pending/claimed id 时才调用 `settleUserInputReason()`，无关的 discarded 不能清掉仍在等待 A 的用户输入原因。
- 用户输入原因的目标 A 只在 `pendingAnchors` 和 `claimedAnchors` 都为空、且 `visibleAnchors` 非空时选；多个用户消息时，等所有仍等待的消息都可见或移除。
- `settleUserInputReason()` 只在 `pendingAnchors`、`claimedAnchors`、`visibleAnchors` 都为空且没有 `targetAId` 时清除；只要还有已可见输入在等 A，就保持用户输入原因。
- 目标 A 发送后整个 `userInputZero` 清除，`visibleAnchors` 随之丢弃；可见输入和丢失输入同时存在时，丢失清理不能误清可见输入的等待状态。

```text
applyEffectiveInterval(status):
    cancelFlushTimer()
    if fifo.items.length == 0: return
    if effectiveSec() == 0:
        flush(status)            // flush 会清空 FIFO
    else:
        ensureFlushTimer()
```

- `applyEffectiveInterval` 用于交互开始/结束、压缩开始/结束、`/output-interval` 设置后和用户输入激活。
- `flush` 会 `splice(0)` 整个 FIFO；flush 后 FIFO 为空，不需要再补 timer。
- 锚点丢失（`agent/inbox/discarded` / `onUserAnchorDiscarded`）或目标 A 变空导致的清因不单独调用 `apply`：生效 0 时每个 `pushComplete` 已立即 flush，FIFO 为空；若清因发生在边界 drain 中，由该边界的 `step/start`/`turn/start`/idle 逻辑统一 flush 或 ensure timer。
- `turn/start` 先 drain 再 flush，见 5.5。

### 5.2 OutputFifo、pushComplete 与 flush

```text
pushComplete(item):
    if item == null: return
    if item.text.trim() empty: return
    fifo.items.push(item)
    if effectiveSec() == 0:
        flush(status)
    else:
        ensureFlushTimer()

flush(flushStatus):
    cancelFlushTimer()
    if fifo.items.empty: return false
    batch = fifo.items.splice(0)
    last = batch[batch.length - 1]
    text = batch.map(item => item.text).join('\n\n')
    enqueue(text + '\n' + footer(flushStatus, metrics.currentCtx(), last.metrics))   // footer() 不带前导换行

    if interval.userInputZero != null:
        targetSent = batch.some(item =>
            item.targetGenerations?.userInput === interval.userInputZero.generation)
        if targetSent:
            clearUserInputZero() // FIFO 已空；effective 变化不需要 timer

    if interval.turnZero != null:
        targetSent = batch.some(item =>
            item.targetGenerations?.turn === interval.turnZero.generation)
        if targetSent:
            clearTurnZero()
    return true

cancelFlushTimer():
    fifo.timerToken++
    if fifo.flushTimer != null:
        clearTimeout(fifo.flushTimer)
        fifo.flushTimer = undefined

ensureFlushTimer():
    sec = effectiveSec()
    if sec <= 0 or fifo.flushTimer != null or fifo.items.empty: return
    token = ++fifo.timerToken
    fifo.flushTimer = setTimeout(() => {
        if (token !== fifo.timerToken) return   // 已取消/已被新 timer 取代
        fifo.flushTimer = undefined
        flush(status)                            // 取触发时当前 status
    }, sec * 1000)
```

- 目标 A 在 flush 入发送链之后才算“发送”；清除对应原因发生在 enqueue 之后。
- 只有 `targetGenerations` 中 generation 匹配的原因才恢复；旧目标在 FIFO 里也不会误恢复。
- `trim` 只用于空块判定，不改写块文本；保留原始缩进/换行。
- 同一个 A 可以同时携带 `userInput` 和 `turn` 目标；flush 时分别判断并结束各自原因。
- 取消/重设 output timer 必须递增 `timerToken`；timer callback 先校验 token，防止已取消或已过期的 callback 提前 flush 新 FIFO。
- reset 必须先把旧 A/B 标记 `closed` 再清空 `openBlocks`；A/B timer callback 即使已排队，`close()` 也只能 no-op。
- 聚合 footer 的 tps/ttft 取 batch 最后一项的 `metrics`；ctx 取 flush 时的当前值；status 取 `flushStatus`。`footer(...)` 返回不含前导换行的文本，flush 在正文和 footer 之间只加一个 `\n`。
- 最后一项没有指标时 tps/ttft 显示 `--`；不读取更晚 step 的指标。
- 指标 footer 为 A/B/C/E/N/K 生成；D 不走这里。
- `flush` 的 status 由调用点决定：普通 interval timer 取触发时当前 `status`（正常运行时为 `running`）；手动压缩 K 可能取到 `idle`。idle 标记由触发事件决定（5.7/需求 status-flow §6），不能只看 footer。
- `turn/start`、用户输入、交互、`/output-interval`、`step/start` 触发的 flush 都是“生效 0 立即 flush”的实例；idle 是唯一特殊类型。

### 5.3 close、drain 与 step/start

```text
close(block):
    if block.closed: return null
    block.closed = true
    cancel(block.timer)
    remove from openBlocks
    rendered = render(block)
    if rendered.trim() empty:
        if block.kind == 'assistant':
            userInputTargetCleared = false
            if block.id == interval.userInputZero?.targetAId:
                interval.userInputZero.targetAId = null   // 空目标 A 跳过，等下一 A
                userInputTargetCleared = true
            if block.id == interval.turnZero?.targetAId:
                interval.turnZero.targetAId = null
                if !interval.turnZero.open:
                    clearTurnZero()       // turn/end 后目标 A 才变空，T 结束
            if userInputTargetCleared:
                settleUserInputReason()   // turn/end 后 visible 已清时，空目标直接结束原因
        return null
    item = { id: block.id, kind: block.kind, text: rendered, metrics: block.metrics }
    if block.kind == 'assistant' && block.targetGenerations != null:
        item.targetGenerations = { ...block.targetGenerations }
    return item

drainOpenBlocks():
    for block in [...openBlocks] (creation order):
        item = close(block)
        if item: fifo.items.push(item)

on step/start:
    warnIfOpenB()
    drainOpenBlocks()
    if effectiveSec() == 0:
        if fifo.items.length > 0: flush('running')
    else if fifo.items.length > 0:
        ensureFlushTimer()
```

- `step/start` 在生效 >0 时也必须确保 FIFO 有 timer；否则 drain 进来的块会一直等。
- 生效 0 时边界块立即 flush，不允许跨 step 聚合。
- 目标 A 可能在 drain 批次中；flush 时按 `targetGenerations` 分别判定用户输入/`turnZero` 原因。
- 目标 A 渲染为空时清对应原因的目标；用户输入原因若仍有 `visibleAnchors`，下一 A 可再成为目标；若 `visibleAnchors` 已因 `turn/end` 清空，`settleUserInputReason()` 会结束已无等待的用户输入原因。
- `turnZero` 在 `turn/end` 后标记 `open = false`；如果目标 A 之后才渲染为空，`close()` 直接清 `turnZero`，不再等下一 A。
- A/B 的 timer 取消，块按创建顺序进入 FIFO。
- 一次 `drainOpenBlocks` 关闭多个 A/B 时，它们按创建顺序进入 FIFO；`step/start` 在生效 0 时一次 flush，生效 >0 时 ensure timer。`turn/start`/idle 的边界规则见 5.5/5.7。正常最多一个 A，多个 B 是异常。
- `step/start` / `turn/start` 时仍有开放 B 属于异常：`warnIfOpenB()` 记录 warning，随后按创建顺序关闭。`step/start` 在生效 0 时边界 flush footer 是 `running`，生效 >0 时只入 FIFO、按 timer/idle 规则；`turn/start` 会激活 `turnZero` 并以 `running` footer flush，见 5.5。
- `drainOpenBlocks` 遍历 `openBlocks` 快照；`close` 会从 `openBlocks` 删除，不能边遍历边删。
- N 的 `user/message` 在 `step/start` 之后写入；此时 `openBlocks` 已空，N 追加在 FIFO 尾部。

### 5.4 用户输入触发

```text
onUserInput(messageId):
    activateUserInputZero({ pendingAnchor: messageId })
    applyEffectiveInterval(status)
```

- 临时零间隔从 `imi_core_input()` 判定为会作为 steer/followup 投递的普通消息时开始，不是从 claim/可见开始；命令/skill/交互答案不调用 `onUserInput`。
- 激活时先推进 generation、清空旧目标，再 apply flush；不关闭 A/B。
- 用户消息 id 由 core 在投递前传入；不能投递后补注册。
- claim 后 pre-step reject/rewrite 导致没有 `user/message`：在该 step 的 A 或 `turn/end` 按丢失处理；已丢弃的消息不追溯已产生的 A，之后的第一个满足条件的 A 重新成为目标。
- 如果 core 只能传纯文本，需改成先创建 `UserMessage` 拿 id 再投递；会话创建/投递失败时 core 调 `onUserAnchorDiscarded` 并 `reportDeliveryFailure()`（delivery 已在 core pre-delivery 步骤登记，core 负责删除），失败后无 agent 则 `resetOutputState`。

### 5.5 `turn/start`

```text
on session/event turn/start:
    interval.compactionZero = false  // 缺失 end 的兜底
    activateTurnZero()
    warnIfOpenB()
    drainOpenBlocks()
    flush('running')
    clearCallRegistry()
```

- 进入新 turn 时清掉残留的 `compactionZero`：DSH session 格式保证开放压缩不跨 `turn/start`；手动压缩由 maintenance 阻止新 turn，automatic compaction 在 pre-step/request 内完成、在本事件之后才开始。因此这里仍 active 只可能是缺失 end 的异常/截断状态，清掉是防御。证据见 [压缩、inbox 与错误事件](../research/dsh-compaction-events.md) §2.4。
- 每个主 agent 的 `turn/start` 触发的是 `turnZero`，不是 `userInputZero`；两者独立叠加。
- `turnZero.generation` 前进，旧目标失效；用户输入的 `pendingAnchors`/`claimedAnchors` 和 generation 保留。
- 激活 flush 发出上一 turn 的 A 时，按 A 的 `targetGenerations` 清理用户输入原因；旧 `turnZero` 目标已因 generation 前进失效，不消耗本次 turn 的目标。
- 新 turn 的第一条 A 是 `turnZero` 目标；用户输入原因仍按自己的可见锚点等待，可能与同一个 A 同时命中。
- 异步消息唤醒产生 `turn/start` 时，N 不恢复；新 turn 的 `turnZero` 目标仍等首条 A。唤醒型 N 在后续 step 写入时 `turnZero` 已 active，作为普通块立即 flush；实时性来自零间隔，不是这次激活 flush。
- `turn/end` 不 flush；最后一个 turn 留给 idle 折 footer。

### 5.6 `turn/end`

```text
on turn/end:
    // 第 7 节：错误按 turn 去重，仅 reason.kind == 'error' 时兜底；不 return，继续锚点清理
    if data.reason.kind == 'error' && (lastError == null || lastError.turn < data.turn):
        sendRealtimeError()
        lastError = { turn: data.turn }

    if data.reason.kind == 'blocked':
        pending = [...delivery.values()].some(rec => !rec.claimed)
        if pending: sendRealtime('[发送失败] 消息可能未送达。')   // 不清 pending；claimed 的“未送达”仍由 audit 另发

    if interval.userInputZero != null:
        for id in interval.userInputZero.claimedAnchors: onUserAnchorLost(id)
        interval.userInputZero.claimedAnchors.clear()  // 本轮没有变成 user/message
        interval.userInputZero.visibleAnchors.clear()  // 本轮不能再选新的目标 A
        settleUserInputReason()       // targetAId 非空时保留，等已产生的 A 发送/变空
    auditDeliveryClaims()
    if interval.turnZero != null:
        if interval.turnZero.targetAId == null:
            clearTurnZero()        // 本轮已不可能再产生目标 A
        else:
            interval.turnZero.open = false  // 目标 A 已产生但未发送，等它发送/变空
```

- 不关闭 A，不 flush；除 blocked pending 的实时 `消息可能未送达` 外不发气泡。
- 如果后面是 `turn/start`，由它 drain + flush。
- 如果后面是 idle，由 idle 折 footer。
- 清掉本轮已 claim 但没有变成 `user/message` 的输入，并清掉 `visibleAnchors`：本轮不能再选新的目标 A。
- claimed 未可见按丢失移除；pending 保留到下一 turn；与需求 3.2.2.2 的 `turn/end` 规则一致。
- 清理 claimedAnchors 前，对每个 id 调用 core 的 `onUserAnchorLost(id)`；core 按 no-silent-drop 发未送达。不能静默清掉。
- 如果已有目标 A（`targetAId` 非空），保留该目标，等它发送或变空；目标 A 发送后清除用户输入原因，目标 A 变空则由 `close()` 清目标并 `settleUserInputReason()`（没有 pending/claimed/visible 时结束）。
- `pendingAnchors` 没有变动，可以留到下一个 turn；它们尚未被 agent claim。
- `turn/end` 为 `blocked` 且 `delivery` 仍有 pending 时，发一条实时 `[发送失败] 消息可能未送达。`，不清理 pending、不改锚点/原因；每个 blocked turn 最多一条。该提示是独立实时提示，不参与 per-message 失败合并；claimed 的 `消息未送达` 仍由 `auditDeliveryClaims` 另发。
- 如果 `turnZero.targetAId == null`，本轮已不可能再产生目标 A，结束 `turnZero`；目标 A 已产生（openBlocks/FIFO 中）时保留并标记 `open = false`，等它发送；如果它随后渲染为空，`close()` 直接结束 `turnZero`。
- 先按第 7 节处理 `turn/end` error：只有 `reason.kind == 'error'` 才可能补发固定错误气泡；同一个 turn 只发一条，错误去重按 turn；正常情况下 `agent/error` 已先实时发送，这里只是没有观察到 `agent/error` 时的兜底。错误处理不得 `return`，后面的锚点/原因清理仍要执行。该逻辑与 §7 是同一段实现，只保留一份；本节代码块只说明顺序。

### 5.7 idle

> 需求层的状态证据、最后状态气泡与 idle 标记见 [status-flow](../requirements/status-flow.md) §1/§2/§4；本节是其实现。

`agent/status` 只在状态变化时到达；`running` 只更新 `status`/`lastStatus`，`idle` 进入本节。重复状态由 `lastStatus` 去重，`pin()` 已初始化。

```text
on idle -> running:
    if lastStatus == 'running': return
    status = 'running'
    lastStatus = 'running'
    runSeq++                 // 新 run；steer 成功确认按此区分
```

`cancelOutputTimers()` 取消所有开放 A/B 的 timer，不关闭块；随后由 `drainOpenBlocks()` 关闭。

```text
on running -> idle:
    if lastStatus == 'idle': return
    status = 'idle'
    lastStatus = 'idle'
    resetIntervalReasons()     // 清除 userInputZero/turnZero/anchors/target、interaction、compactionZero；delivery 不清
    auditDeliveryClaims()      // 跨 run 的 claimed 未可见在这里补报；delivery 不清
    cancelOutputTimers()       // A/B 的工具窗口，不动审批/问卷
    hadB = openBlocks.some(b => b.kind == 'tool')
    if hadB: logger.warn('tool block still open at idle', ...)
    drainOpenBlocks()          // 关闭 A/B 入 FIFO，不自动 flush
    cancelFlushTimer()

    if hadB:
        flush('running')       // B 异常：不能拿 idle footer
        enqueue(D.text)
    else:
        if !flush('idle'):
            enqueue(D.text)

    clearCallRegistry()
```

- idle 强制恢复：无论目标 A 是否已经发送、flush 是否包含目标 A，都在 idle 时清除所有临时零间隔原因。
- `resetIntervalReasons()` 清除 claimedAnchors 前，对未可见的 id 调用 core 的 `onUserAnchorLost(id)`；随后 `auditDeliveryClaims()` 处理不在 interval anchors 里的跨 run claimed；`delivery` 的 pending 保留。idle 不是静默丢弃。error/abort 停泊的 pending 等下一次唤醒；不额外发失败（错误/中断气泡即异常信号）。
- idle 先 reset 再 drain/flush；目标 A 的 tag 仍在 FIFO 项里也不会恢复（`userInputZero`/`turnZero` 已空）。
- 正常 idle 时没有开放 B；`hadB` 是异常防御。
- 问卷工具的 `tool/call` 不建 B，因此不会进入 `hadB`/`warnIfOpenB`；问卷结果也不建 C。
- 如果 FIFO 非空：flush idle，不发 D（不区分 FIFO 里的块类型）。
- 如果关闭后 FIFO 为空：发 D。
- 如果 A+B 都开放（异常）：全部 running 入 FIFO，flush running，再发 D。
- D 只保证是本轮输出最后；异步 N 可以出现在 D 之后。
- idle 前产生的 N 要么已是独立气泡，要么在本 idle 气泡 footer 上方，不会排到 idle 标记之后；idle 后产生的 N 属于后续 run。N 在 idle 气泡 M2 里时，对 M2 是之前、对上一个 idle M1 仍是之后。
- 正常的 `running → idle` 且发送成功时，每个 run 恰好一个 idle 标记：`flush('idle')` 成功或 D；reset/agent dispose/send 失败不保证。
- idle 标记只由本分支的 idle flush 或 D 产生；手动压缩 K 的 idle footer 不算 idle 标记。
- **idle 手动维护（compaction）**期间 public status 保持 idle，但不发 `running → idle`；因此本状态机不在维护开始时强制恢复，纯 idle 手动压缩缺失 end 时本分支也不会被触发。压缩零间隔的清理点是 `compaction/end`、下一条 `turn/start`（5.5）、reset；本条 `running → idle` 只覆盖 running 中的压缩，idle 手动压缩没有这个事件。

### 5.8 `/output-interval`

```text
setOutputInterval(sec):
    configuredSec = sec
    applyEffectiveInterval(status)
```

- 只改配置值，**不清除** `userInputZero`/`turnZero` 的目标或锚点，也不清除 `interactionZero`/`compactionZero`。
- 设置后按当前生效 interval 处理 FIFO：
  - 生效 0：取消 timer，flush 当前 FIFO；仍在工具窗口的 A/B 不强制关闭。
  - 生效 >0：取消旧 timer；不立即 flush；FIFO 非空时按新间隔启动 timer。
- 如果生效 0 的 flush 恰好发送了目标 A，按 A 的 `targetGenerations` 清除对应原因；如果还有其它临时零间隔原因 active，继续保持 0；否则使用新的配置值。
- 命令回复本身走实时输出，进入发送链；不进入 FIFO。命令回复在 `setOutputInterval` 之后入队；若 `setOutputInterval` 立即 flush 了待聚合正文，回复排在这些正文之后。

### 5.9 审批/问答

```text
onInteractionStart():
    token = ++interval.interactionGeneration
    interval.interactionZero = true
    applyEffectiveInterval(status)   // 取消 timer、flush FIFO；prompt 随后实时发送
    return token

onInteractionEnd(token):
    if token != interval.interactionGeneration: return
    if !interval.interactionZero: return
    interval.interactionZero = false
    applyEffectiveInterval(status)

core 发送交互提示(prompt, kind)：   // kind: 'approval' | 'question' | 'guidance'
    ok = await sendRealtime(prompt)
    if token != interval.interactionGeneration || !interval.interactionZero:
        return          // 回答/取消/idle/reset 已先到：晚到的提示结果不再改变交互
    if !ok:
        onInteractionEnd(token)
        // fail-closed：审批 unavailable/cancelled；问卷整批跳过
        // 用户只看到通用 `[发送失败] 消息未送达。`，不另发结果文案
    else if kind != 'guidance':
        // 正式题目提示（首次/无效审批重答/问卷翻页或回上一页重发）：启动/继续答案等待与超时
    else:
        // 指导气泡：不改变当前页/答案，也不启动/重置超时
```

- 审批（含 plan review）/用户提问真正需要用户输入时开始；自动允许的审批不经过这里。
- `onInteractionStart` 只建立 interaction 原因；提示必须用 `sendRealtime` 并 await 结果。交互仍 active 时，false/throw/`output.closed` 都按 fail-closed 结束，不等到超时；重发提示同样处理。
- 交互超时从正式题目提示发送成功（`ok == true`）后开始；提示还在发送链排队时不应提前超时。指导气泡即使发送成功也不进入正式题目分支：不改变当前页/答案，也不启动或重置超时。
- 允许回答/取消与提示发送结果竞态；不额外排队/串行化，以先到的回答/取消为准，晚到结果在 active 检查处忽略。
- 晚到提示结果不再 fail-closed；如果该提示最终 `send` 失败，§8 发送链仍会补通用失败，属于发送层行为，不改变交互结果。
- 提示走实时输出；A/B 的关闭仍按 4.1/4.2，不因交互开始新增 close 条件。补充：A 还在工具窗口时不在 FIFO，提示可能先出现；这是自然结果，不是新规则。
- 开始时不设置目标 A，也不改 `userInputZero`/`turnZero`；如果 flush 发送了已有目标 A，按 `targetGenerations` 清除对应原因，interaction 仍保持 0。
- 结束条件：回答、取消、超时、fail-closed。
- 结束时清除 interaction；如果还有其它临时零间隔原因 active，继续保持 0，`apply` 会 flush FIFO（可能发送目标 A）；否则恢复配置值，FIFO 非空则启动 timer。
- 结束 flush 如果发送了目标 A，目标原因清除后 `effectiveSec()` 自然按派生规则重算；flush 已清空 FIFO，不需要再次 `apply` 或启动 timer。
- 回答本身不触发 `onUserInput`；它是交互答案，不是新的模型用户消息。
- 多个原因可叠加：只要 `userInputZero`、`turnZero`、`interactionZero`、`compactionZero` 任一 active，生效值就是 0。
- 交互提示本身走实时输出；`onInteractionStart` 的 flush 是显式例外，不是提示在 flush。
- 会话切换、agent 替换或 idle 强制恢复会清除 interaction 并让 `interactionGeneration` 前进；core 在审批/问卷请求的 abort/cancel 回调里 settle，reset/idle 后不得再为旧交互调用 `onInteractionStart`/`onInteractionEnd`。旧 end 因 token 不匹配被忽略；旧 start 不是 token 能区分的，必须由 core 过滤。无需额外 invalidated 回调。
- `onInteractionEnd` 幂等：token 匹配但 `interactionZero` 已清除时直接返回，避免重复 flush/timer。

### 5.10 压缩期间

```text
on session/event compaction/start:
    interval.compactionZero = true
    applyEffectiveInterval(status)   // 取消 timer、flush FIFO、进入 0
    K_start = makeCompactStart(data)
    pushComplete(K_start)            // 生效 0，立即 flush

on session/event compaction/summary:
    if !showCompact: return
    summaryText = render(data.summary)
    if summaryText.trim() empty: return
    pushComplete(makeCompactSummary(summaryText))  // 生效 0，立即 flush
    // 不结束 compactionZero；留给 compaction/end

on session/event compaction/end:
    if !interval.compactionZero: return   // 无 active：忽略，不动 FIFO timer
    clearCompactionZero()
    applyEffectiveInterval(status)   // 成功/失败/无 summary 的统一结束点
```

- `compaction/start` 使压缩期间临时零间隔生效并产生 K_start；K_start 是零间隔下的第一个块。
- `compaction/summary` 只在 `showCompact` 且摘要 render 非空时产生 K_summary；K_summary 在生效 0 下立即发送，但**不结束**压缩零间隔。
- `compaction/end` 在当前压缩 active 时统一结束压缩期间临时零间隔并重算 interval；summary 未到/失败也由 end 结束；无 active 的 end 忽略（不能无谓取消/重启 FIFO timer）；end 不产生气泡。
- 压缩事件不做 `compactionId` 配对：DSH 保证 start 先于 summary、end 最后；唯一例外是插件在压缩中途晚加载（错过 start），此时按 live 事件显示 K_summary，不补 K_start，也不设置 `compactionZero`，随后的 end 不清除任何原因。
- 压缩期间临时零间隔不设置目标 A。
- `compaction/start.turn = null` 是 idle 手动压缩：没有 `turnZero`，K 块 footer 取当前 status（通常 `idle`），但不构成 idle 标记、不发 D。
- idle 手动压缩可被 `/esc` 取消：core abort `/compact` 的命令 signal，DSH 以 `compaction/end(error)` 关闭；状态机只按 end 清理，K 块保留。正常结束也是 end；缺失 end 时由下一条 `turn/start`、reset 清除（running 中的压缩还可由 `running → idle` 清除；idle 手动压缩没有这个事件）。
- 压缩零间隔的恢复点：`compaction/end`、下一条主 agent `turn/start`、`running → idle`、reset 类（`/new`、`/resume`、主 agent 替换）。需求里的“中断/退出”对应：running 中 `/esc` 走 `running → idle`（或已到达的 end），idle 手动压缩 `/esc` 走 abort 后的 `compaction/end(error)`；插件退出/进程结束不再有输出，backend 断连不改变输出状态机；缺失 end 时靠下一条 `turn/start`、reset（running 中的压缩还可用 `running → idle`）。

### 5.11 会话切换与主 agent 替换

```text
resetOutputState():
    for block in openBlocks:
        block.closed = true          // 旧 timer callback 即使已排队也只能 no-op
        cancel(block.timer)
    openBlocks = []
    fifo.items = []
    cancelFlushTimer()               // timerToken++，旧 output timer 失效
    interval.userInputZero = null
    interval.turnZero = null
    interval.interactionZero = false
    interval.compactionZero = false
    interval.interactionGeneration++
    callRegistry.clear()
    suppressedCalls.clear()
    status.mainAgent = null
    status.status = 'idle'
    status.lastStatus = undefined
    status.runSeq = 0
    metrics.clear()
    lastError = null
    // configuredSec 保留；SendChain 不改
```

- `resetOutputState` 只在插件退出、或明确丢弃当前输出状态时直接调用；会话切换必须走 `attachMainAgent`（main 存在时 reset+pin，main 为空时只 pin）。`/new`/`/resume` 的目标=当前、校验失败、运行中拒绝等都不 reset。
- 旧会话的开放块、FIFO、临时零间隔、锚点/目标、状态和指标全部丢弃，不混进新会话。
- core 输入层必须在 reset/agent dispose/backend stop 时先 `flushDeliveryFailures()`（所有 unresolved 只发一次通用失败），再清空 `DeliveryState.delivery`；旧 steer 不补发成功气泡（§1.3）。
- 会话切换丢弃 claimed/pending 时，core 只发一条通用 `[发送失败] 消息未送达。`；不要求列表，不能只丢。
- 旧 A/B 必须先标记 `closed`；旧 output timer 通过 `timerToken` 失效。不能只依赖 `clearTimeout`，否则已排队的旧 callback 可能把旧块塞进新 FIFO，或提前 flush 新会话。
- `SendChain` 里已经入队的旧气泡不能撤回；按 FIFO 先发完，新会话输出排在其后。严格“切换前先排空发送链”属于 core 的切换流程，不在输出状态机内。
- `agent/created`：只作诊断，不自动 reset/pin。子 agent 忽略；`/resume` 候选 agent 的 created 不得抢占当前 main。core 在确认 adopt 成功后调用 `attachMainAgent(agent)`（main 存在时 reset+pin，main 为空时只 pin）。若 DSH 内部替换主 agent（例如 compact）且会话 id 不变，core 也必须在新 agent 可用后显式 `attachMainAgent`，不能依赖 created 自动 pin。
- 主 agent 替换优先于压缩：reset 丢弃旧 `compactionZero`/K 状态；新 agent 只处理 attach 后的 `compaction/start`。若 `/compact` 本身替换 agent，按 reset 处理，不补显示旧 K_summary。
- pin 时必须初始化状态：

```text
pin(agent):
    status.mainAgent = agent
    status.status = agent.status
    status.lastStatus = agent.status
    status.runSeq = 0
```

- DSH 新 agent 的初始 idle 不会发 `agent/status`；不初始化会残留旧会话状态。
- `agent/disposed`：只有 disposed 是当前主 agent 时才 reset/unpin；旧 agent 的 disposed 忽略；reset 后 status 为 idle。
- `resetOutputState` 让 `interactionGeneration` 前进并使当前 interaction token/原因失效；旧交互 end 因 token 不匹配被忽略。
- `resetOutputState` 同时清空主 agent pin；新会话由 `attachMainAgent` 重新 pin；旧 agent 的 status/session 事件不再匹配。
- `attachMainAgent(agent)`：`mainAgent` 非空时 `resetOutputState(); pin(agent)`；`mainAgent` 为空时只 `pin(agent)`。切换时必须原子；禁止先 pin 后 reset，也禁止在目标未 adopt 时提前 pin。
- `onUserInput` 与 core 的 delivery 登记可以在首次/`/new` 后的 attach 之前完成；首次会话、`/new` 下一条输入在 `ctx.agents.create` 成功后、投递前 attach（main 为空只 pin，不清 zero）。`/resume` adopt 成功后 attach（main 非空，reset+pin）。
- 会话切换的 reset 由 `attachMainAgent` 在 main 非空时完成；失败、目标=当前、非法 `/new`、运行中 `/new` 都不调用 attach/reset。若实现先创建候选 agent，候选的 `agent/created` 不得 pin；只有 adopt 成功后 attach。
- `/resume` 顺序：校验目标（不改输出状态）→ 目标=当前直接回执，不 reset/不中断/不取消压缩 → 需要切换时取消 idle 手动压缩（回 `[已取消] 压缩已停止。`）并等待 `compaction/end`（短超时兜底）、运行中先中断旧 turn → adopt 成功后 `flushDeliveryFailures()` → `attachMainAgent(new)` → dispose 旧会话。任一步失败保持旧 main/输出；旧 turn 已中断则回执追加 `当前回合已中断。`
- `/new` 顺序：校验路径（失败不 reset）→ 运行中拒绝（不 reset）→ 成功时取消 idle 手动压缩（回 `[已取消] 压缩已停止。`）并等待 `compaction/end`（短超时兜底）、dispose 旧会话、`flushDeliveryFailures()`、`resetOutputState()`、标记 pending；下一条输入创建会话后 `attachMainAgent`。dispose 触发的 `agent/disposed` 自动 reset 与这里的显式 reset 可能先后发生；reset 幂等，最终状态相同。`flushDeliveryFailures()` 可能被 dispose 和 `/new` 各调用一次，第二次在 delivery 已清空后是 no-op；用户只收到一条通用失败。
- `/resume` 的历史回放不经过输出状态机；`attachMainAgent` 后只处理 live `session/event`。
- 新会话的第一条用户输入触发 `userInputZero`；第一个 `turn/start` 触发 `turnZero`。
- 未 flush 的 N 随 FIFO 丢弃；已进入发送链的 N 不能撤回。
- `resetOutputState` 不清 `output.closed`；插件退出/backend stop 时单独置 `output.closed = true`，之后发送链只记日志、不再调用 `send`。
- 插件晚加载由 core 取当前非 subagent agent 并调用 `attachMainAgent`，只处理 attach 之后的 live 事件，不重放历史；attach 前已开放的 A/B 和 call registry 不重建，这是已知限制。

## 6. 异步消息 N：来源与过滤

- 监听 `session/event` `user/message`，按 `source.kind` 过滤：
  - 显示：`tool-jobs`、`agent-message`、`team-message`、`webhook`、`schedule`；`subagent-settled` 仅在 `/show-subagent-result` 为 on（默认 on）时显示。
  - 忽略：`user`、`user-approval`、`compact-checkpoint`、`agent-instructions`、`runtime-context`、`time-context`、`skill-catalog`、`model-selection`、`plan-mode` 等。
- `source.kind === 'user'` 且 id 在 `pendingAnchors`/`claimedAnchors` 时，只做锚点清理，不显示。
- `job/settled` 是 log-only，不显示；后台任务完成用 `tool-jobs` 通知。若 profile 未挂 `dsh-tool-jobs`，不伪造通知。
- 不展示 `agent/inbox/spliced.inserted`；以 `user/message` 为准，避免同一条消息发两次。`spliced` 只用于诊断，不参与 A/B/C/E/N/K/D 或锚点。
- N 的渲染标签、20 行截断和 `/show-subagent-result` 过滤见 [工具与渲染](../requirements/tools-and-rendering.md)。

## 7. 实时命令与错误

- 实时旁路一律 `enqueue(text)`：不带 footer、不 flush FIFO、不改变原因/target；可能插到待聚合正文前面。D 也不进 FIFO，但在 idle flush 之后。
- 例外：`/output-interval` 先 `setOutputInterval`（见 5.8）；审批/问答先 `onInteractionStart`/`onInteractionEnd`（见 5.9），提示随后实时入队。
- `sendRealtimeError()` 等价于 `enqueue('[错误] 当前回合失败。')`，不解析 payload。
- 状态提示（`[插话]`、`/esc`、`[发送失败]`）同路径；文案见 [输入、插话与 `/esc`](../requirements/input-turn-control.md)、[审批与问卷](../requirements/interactions.md)、[状态与底栏](../requirements/status-footer.md)。
- 错误文本按 turn 去重，只显示一次。实现：

```text
on agent/error:
    if agent != status.mainAgent: return
    if lastError != null && lastError.turn >= turn: return   // 旧 turn 的迟到错误忽略
    sendRealtimeError()
    lastError = { turn }

on turn/end:
    if session != status.mainAgent?.session: return
    if reason.kind == 'error' && (lastError == null || lastError.turn < data.turn):
        sendRealtimeError()
        lastError = { turn: data.turn }
    // 错误去重只跳过发送；继续 §5.6 的锚点/原因清理，不要 return

on resetOutputState:
    lastError = null
```

- 同一个 turn 先到先发；后到忽略；不缓存、不等待 `turn/end`。
- `agent/error` 立即发送；`turn/end` 无 step，错误去重按 turn；正常情况下 `agent/error` 先到，`turn/end` error 只作为没有观察到 `agent/error` 时的兜底。
- 实时错误不进入 A 的窗口，不改变 interval 原因。
- `turn/end` 非 error 不发送额外的错误文本。
- `lastError` 记录已处理的最大 turn；`turn <= lastError.turn` 的迟到 `agent/error` 忽略。
- `agent/error` payload 为 `{ agent, turn, step, error }`；`turn/end` 的 `reason.kind == 'error'` 带 `reason.error`。两者都只用于按 turn 去重，不读取错误内容。
- 错误统一固定文案 `[错误] 当前回合失败。`：空文本、非 Error 值、缺失字段都不需要分支。
- `turn/end` 只有 `error` 原因发错误气泡；`aborted`、`max-tokens`、`blocked` 不额外发 `[错误]` 气泡。blocked pending 的 `[发送失败] 消息可能未送达。` 见 5.6。

## 8. 单消费者发送链

```text
enqueue(text) -> Promise<boolean>:
    if output.closed: return Promise.resolve(false)
    return new Promise(resolve => {
        queue.push({ text, resolve })
        if !pumping: pump()
    })

async pump():
    pumping = true
    while queue.length:
        if output.closed:
            for item in queue: item.resolve(false)
            queue.length = 0
            break
        item = queue.shift()
        ok = false
        try: ok = await imi_backend_send(item.text)
        catch (error): logger.warn('send threw', { error })
        item.resolve(ok)
        if !ok:
            logger.warn('send failed', { text: item.text })
            if !isFailureBubble(item.text):
                queue.unshift({ text: '[发送失败] 消息未送达。', resolve: () => {} })
    pumping = false

isFailureBubble(text):
    return text == '[发送失败] 消息未送达。'
```

- `enqueue` 返回本条逻辑消息的最终发送结果；普通 A/B/C/E/N/K/D、命令回复、错误、状态提示可忽略返回值，交互提示必须 await（见 5.9）。发送结果只用于交互提示的 fail-closed 和失败日志，不改变 FIFO/原因/target，也不触发重试/重放。`output.closed` 时 resolve false，调用者能感知。
- 所有 A/B/C/E/N/K/D、命令回复、错误文本、状态提示都走同一发送链；核心用单消费者串行调用
  `send` 来保证调用顺序。backend 合同允许并发调用，但气泡顺序以调用顺序为准，不能
  依赖 `send` 的完成顺序。
- footer 在入队前已经渲染；发送链只负责顺序和失败日志。
- 失败气泡使用固定文案 `[发送失败] 消息未送达。`，插到当前队首；失败气泡自身失败只
  记日志，不递归重排。
- `imi_backend_send` 不得在同步栈内调用 `imi_core_input`；本发送链依赖这个不变量，
  入站消息由独立事件回调进入核心。
- 核心不对 `send` 计时，不加自己的超时；不重放、不重试。backend 保证有限时间内返回。
- 插件退出/backend stop 时置 `output.closed = true`；之后 `enqueue` 不再入队并 resolve false，pump 把剩余队列 resolve false 后丢弃，只记日志。会话切换的 `resetOutputState` 不置 closed。

## 9. 竞态与顺序

> 需求层最后状态、用户消息/异步唤醒证据与 N/idle 顺序见 [status-flow](../requirements/status-flow.md) §1/§3/§6；本节只列实现不变量。

- **块只读**：已关闭/进入 FIFO 的块不再修改；A/B 只在开放时吸收 `tool/call`/`tool/result`，晚到结果走 C。
- **多个 B**：每个 B 有独立 blockId；result 按 `rec.owner.blockId` 回找，不能按“当前 B”或 `owner.kind == 'B'` 猜。B1/B2 同时开放时，B1 的结果只关闭 B1；关闭/FIFO 顺序等于创建顺序（依赖 result 模型顺序与单调 deadline）。
- **A 内多个工具**：每个 `tool/call` 建一个 `ToolSegment`；result 按 `callId` 回填到对应 segment，渲染按 call 顺序输出 `call + result` 单元，不能按 result 到达顺序重排。
- **delivery 所有权**：`delivery`/`runSeq` 归 core 输入层，`onUserInput` 只处理 interval 锚点；`onUserAnchorDiscarded` 由 core 删除 delivery 后调用，状态机不写 delivery。
- **锚点 vs claim**：claim 只把消息从 `pendingAnchors` 移到 `claimedAnchors`；同一 id 的 `user/message` 才让消息可见。claimed-but-rejected/rewritten 的消息在该 step 的 A 或 `turn/end` 被当作丢失清除，不会永久阻塞目标 A。
- **delivery 跨 idle**：pending 跨 idle 保留；claimed 未可见由 A 创建/turn-end/idle 的 `auditDeliveryClaims` 或 idle reset 报一次通用失败并删除，不跨 idle。reset 前 `flushDeliveryFailures` 清空。
- **blocked 停泊**：`turn/end` 为 blocked 且仍有 pending 时发一条 `[发送失败] 消息可能未送达。`，不清理 pending；claimed 的 `消息未送达` 另发。
- **会话切换**：`/resume` 目标=当前/失败不 reset；候选 `agent/created` 不 pin；只有 adopt 成功才 `attachMainAgent`；`/new` 运行中/非法路径不 reset。
- **交互提示**：交互仍 active 且提示 `sendRealtime` false/throw/closed → 立即 `onInteractionEnd` + fail-closed，只发通用失败，不等超时。
- **用户输入失败 vs turnZero**：用户输入被丢弃只结束 `userInputZero`；`turnZero` 仍等本 turn 首条 A。没有其他原因时才恢复配置值。
- **目标 A vs 新触发**：用户输入只推进 `userInputZero.generation`，`turn/start` 只推进 `turnZero.generation`；旧 A 的 `targetGenerations` 不匹配，不能结束新原因。
- **目标 A vs interaction 开始/结束**：interaction 不改变 `userInputZero`/`turnZero` 的 generation；flush 若包含目标 A，按 `targetGenerations` 分别清除；interaction 仍 active 时保持 0。
- **目标 A vs `/output-interval`**：不清除任何原因；如果生效 0，命令 flush 可能发送目标 A；清除后如果还有 interaction 则继续 0，否则用新配置值。
- **目标 A vs idle**：idle 先 resetIntervalReasons，再 drain/flush；目标 A 只拿到 idle footer，不再恢复。
- **目标 A vs 空块**：目标 A 渲染为空时清对应原因的 `targetAId`；turn 尚未结束且用户输入原因仍有 `visibleAnchors` 时等下一 A；若已 `turn/end`（用户输入 `visibleAnchors` 已清、`turnZero.open == false`），对应原因直接结束，不跨 turn 等新 A。
- **idle vs 工具窗口 timer**：idle 先到则取消 timer 并 drain；timer 先到则块已入 FIFO。两种都只产生一个 idle 标记。
- **手动压缩 vs idle 标记**：K 块在 idle 状态 flush 时 footer 为 idle，但它是普通块，不构成 idle 标记、不参与 N 推断。
- **show 过滤 vs 状态机**：`/show-*` 只影响 render；有 `callId` 记录的非问卷 call/result 仍创建/关闭块，空块在 pushComplete/close 按 trim 丢弃；孤立 result 不创建块。问卷工具的隐藏调用不建块、结果直接忽略；`/show-*` 不影响问卷提示。call 被 `/show-tools` 过滤时 result 也不可见，不能出现 only-result 气泡。
- **窗口时间源**：`now` = `Date.now()`（处理时）；接受事件循环阻塞带来的 0.x 秒偏差，不做事件时间换算。
- **interval timer vs 原因变化**：interaction 开始/结束、`/output-interval` 先取消 timer，再按新的生效值 flush 或重启 timer；`timerToken` 失效已排队的旧 callback。
- **不要 `await` 后再入队**：所有 close/render/push/flush 在同一同步回调里完成。
- **非吸收 call 与 A/B 共存**：`tool/call` 不能吸收进 A 时，先关闭仍开放的 A，再创建 B；正常只有窗口过期会走到（step/turn 切换由 `step/start`/`turn/start` 先 drain A）；若 now < deadline 却因 turn/step 不同落 else，记录 warning。A/B 不应并存。
- **B 异常开放**：idle 时 running flush + D + warning；不能拿 idle footer。若 B 都被 `/show-*` 过滤为空且没有其它可见块，drain 后 FIFO 为空，只发 D；否则仍 running 刷出可见块 + D。`step/start` 时仍有开放 B 也告警，按创建顺序关闭；生效 0 的边界 flush 用 running footer，生效 >0 时按 timer/idle。`turn/start` 时同样告警，但 `turn/start` 的激活 flush 以 running footer（5.5）。
- **指标时点**：FifoItem 在关闭/创建时快照指标；flush 取最后一块 tps/ttft + 当前 ctx/status，不读更晚 step。
- **首次创建 vs onUserInput**：首个主 agent 创建后调用 `attachMainAgent`；此时 `mainAgent` 为空，只 pin 不 reset，保留 `onUserInput` 刚激活的 `userInputZero`。
- **footer 与 flush 类型**：A/B/C/E/N/K 的 footer 只在 flush 生成一次；D、实时输出、状态提示无 footer。flush 只有三型：生效 0 立即、生效 >0 timer、idle 特殊；其他事件不新增 flush 类型。
- **目标定义**：用户输入目标 A 必须晚于所有等待输入的可见锚点；`turnZero` 目标必须晚于本 turn 的 `turn/start`。激活 flush 只推进 generation、永不恢复原因；目标 A 只清除匹配 generation 的原因。
- **每个 turn 的首条 A**：生效 0 下立即 flush；只结束 `turnZero`；是否同时结束 `userInputZero` 看它是否晚于所有可见锚点。
- **CallRecord 与孤立 result**：CallRecord 只存 `callId/name/argsRaw/owner`，不存坐标，创建时 owner 已绑定；孤立 result（含 recovery 合成结果）不产生气泡，也不影响 A 的窗口/目标。
- **问卷工具**：`ask_user_question` 的 call/result 不产生 A 工具段/B/C，不参与目标 A、工具窗口、`hadB`/`warnIfOpenB`；`/show-tools`/`/show-tools-result` 不影响问卷提示；问卷提示和指导气泡走实时旁路。
- **interaction token / idle 标记**：interaction 用 token 标识，reset/idle 后旧 end 忽略、重复 end 幂等；idle 标记只来自 idle flush 或 D，手动压缩 K 的 idle footer 不是。
- **output.closed**：置 true 后不再 `send`、队列丢弃；失败气泡固定文案、自身失败不递归。
- **thinkingMs**：同一 message 只显示一块；按 dsh-tui 累计活跃区间口径；用 `assistant/message` 的 `data.stream` 重建（接受与 wall clock 的少量偏差）；算不出省略。
- **主 agent 替换 vs 压缩**：reset 丢弃旧 compaction 状态，不补旧 K_summary；新压缩必须重新 start。

## 10. 验证

按场景分组，至少覆盖：

- **A/B/C 归属**：多个 B 的 result 按 callId/blockId 回到各自块；A 内多 call 按 call 顺序渲染，不按 result 到达顺序；`tool/call` 按自身 `turn/step` 被 A 吸收，不依赖 `CallRecord` 坐标；`toolSettleDelayMs = 0` 时 A/B 立即关、随后 result 走 C；孤立 result 只告警。
- **窗口与过滤**：A/B 窗口用处理时 `Date.now()`；窗口过期后的 result 走 C；`/show-*` 只影响 render，call 被隐藏时 result 也不可见，空块/空目标按规则丢弃；A/E 只剩隐藏 reasoning 时不发送。
- **用户输入锚点**：从输入到目标 A 保持 0；未 claim/未可见期间不恢复；可见前产生的 A 不是目标；多条输入须全部可见/移除后才选目标；新输入使旧目标失效，旧 A 晚发/变空不影响新原因。
- **输入丢失与结束**：可见前丢弃只清该输入；部分丢失不结束仍有可见输入的等待；claim 后 reject/rewrite 或无 `user/message` 在 A/turn-end 清理；无关 discarded 不清原因；目标 A 为空时同 turn 等下一 A，turn-end 后变空则结束。
- **用户输入 vs `turnZero`**：用户输入失败只结束 `userInputZero`，`turnZero` 仍等本 turn 首条 A；两者可命同一个 A；一个原因结束不启动 timer。
- **turn 边界**：`turn/start` 激活 flush 发出上一 turn 的 A，可结束 `userInputZero` 但不消耗本 turn 的 `turnZero` 目标；`turn/end` 时目标 A 已产生未发送不提前结束，之后变空（`open=false`）才结束；多 turn 运行中上一 turn 输出及时发出；`step/start` 在生效 >0 时确保 FIFO timer；边界 drain 多块合并为一次 flush、一个 footer。
- **idle**：强制清全部原因/锚点/目标；FIFO 非空折 idle footer 不发 D，空则 D；异常开放 B 用 running footer + D；timer 与 idle 先后只产生一个 idle 标记；idle 手动压缩不触发 idle 恢复（running 中的压缩仍由 `running → idle` 收尾）。
- **`/output-interval`**：只改配置，不清原因/锚点/目标；0 时 flush 但不强制关闭窗口 A/B；恢复后使用新配置值。
- **interaction**：开始 flush 并进入 0，结束只清 interaction；与目标 A 交错时继续 0 到目标 A；旧 token 的 end 被忽略，重复 end 幂等；问卷指导气泡成功不重置超时，正式题目提示才启动/继续超时。
- **N**：`step/start` 后入 FIFO，排在更早 A/B 之后；>0 时可在 idle 聚合气泡 footer 上方、不发 D；已 flush 的在 idle 标记前，唤醒型在 idle 标记后；N 在下一个 idle 气泡 M2 里时对 M2 是之前、对上一个 M1 是之后；不恢复原因/不消耗目标；切换时未 flush 丢弃；20 行截断与 `/show-subagent-result` off 生效。
- **错误**：同一个 turn 先到先发，`agent/error` 无 `turn/end` 也已发送；两个 `agent/error` 或多个来源只发一条。
- **reset/切换**：`/new` 在 idle 时 reset 后回复无 footer、下一次 footer 用当前 status/`--` 指标、pin 初始化；`/new` 运行中/非法路径不 reset；`/resume` 校验并在 adopt 成功后 `attachMainAgent`（main 非空，reset+pin），目标=当前/失败不 reset；旧 timer/token/interaction 不污染新会话；晚加载 attach 后只处理 live、不重放。
- **late attach**：插件启动/晚加载从 `ctx.agents.list()` 取现有非 subagent agent 并显式 `attachMainAgent`；只处理 attach 后 live 事件，不重建已有 A/B/callRegistry；`agent/created` 不自动 pin。
- **压缩**：start 进入 0、K_start；summary 只在 on 且 render 非空时显示，不结束 0；active end 才恢复；无 active 的 end 忽略且不动 timer；idle 手动压缩 K 带 idle footer 但不是 idle 标记、不发 D；`/esc` 取消由 end 收尾；缺失 end 由 turn-start/reset 兜底（running 中的压缩还有 running→idle）；晚加载 summary 不建立原因；主 agent 替换丢弃旧压缩状态。
- **发送链与指标**：慢 send 不改变入队顺序；失败气泡插队首且自身失败不递归；`output.closed` 后不再 send；一次 flush 只入队一条逻辑消息，失败补偿气泡是发送链的独立发送、不计入该 flush；footer 只用最后一块 tps/ttft + 当前 ctx/status，D/实时输出/状态提示无 footer。
- **thinkingMs**：reasoning 始终一块；累计活跃区间；整数秒，缺记录/算不出省略。
- **状态显示（集成）**：idle 标记之后到下一 run 前没有旧 run 的 running footer；唤醒型 N 立即带 running footer；正常路径下 A running → B 普通消息无插话成功 → C idle 时，C 之后必须出现新 run 的状态气泡（error/abort 停泊不保证）；`[插话]` 成功只出现在当前 run 的 idle 之前。
- **steer 成功**：同一 run claim（含后续 turn）在 idle 前发 `[插话]`；新 run claim 不发；claim 后未可见按丢失发一条通用失败；同步 `steer` 拒绝发未送入；discarded 发通用失败；reset/agent 替换后旧登记不补发；成功气泡自身 send 失败不递归。
- **delivery 台账**：core 在调用 `onUserInput` 的 pre-delivery 步骤登记；claim 只标记 `claimed`，visible/discard/reset 删除；`onUserAnchorDiscarded` 由 core 删除 delivery 后调用，状态机只清 anchors；无 delivery 的 claim 静默忽略。
- **投递异常最小闭环**：steer/followup 跨 idle 后 claim 再 pre-step reject，A/turn-end/idle 的 `auditDeliveryClaims` 必须发一条通用失败；`/esc`/`/resume` 多条排队只发一条；已可见输入不报未送达。
- **blocked 停泊**：`turn/end` 为 blocked 且仍有 pending 时，发一条 `[发送失败] 消息可能未送达。`；不清理 pending；claimed 的 `消息未送达` 另发。
- **交互提示失败**：交互仍 active 且提示 `sendRealtime` false/throw/closed → 立即 `onInteractionEnd` + fail-closed，只一条通用失败，不等超时；重发提示同样。
- **会话切换**：`/resume` 目标=当前或恢复失败不 reset；候选 `agent/created` 不抢占；`/new` 运行中/非法路径不 reset；切换成功才 `attachMainAgent`。
- **压缩中切换**：`/new`、`/resume` 在 idle 手动压缩中先取消（`[已取消]`），等 `compaction/end` 或短超时后继续；目标=当前不取消。
- **配置/指标**：`toolSettleDelayMs` 同时控制 A/B；tps 按 step；A 结算更新 `latest`，C/E/N/K 取 `latestSnapshot()`；footer 与正文恰好一个换行。
- **问卷**：`ask_user_question` 的 call/result 不生成 A 工具段/B/C；只有问卷调用的 A 按空块丢弃；问卷提示/指导气泡不进入 FIFO、不受 `/show-*` 影响；无效输入不改变当前页，只发指导气泡。

## 11. 相关文档

- [完整块与输出顺序](../requirements/output-flow.md)：完整块、FIFO、临时零间隔。
- [状态显示与转变时序](../requirements/status-flow.md)：最后状态、idle 标记、用户消息/异步唤醒证据、N/idle 顺序。
- [状态与底栏](../requirements/status-footer.md)：footer 与指标。
- [工具与渲染](../requirements/tools-and-rendering.md)：工具文本、异步通知标签与截断。
- [命令与配置](../requirements/commands-and-config.md)：`/output-interval`、`/show-*`。
- [输入、插话与 `/esc`](../requirements/input-turn-control.md)：插话成功/未送达、`/esc`。
- [审批与问卷](../requirements/interactions.md)：交互提示、答案、超时、`/esc`。
- [backend 合同](backend-contract.md)：发送并发、backend FIFO、失败语义。
- [事件序列](../research/dsh-agent-event-sequence.md)：核心事件文法。
- [异步消息](../research/dsh-async-events.md)：job/subagent/inbox 事实。
- 块、FIFO、call registry、发送链的数据结构见本文第 2/3 节。
