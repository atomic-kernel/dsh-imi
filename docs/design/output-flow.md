# 输出状态机、FIFO 与发送链

> 实现设计；对外行为见 [完整块与输出顺序](../requirements/output-flow.md)。
> 核心事件依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)。
> 异步事件依据见 [DSH 异步消息](../research/dsh-async-events.md)。
> 压缩、inbox 通知与错误事件依据见 [DSH 压缩事件](../research/dsh-compaction-events.md)。

## 1. 事件源与触发接口

### 1.1 事件

| 事件 | 用途 |
|---|---|
| `session/event` `assistant/message` | 创建 A；清掉已接纳但未可见的输入；按需标记用户输入/回合开始目标；用 `data.stream`/`data.usage` 记录该 step 指标 |
| `session/event` `assistant/attempt` | 创建 E；从 `stream` 取 reasoning/text |
| `session/event` `tool/call` | 吸收进 A，或创建 B；按 callId 记录 block 归属 |
| `session/event` `tool/result` | 按 callId 找到对应 A/B；没有可接收块时创建 C；预登记未启动时先关来源 A 再 C |
| `session/event` `step/start` | drain A/B；生效 0 时 flush，>0 时确保 timer；ttft 的 t0 |
| `session/event` `turn/start` | 触发 turnZero；drain + flush 上一 turn；清 call registry；清缺失 end 的 compactionZero |
| `session/event` `turn/end` | 不 flush；清掉本轮不可能再产生目标的用户输入/回合开始原因；错误按 turn 去重（`turn/end` 无 step） |
| `session/event` `request/context` | ctx/window 指标 |
| `agent/status` `running → idle` | 强制重置全部 interval 原因；关闭 A/B；flush idle 或发 D |
| `agent/status` `idle → running` | 只更新 status，不发气泡 |
| `agent` `agent/inbox/claimed` | 主 agent 领取用户消息：`pendingAnchors` → `claimedAnchors`；不显示 |
| `session/event` `user/message` source `user` | 模型可见：只有已登记的 id 才从 pending/claimed 移入 `visibleAnchors`；不显示 |
| `session/event` `user/message` 异步 source | 创建 N；作为普通完整块进入 FIFO |
| `session/event` `user/message` source `compact-checkpoint` | 压缩摘要的模型可见副本；已由 K_summary 从 `compaction/summary` 渲染，忽略 |
| `session/event` `user/message` 其他 source | 忽略 |
| `session/event` `compaction/start` | 压缩期间临时零间隔生效（相关原因 active）；取消 timer、flush FIFO、生效 interval 置 0；创建 K_start。`turn` 可为 `null`（idle 手动压缩） |
| `session/event` `compaction/summary` | 按 `/show-compact` 且在摘要 render 非空时创建 K_summary；**不结束**压缩零间隔 |
| `session/event` `compaction/end` | 仅当压缩原因 active 时结束并重算 interval；无 active 时忽略；不显示 |
| `session/event` `compaction/prune` | log-only；不显示 |
| `session/event` `agent/inbox/spliced` | 不直接显示；诊断/去重；不参与锚点 |
| `agent` `agent/inbox/discarded` | 移除对应 pending/claimed 锚点；无等待目标时结束用户输入原因 |
| `session/event` `job/settled` | log-only；不显示，不创建气泡 |
| `agent` `agent/error` | payload `{ turn, step, error }`；同一 turn 先到先发，立即实时发送 |
| `agent` `agent/created` / `agent/disposed` | 主 agent 替换/退出时 pin/reset 输出状态 |

- **主 agent = 当前会话的 agent。** 一个 dsh-imi 进程只维护一个当前会话（见 [架构与设计原则](architecture.md) §3），所以主 agent 至多一个；`/new`、`/resume` 只是切换它，不并存。
- 识别条件：`session/event` 只接受 `session === status.mainAgent.session`；`agent/status`、`agent/inbox/*`、`agent/error` 只接受 `agent === status.mainAgent`；`agent/created` 只接受 `agent.session.header.origin !== 'subagent'` 的 agent（子 agent 的 Session 带 `origin: 'subagent'`，不是当前会话）；seed 同理取 `ctx.agents.list()` 中非 subagent 的 agent（正常至多一个）。子 agent 的 session 不进入这条流水线。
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
- `agent/inbox/claimed` 只把消息从“未接纳”移到“已接纳、待可见”；它不直接满足目标条件。只有同一 id 的 `user/message` 出现，才认为模型可见。
- 已接纳但在该 step 的 `assistant/message` 之前没有 `user/message` 的消息，视为不会产生目标 A：创建 A 时移除；到 `turn/end` 仍未出现的也移除。
- 一个 A 可以同时是“用户输入原因”和“回合开始原因”的目标，因此 A/FifoItem 用 `targetGenerations` 保存多个目标 generation。

### 1.2 Core 触发接口

输出状态机对外暴露以下同步接口：

```text
onUserInput(messageId)           // imi_core_input 判定为非命令用户消息时
onUserAnchorDiscarded(messageId) // 该消息在可见前被移除/取消/投递失败
onInteractionStart() -> token    // 审批/用户提问真正需要用户输入时
onInteractionEnd(token)          // 回答、取消、超时、fail-closed
setOutputInterval(sec)           // /output-interval
resetOutputState()               // /new、/resume、主 agent 替换、插件退出
```

- `onUserInput` 必须在投递给 agent **之前**调用（当前 DSH：`agent.followup/steer`），且传入同一条 `UserMessage` 的 id；不能先投递后注册。
- `onUserAnchorDiscarded` 必须同时清理 `pendingAnchors` 和 `claimedAnchors`；如果已无等待输入和目标 A，立即结束用户输入原因。
- `onInteractionStart` 在交互提示发送前调用；交互提示本身走实时输出；返回值是本次交互 token。
- `onInteractionEnd(token)` 在交互 settle 后调用，不等待后续 `assistant/message`；token 不匹配（reset/idle 后）时忽略。
- `setOutputInterval` 只改配置值，不清除任何临时零间隔原因。
- 以上接口全部同步；不得先 `await` 再改状态。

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
  kind: 'tool', id, callId, name, argsRaw, callTime,
  result?: ToolResult,
  metrics: BlockMetrics,
  deadline, timer, closed,
}

C = { kind: 'result', id, callId, name?, argsRaw?, result: ToolResult, metrics: BlockMetrics, closed: false }

E = { kind: 'attempt', id, turn, step, reasoningText, text, metrics: BlockMetrics, closed: false }

N = { kind: 'async', id, source, text, metrics: BlockMetrics, closed: false }

K = { kind: 'compact', id, phase: 'start' | 'summary', text, metrics: BlockMetrics, closed: false }

D = { kind: 'status', status: 'idle', text: '[状态变更] idle' }

BlockMetrics = { turn?, step?, ttft?, tps? }

ToolResult = { text, time, isError, meta? }

ToolSegment = {
  rec: CallRecord,           // callId/name/args/owner/sourceAId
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
  generationCounter,          // 单调递增，用于目标 A 失效
  userInputZero: {
    generation,
    pendingAnchors: Set<MessageId>,  // 已登记，尚未被 agent 接纳
    claimedAnchors: Set<MessageId>,  // 已接纳，尚未写成 user/message
    visibleAnchors: Set<MessageId>,  // 已成为 user/message，尚未等到目标 A
    targetAId: string | null,
  } | null,
  turnZero: {
    generation,
    targetAId: string | null,
    open: boolean,             // turn/end 后为 false；空目标若此时关闭则直接结束
  } | null,
  interactionZero: boolean,   // 审批/问答原因
  interactionGeneration,      // 交互 token；reset/idle 后旧 token 失效
  compactionZero: boolean,    // compaction/start..end
  // effectiveSec 派生，不单独存储
}

StatusState = {
  mainAgent: Agent | null,
  status: 'idle' | 'running',
  lastStatus?: 'idle' | 'running',
}

MetricsState = {
  ctxUsed, ctxWindow,
  latest: BlockMetrics | null,
}

LastError = { turn } | null

OutputState = { closed: boolean }   // 插件退出/backend stop 后置 true

SendChain = { queue: string[], pumping: boolean }
```

- `effectiveSec() = (userInputZero != null || turnZero != null || interactionZero || compactionZero) ? 0 : configuredSec`。
- `openBlocks` 只包含 A/B，按创建顺序排列。
- C/E/N/K 创建后立即关闭；N/K 直接创建为完整块；D 不进入 `openBlocks`。
- A/B/C/E/N/K 都进入 `OutputFifo`；D 和实时输出绕过 FIFO。
- A/B/C/E/N/K 的 footer 在 flush 时生成；D 和实时输出无 footer。
- `FifoItem.metrics` 是块关闭/创建时的指标快照；flush 只取最后一块的 tps/ttft，ctx/status 取 flush 时当前值。
- N/K 没有 `targetGenerations`；只有 A 可以成为任一原因的目标 A。
- `pendingAnchors`、`claimedAnchors`、`visibleAnchors` 只属于 `userInputZero`；`turnZero` 没有用户消息锚点。
- `targetAId` 只用于防止同一原因重复选目标；A 是否结束原因由 `targetGenerations` 决定。
- `A.toolSegments` 每个 call 一个 `ToolSegment`；`tool/result` 按 `callId` 回填到对应 segment。
  render 时按 call 顺序输出 `call + result` 单元，不能按 result 到达顺序重排。
- `OutputState.closed` 只由插件退出/backend stop 置 true；`resetOutputState`（会话切换）不置 closed。


## 3. callId 登记

```text
CallRecord = {
  callId, name, argsRaw,
  owner: { kind: 'A' | 'B', blockId: string } | null,
  sourceAId?: string,          // 预登记该 call 的 A；用于 owner 仍为 null 时的顺序
}
```

- `assistant/message` 到达时，从 content 的 tool-call block 预登记 `callId → name/args`，owner 为 null，`sourceAId = A.id`（A 先创建）。
- `tool/call` 到达时按 callId 找记录；没有就创建（name/args 取 `tool/call`）；创建 A/B 时把 owner 写成 `{ kind, blockId }`。是否吸收进 A 直接用 `tool/call` 自己的 `turn/step` 与 A 比较，不依赖记录。
- `tool/result` 用 `data.message.source.callId ?? data.message.toolCallId` 查记录；再用 owner.blockId 找到具体开放块。
- 多个 B 可以同时开放；result 必须绑定到 owner.blockId，不能按“当前 B”或块类型猜测。
- 记录保留到本轮结束（idle 或 `turn/start`），用于识别晚到结果；之后清理。
- 没有 callId 或查不到记录：孤立 result，只 `logger.warn`，不产生气泡。
- 查不到记录的孤立 result 不影响 A 的窗口，也不触发 A 提前关闭。
- owner 为 null（预登记但 call 从未启动）的 result：若 `sourceAId` 对应的 A 仍开放，先 `pushComplete(close(sourceA))` 再 `pushComplete(createC(rec, result))`，保证 A 在 C 前；来源 A 已关闭/不存在则直接入队 C。
- owner 指向的块已关闭或不在 `openBlocks`：按 C 发送。

## 4. 完整块处理

### 4.1 A：assistant/message

```text
A = createAssistantBlock(data)       // data: { turn, step, message, stream, usage?, interrupted? }
预登记 data.message.content 里的 tool-call callId（sourceAId = A.id）
openBlocks.push(A)
A.targetGenerations = {}

// 已接纳但到 A 仍没有 user/message 的输入，不会产生目标 A
if interval.userInputZero != null
   && interval.userInputZero.claimedAnchors.size > 0:
    interval.userInputZero.claimedAnchors.clear()
settleUserInputReason()

// 用户输入原因：等所有输入可见/移除后才选目标
if interval.userInputZero != null
   && interval.userInputZero.pendingAnchors.size === 0
   && interval.userInputZero.claimedAnchors.size === 0
   && interval.userInputZero.visibleAnchors.size > 0
   && interval.userInputZero.targetAId == null:
    A.targetGenerations.userInput = interval.userInputZero.generation
    interval.userInputZero.targetAId = A.id

// 回合开始原因：与本 turn 的用户消息可见性无关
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

- A 的内容只取 reasoning/text；同一 message 的全部 reasoning 合并成**一个**思考块，只带一个 `thinkingMs`；多个 text 按顺序合并。
- `thinkingMs` 按 [dsh-tui 思考计时](../research/dsh-tui-thinking.md) 的口径，累计 reasoning 活跃时间：每个 reasoning 段从首个 reasoning delta 到其后首个正文/工具 delta；`reasoning → 正文 → reasoning` 仍是同一块，后段继续累计，中间的正文间隔不计；最后一段以最后一条 reasoning delta 收尾。段只是计时区间，显示上始终只有一块。实现只用 `assistant/message` 事件的 `data.stream` 里的 `time0/dt` 重建每条 delta 的时间，不引入 live stream（见 [输出通道](../research/dsh-output-channels.md)）；缺失 stream/时间记录时省略时长。
- `now` = `Date.now()`（处理时当前时间）；`A.deadline = now + toolSettleDelayMs`，timer 延迟就是 `toolSettleDelayMs`。允许事件循环阻塞造成的少量偏差。
- 渲染顺序固定为：思考段、正文、按 call 顺序的 `call + result` 单元。
- A 的 `toolSegments` 每个 call 一项；`tool/call` 创建 `{ rec, result: null }`，`tool/result` 按
  `callId` 回填 `result`。结果未到时只渲染调用头；晚到/已关闭的结果走 C。
- 即使 message 没有 tool-call，也创建 A 并启动窗口；它会被 idle、step/start、turn/start、超时，或“本 A 预登记但从未启动的 result 到达”关闭。
- `toolSettleDelayMs = 0` 时 A 立即关闭；随后每个 `tool/call` 创建 B 并立即关闭，之后到达的
  `tool/result` 没有开放 B，按 C 发送。
- A 渲染后 trim 为空（应用 `/show-*` 过滤后没有可见 reasoning/text/工具段）时，关闭阶段丢弃；空判定只看 render，吸收只决定工具段在 A 还是 B。`/show-*` 只影响 render，不改变 A/B/C 的创建、窗口、目标或 FIFO 入队。
- render 工具段时先 `/show-tools` 后 `/show-tools-result`：call 不可见时整个 `call + result` 段不可见；call 可见但 result 被过滤时只渲染调用头。
- 用户输入原因只在 `pendingAnchors`、`claimedAnchors` 都为空、至少有一个 `visibleAnchors`、且本原因还没有目标时选目标；接纳了但没有 `user/message` 的输入不能作为目标 A。
- `visibleAnchors` 用来区分“这条输入已经模型可见、还在等 A”和“这条输入已丢失”。一条可见输入 + 另一条丢失输入时，清掉丢失输入不能结束仍在等 A 的用户输入原因。
- 回合开始原因独立选目标，不等待用户输入可见性；同一个 A 可以同时带上 `userInput` 和 `turn` 两个目标 generation。
- 关闭目标 A 时如果渲染 trim 为空：清掉对应原因的 `targetAId`，让该原因的下一条 A 成为目标；不恢复 interval。
- 目标 A 被同一原因的新触发失效后仍然可能发送，但 `targetGenerations` 不匹配当前 generation，flush 不会因此恢复该原因。
- A 的 `metrics` 快照来自该 step 的 ttft/tps；没有可用指标时留空，footer 显示 `--`。

### 4.2 tool/call

```text
rec = registry.get(callId) ?? createRecord(...)
if A 开放 && data.turn == A.turn && data.step == A.step && now < A.deadline:
    rec.owner = { kind: 'A', blockId: A.id }
    A.toolSegments.push({ rec, result: null })
else:
    if A 开放 && now >= A.deadline: pushComplete(close(A))
    B = createToolBlock(rec)
    rec.owner = { kind: 'B', blockId: B.id }
    openBlocks.push(B)
    if toolSettleDelayMs == 0:
        pushComplete(close(B))
    else:
        B.deadline = now + toolSettleDelayMs
        B.timer = setTimeout(() => pushComplete(close(B)), toolSettleDelayMs)
```

- 吸收判断用 A 的 deadline，不依赖 timer 回调先后。
- 吸收比较用 `tool/call` 事件自己的 `turn/step`；`CallRecord` 只保存 name/args/owner，不保存 step 坐标。
- 窗口内多个 call 都吸收；窗口外每个 call 独立成 B。
- 多个 B 各自持有 blockId；后续 result 按 owner.blockId 精确回找。
- 多个 B 的 FIFO 顺序等于 `tool/call` 创建顺序：DSH 的 `tool/result` 按模型调用顺序提交，且 B 的 deadline 随创建顺序单调，所以先创建的 B 不会晚于后创建的 B 关闭；不能按 result 到达顺序或“当前 B”重排。
- B 的 render 先过 `/show-tools`：call 不可见时 render 为空，`close` 按空块丢弃；call 可见时 `/show-tools-result` 只过滤结果段，结果被过滤/为空时仍保留调用头，不能把整个 B 丢掉。
- B 的 `metrics` 在关闭时取当前/最近指标快照。
- 串行/独占工具的后一个 `tool/call` 晚于 A 窗口，是 B 的正常来源。
- B 的 `now`、deadline、timer 同 A；`B.deadline = Date.now() + toolSettleDelayMs`。
- `toolSettleDelayMs` 不受 interval 原因影响。

### 4.3 tool/result

```text
rec = registry.get(callId)
if rec == null:
    logger.warn('orphan tool/result', { callId, turn, step })
    return

if rec.owner == null:
    source = rec.sourceAId == null ? null : findOpenBlock(rec.sourceAId)
    if source?.kind == 'A':
        pushComplete(close(source))   // 预登记但从未启动：先关来源 A，保证 A 在 C 前
    pushComplete(createC(rec, result))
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

- A 的 result 在窗口内按 `callId` 回填到对应 `ToolSegment`；A 已关闭或窗口已过则走 C。
- 找不到对应 segment 的 A result 说明 call 归属不一致：告警并按 C 发送，不能凭空追加。
- B 的 result 到达即关闭 B；B 已关闭或窗口已过则走 C。
- `rec.owner == null`（预登记但 call 从未启动）：若 `sourceAId` 对应的 A 仍开放，先关闭来源 A 再入队 C，保证 A 在 C 前；否则直接入队 C，使用预登记元数据。
- 查不到 callId 的孤立 result 不发送，只告警。
- C 仍按记录创建；render 时先过 `/show-tools`：call 不可见时 render 为空（`pushComplete` 丢弃），不能渲染 `（无输出）`；call 可见但 `/show-tools-result` 过滤结果时 render 为空。只有 call 可见且结果文本 trim 为空时才渲染 `（无输出）`。
- C 的指标快照取创建时的当前/最近值。
- `tool/result` 的 `now` = `Date.now()`；绑定开放块时比较 `now < block.deadline`。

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
    N = renderAsyncNotice(message)
    if N 文本 trim 后为空: return
    N.metrics = metrics.latestSnapshot()
    pushComplete(N)              // 普通 FifoItem；无 targetGenerations
```

- N 不创建 timer，不进入 `openBlocks`，不吸收工具，不改变 interval 原因/目标。
- N 的 footer 在 flush 时生成，状态取 flush 参数。
- N 在 idle 聚合气泡里时位于 idle footer 上方。
- N 的 `user/message` 在 `step/start` 之后；此时 `openBlocks` 为空，N 入 FIFO 后排在更早的块之后。
- N 不恢复 `userInputZero`/`turnZero`/`interaction`/`compactionZero`；不消耗任何原因的目标 A；N 在生效 0 下立即 flush 是普通块行为。
- N 的实时性：唤醒型 N 依赖 `turn/start` 的临时零间隔；运行中的 N 可能需要等待下一次 flush。
- N 的来源过滤、顺序和限制见第 6 节。

### 4.6 K：压缩开始块与压缩摘要块

```text
makeCompactStart(data):
    return { kind: 'compact', id: nextId(), phase: 'start', text: `[压缩] 已开始压缩。`, metrics: metrics.latestSnapshot(), closed: false }

makeCompactSummary(summaryText):
    return { kind: 'compact', id: nextId(), phase: 'summary', text: `[压缩摘要]\n` + summaryText, metrics: metrics.latestSnapshot(), closed: false }   // summaryText 已是非空 render 结果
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
- 同一类原因重复触发只更新自身状态（用户输入的 generation/anchors/target，回合开始的 generation/target，交互的 token，压缩的置位），不新增计数。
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
- `clearTurnZero()`：仅清除回合开始原因；其它原因不受影响。
- `clearCompactionZero()`：`compactionZero = false`；仅清除压缩期间临时零间隔，其它原因不受影响。
- `resetIntervalReasons()`：清空四个原因（`userInputZero = null`、`turnZero = null`、`interactionZero = false`、`compactionZero = false`）、`interactionGeneration++`、取消 output timer；不改 `configuredSec`。

锚点生命周期：

```text
on agent/inbox/claimed:
    if agent == status.mainAgent && interval.userInputZero != null:
        if interval.userInputZero.pendingAnchors.delete(message.id):
            interval.userInputZero.claimedAnchors.add(message.id)

on session/event user/message source user:
    // 模型可见；同时防御 claimed 事件缺失；只认已登记的输入 id
    if interval.userInputZero != null:
        known = interval.userInputZero.pendingAnchors.delete(message.id)
            || interval.userInputZero.claimedAnchors.delete(message.id)
        if known:
            interval.userInputZero.visibleAnchors.add(message.id)

on agent/inbox/discarded:
    if agent == status.mainAgent && interval.userInputZero != null:
        removed = interval.userInputZero.pendingAnchors.delete(message.id)
            || interval.userInputZero.claimedAnchors.delete(message.id)
        if removed: settleUserInputReason()

onUserAnchorDiscarded(messageId):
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
- 已接纳但到该 step 的 `assistant/message` 前仍没有 `user/message` 的输入，不会产生目标 A：创建 A 时清掉 `claimedAnchors`；如果还有 `visibleAnchors`，用户输入原因继续等 A；只有三者都空且没有目标时才结束。
- `turn/end` 时仍未出现的 `claimedAnchors` 和 `visibleAnchors` 都清除：本轮不能再选新的目标 A。如果已有目标 A（`targetAId` 非空），保留该目标等它发送/变空；`pendingAnchors` 可留到下一个 turn。
- 消息在接纳前被移除时由 `agent/inbox/discarded` 清理；core 投递失败时由 `onUserAnchorDiscarded` 清理；只有确实移除了某个 pending/claimed id 时才调用 `settleUserInputReason()`，无关的 discarded 不能清掉仍在等待 A 的用户输入原因。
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
    enqueue(text + footer(flushStatus, metrics.currentCtx(), last.metrics))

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
- 聚合 footer 的 tps/ttft 取 batch 最后一项的 `metrics`；ctx 取 flush 时的当前值；status 取 `flushStatus`。
- 最后一项没有指标时 tps/ttft 显示 `--`；不读取更晚 step 的指标。
- 指标 footer 为 A/B/C/E/N/K 生成；D 不走这里。
- `flush` 的 status 由调用点决定：普通 interval timer 取触发时当前 `status`（正常运行时为 `running`）；手动压缩 K 可能取到 `idle`。idle 标记由触发事件决定（5.7/需求 5.1），不能只看 footer。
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
- 目标 A 可能在 drain 批次中；flush 时按 `targetGenerations` 分别判定用户输入/回合开始原因。
- 目标 A 渲染为空时清对应原因的目标；用户输入原因若仍有 `visibleAnchors`，下一 A 可再成为目标；若 `visibleAnchors` 已因 `turn/end` 清空，`settleUserInputReason()` 会结束已无等待的用户输入原因。
- 回合开始原因在 `turn/end` 后标记 `open = false`；如果目标 A 之后才渲染为空，`close()` 直接清 `turnZero`，不再等下一 A。
- A/B 的 timer 取消，块按创建顺序进入 FIFO。
- 一次 `drainOpenBlocks` 关闭多个 A/B 时，它们按创建顺序进入 FIFO；`step/start` 在生效 0 时一次 flush，生效 >0 时 ensure timer。`turn/start`/idle 的边界规则见 5.5/5.7。正常最多一个 A，多个 B 是异常。
- `step/start` / `turn/start` 时仍有开放 B 属于异常：`warnIfOpenB()` 记录 warning，随后按创建顺序关闭；边界 flush 的 footer 是 `running`。
- `drainOpenBlocks` 遍历 `openBlocks` 快照；`close` 会从 `openBlocks` 删除，不能边遍历边删。
- N 的 `user/message` 在 `step/start` 之后写入；此时 `openBlocks` 已空，N 追加在 FIFO 尾部。

### 5.4 用户输入与锚点

```text
onUserInput(messageId):
    activateUserInputZero({ pendingAnchor: messageId })
    applyEffectiveInterval(status)
```

- 临时零间隔从 `imi_core_input()` 判定为非命令消息时开始，不是从消息真正被领取或写成 `user/message` 开始。
- 用户输入原因有两个锚点：`agent/inbox/claimed`（agent 已接纳）和同一 id 的 `user/message`（模型可见）。目标 A 必须晚于可见锚点；只有 claim、没有 `user/message` 的输入不能成为目标。
- 激活时先推进用户输入 generation、清空旧目标，再 flush FIFO；即使 FIFO 里有旧 A，也不恢复。
- 不关闭 A/B；它们稍后关闭时再走 `pushComplete`。
- 用户消息的 id 由 core 在投递前传入；不能在投递后补注册。
- `agent/inbox/claimed` 把消息从 `pendingAnchors` 移到 `claimedAnchors`；同一 id 的 `user/message` 在已登记时清除 pending/claimed，并加入 `visibleAnchors`；未登记的 `source=user` 消息忽略，不能凭空延长临时零间隔。
- 消息在可见前被移除、取消、投递失败时，core 调 `onUserAnchorDiscarded`；`agent/inbox/discarded` 也会清理。只有确实移除了某个 pending/claimed id 才调用 `settleUserInputReason()`；最后一条等待中的输入消失且没有目标 A 时立即结束用户输入原因。
- claim 后 pre-step reject/rewrite/取消导致没有 `user/message`：在该 step 的 A 创建时或 `turn/end` 时按丢失处理，不阻塞目标 A，也不残留到下一次 A。
- 已接纳的消息被丢弃后，不追溯已经产生的 A；之后的第一个满足条件的 A 重新成为目标。
- 如果消息永远没有进入 agent，idle/reset 会强制清除等待。
- 如果现有 core 只传纯文本，需要改成先创建 `UserMessage` 拿 id 再投递；否则无法匹配锚点。
- 会话创建/投递失败时，core 调 `onUserAnchorDiscarded`；若失败后没有 agent 可供后续 `assistant/message`，core 在失败处理里调 `resetOutputState`。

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

- 进入新 turn 时清掉残留的 `compactionZero`：DSH session 格式保证开放压缩不跨 `turn/start`；手动压缩由 maintenance 阻止新 turn，automatic compaction 在本事件之后才开始。因此这里仍 active 只可能是缺失 end 的异常/截断状态，清掉是防御。
- 每个主 agent 的 `turn/start` 触发的是 `turnZero`，不是 `userInputZero`；两者独立叠加。
- `turnZero.generation` 前进，旧目标失效；用户输入的 `pendingAnchors`/`claimedAnchors` 和 generation 保留。
- 激活 flush 发出上一 turn 的 A 时，按 A 的 `targetGenerations` 清理用户输入原因；旧 `turnZero` 目标已因 generation 前进失效，不消耗本次 turn 的目标。
- 新 turn 的第一条 A 是 `turnZero` 目标；用户输入原因仍按自己的可见锚点等待，可能与同一个 A 同时命中。
- 异步消息唤醒产生 `turn/start` 时，N 不恢复；新 turn 的 `turnZero` 目标仍等首条 A。
- 唤醒型 N 在 `turn/start` 之后的第一个 step 写入；此时 `turnZero` 已 active，N 作为普通完整块立即 flush。实时性来自临时零间隔，不是这次 `turn/start` 的 flush。
- `turn/end` 不 flush；最后一个 turn 留给 idle 折 footer。

### 5.6 `turn/end`

```text
on turn/end:
    if interval.userInputZero != null:
        interval.userInputZero.claimedAnchors.clear()  // 本轮没有变成 user/message
        interval.userInputZero.visibleAnchors.clear()  // 本轮不能再选新的目标 A
        settleUserInputReason()       // targetAId 非空时保留，等已产生的 A 发送/变空
    if interval.turnZero != null:
        if interval.turnZero.targetAId == null:
            clearTurnZero()        // 本轮已不可能再产生目标 A
        else:
            interval.turnZero.open = false  // 目标 A 已产生但未发送，等它发送/变空
```

- 不关闭 A，不 flush，不发气泡。
- 如果后面是 `turn/start`，由它 drain + flush。
- 如果后面是 idle，由 idle 折 footer。
- 清掉本轮已接纳但没有变成 `user/message` 的输入，并清掉 `visibleAnchors`：本轮不能再选新的目标 A。
- claimed 未可见按丢失移除；pending 保留到下一 turn；这与需求 3.2.2.2 的 `turn/end` 规则一致。
- 如果已有目标 A（`targetAId` 非空），保留该目标，等它发送或变空；目标 A 发送后清除用户输入原因，目标 A 变空则由 `close()` 清目标并 `settleUserInputReason()`（没有 pending/claimed/visible 时结束）。
- `pendingAnchors` 没有变动，可以留到下一个 turn；它们尚未被 agent 接纳。
- 如果 `turnZero.targetAId == null`，本轮已不可能再产生目标 A，结束 `turnZero`；目标 A 已产生（openBlocks/FIFO 中）时保留并标记 `open = false`，等它发送；如果它随后渲染为空，`close()` 直接结束 `turnZero`。
- 先按第 7 节处理 `turn/end` error：同一个 turn 只发一条固定错误气泡；`turn/end` 没有 `step`，错误去重按 turn；`agent/error` 已实时发送，不需要缓存/兜底。

### 5.7 idle

`agent/status` 只在状态变化时到达；`running` 只更新 `status`/`lastStatus`，`idle` 进入本节。重复状态由 `lastStatus` 去重，`pin()` 已 seed。

```text
on running -> idle:
    status = 'idle'
    lastStatus = 'idle'
    resetIntervalReasons()     // 清除 userInputZero/turnZero/anchors/target、interaction、compactionZero；取消 output timer
    cancelOutputTimers()       // A/B 的 0.5s，不动审批/问卷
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
- idle 先 reset 再 drain/flush；目标 A 的 tag 仍在 FIFO 项里也不会恢复（`userInputZero`/`turnZero` 已空）。
- 正常 idle 时没有开放 B；`hadB` 是异常防御。
- 如果 FIFO 非空：flush idle，不发 D（不区分 FIFO 里的块类型）。
- 如果关闭后 FIFO 为空：发 D。
- 如果 A+B 都开放（异常）：全部 running 入 FIFO，flush running，再发 D。
- D 只保证是本轮 turn 输出最后；异步 N 可以出现在 D 之后。
- 正常的 `running → idle` 且发送成功时，每个 run 恰好一个 idle 提示：`flush('idle')` 成功或 D；reset/agent dispose/send 失败不保证。
- idle 标记只由本分支的 idle flush 或 D 产生；手动压缩 K 的 idle footer 不算 idle 标记。
- 维护（compaction）期间 public status 保持 idle，但不发 `running → idle`；因此本状态机不在维护开始时强制恢复，纯 idle 手动压缩缺失 end 时本分支也不会被触发。压缩零间隔的清理点是 `compaction/end`、下一条 `turn/start`（5.5）、本条 `running → idle` 和 reset。

### 5.8 `/output-interval`

```text
setOutputInterval(sec):
    configuredSec = sec
    applyEffectiveInterval(status)
```

- 只改配置值，**不清除** `userInputZero`/`turnZero` 的目标或锚点，也不清除 `interactionZero`/`compactionZero`。
- 设置后按当前生效 interval 处理 FIFO：
  - 生效 0：取消 timer，flush 当前 FIFO；仍在 0.5s 窗口的 A/B 不强制关闭。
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
```

- 审批（含 plan review）/用户提问真正需要用户输入时开始；自动允许的审批不经过这里。
- 提示走实时输出；A/B 的关闭仍按 4.1/4.2，不因交互开始新增 close 条件。补充：A 还在 0.5s 窗口时不在 FIFO，提示可能先出现；这是自然结果，不是新规则。
- 开始时不设置目标 A，也不改 `userInputZero`/`turnZero`；如果 flush 发送了已有目标 A，按 `targetGenerations` 清除对应原因，interaction 仍保持 0。
- 结束条件：回答、取消、超时、fail-closed。
- 结束时清除 interaction；如果还有其它临时零间隔原因 active，继续保持 0，`apply` 会 flush FIFO（可能发送目标 A）；否则恢复配置值，FIFO 非空则启动 timer。
- 结束 flush 如果发送了目标 A，目标原因清除后 `effectiveSec()` 自然按派生规则重算；flush 已清空 FIFO，不需要再次 `apply` 或启动 timer。
- 回答本身不触发 `onUserInput`；它是交互答案，不是新的模型用户消息。
- 多个原因可叠加：只要 `userInputZero`、`turnZero`、`interactionZero`、`compactionZero` 任一 active，生效值就是 0。
- 交互提示本身走实时输出；`onInteractionStart` 的 flush 是显式例外，不是提示在 flush。
- 会话切换、agent 替换或 idle 强制恢复会清除 interaction 并让 `interactionGeneration` 前进；core 必须先 settle/cancel 当前交互，reset/idle 后不得再为旧交互调用 `onInteractionStart`/`onInteractionEnd`。旧 end 因 token 不匹配被忽略；旧 start 不是 token 能区分的，必须由 core 过滤。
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
- 空闲手动压缩可被 `/esc` 取消：core abort `/compact` 的命令 signal，DSH 以 `compaction/end(error)` 关闭；状态机只按 end 清理，K 块保留。正常结束也是 end；缺失 end 时由下一条 `turn/start`、`running → idle` 或 reset 清除。
- 压缩零间隔的恢复点：`compaction/end`、下一条主 agent `turn/start`、`running → idle`、reset 类（`/new`、`/resume`、主 agent 替换）。需求里的“中断/退出”对应：running 中 `/esc` 走 `running → idle`（或已到达的 end），空闲手动压缩 `/esc` 走 abort 后的 `compaction/end(error)`；插件退出/进程结束不再有输出，backend 断连不改变输出状态机；缺失 end 时靠下一条 `turn/start`、`running → idle` 或 reset。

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
    status.mainAgent = null
    status.status = 'idle'
    status.lastStatus = undefined
    metrics.clear()
    lastError = null
    // configuredSec 保留；SendChain 不改
```

- `/new`、`/resume`、主 agent 替换、插件退出时调用。
- 旧会话的开放块、FIFO、临时零间隔、锚点/目标、状态和指标全部丢弃，不混进新会话。
- 旧 A/B 必须先标记 `closed`；旧 output timer 通过 `timerToken` 失效。不能只依赖 `clearTimeout`，否则已排队的旧 callback 可能把旧块塞进新 FIFO，或提前 flush 新会话。
- `SendChain` 里已经入队的旧气泡不能撤回；按 FIFO 先发完，新会话输出排在其后。严格“切换前先排空发送链”属于 core 的切换流程，不在输出状态机内。
- `agent/created`：只接受非 subagent 会话的 agent；子 agent 的 created 忽略，不 reset。如果已有不同的主 agent，先 `resetOutputState()` 再 pin；`mainAgent` 为空时只 pin，不 reset（首次创建或 `/new`/`/resume` 已由 core reset，避免清掉 `onUserInput` 刚激活的 userInputZero）。
- 主 agent 替换优先于压缩：reset 丢弃旧 `compactionZero`/K 状态；新 agent 只处理 attach 后的 `compaction/start`。若 `/compact` 本身替换 agent，按 reset 处理，不补显示旧 K_summary。
- pin 时必须 seed 状态：

```text
pin(agent):
    status.mainAgent = agent
    status.status = agent.status
    status.lastStatus = agent.status
```

- DSH 新 agent 的初始 idle 不会发 `agent/status`；不 seed 会残留旧会话状态。
- `agent/disposed`：只有 disposed 是当前主 agent 时才 reset/unpin；旧 agent 的 disposed 忽略；reset 后 status 为 idle。
- `resetOutputState` 让 `interactionGeneration` 前进并使当前 interaction token/原因失效；旧交互 end 因 token 不匹配被忽略。
- `resetOutputState` 同时清空主 agent pin；新 `agent/created` 重新 pin；旧 agent 的 status/session 事件不再匹配。
- `/new`/`/resume` 的 reset 必须在 `onUserInput` 之前；不要依赖 `agent/created` 在输入之后 reset。
- `/resume` 的历史回放不经过输出状态机；reset 后只处理 attach 之后的 live `session/event`。
- 新会话的第一条用户输入触发 `userInputZero`；第一个 `turn/start` 触发 `turnZero`。
- 未 flush 的 N 随 FIFO 丢弃；已进入发送链的 N 不能撤回。
- `resetOutputState` 不清 `output.closed`；插件退出/backend stop 时单独置 `output.closed = true`，之后发送链只记日志、不再调用 `send`。
- 插件晚加载只 seed 当前主 agent，不重放历史；attach 前已开放的 A/B 和 call registry 不重建，这是已知限制。

## 6. 异步消息 N

### 6.1 来源与过滤

- 监听 `session/event` `user/message`，按 `source.kind` 过滤：
  - 显示：`tool-jobs`、`agent-message`、`team-message`、`webhook`、`schedule`；
    `subagent-settled` 仅在 `/show-subagent-result` 为 on（默认 on）时显示
  - 忽略：`user`、`user-approval`、`compact-checkpoint`、`agent-instructions`、`runtime-context`、`time-context`、`skill-catalog`、`model-selection`、`plan-mode` 等
- `source.kind === 'user'` 且 id 在 `pendingAnchors`/`claimedAnchors` 时，只做锚点清理，不显示。
- `job/settled` 是 log-only，不显示；后台任务完成用 `tool-jobs` 通知。
- 不处理 `agent/inbox/spliced.inserted` 的展示；以 `user/message` 为准，避免同一条消息发两次。
- `spliced` 可用于诊断/去重，不参与 A/B/C/E/N/K/D，也不参与锚点。

### 6.2 输出

```text
on async user/message:
    if source not in whitelist: return
    text = renderAsyncNotice(message)
    if text.trim() empty: return
    item = {
        id: `async:${message.id}`,
        kind: 'async',
        text,
        metrics: metrics.latestSnapshot(),
    }
    pushComplete(item)
```

- N 是普通完整块，进入 `pushComplete`/`flush`，没有特殊发送路径。
- 生效 0 时 N 立即 flush，带普通 footer；>0 时进入 FIFO，聚合后统一加 footer。
- N 的 footer 状态是 flush 时的状态，不是 N 生成时的状态；N 生成时一定处于 running step。
- N 在 idle 聚合气泡中时，footer 是 idle；N 位于 footer 上方。
- N 文本为空时不发送，也不单独发送 footer；最多 20 行，超出追加 `…`。
- N 不改变 interval/FIFO 原因/target；不恢复 `userInputZero`/`turnZero`/`interaction`/`compactionZero`；不消耗目标 A。
- N 的指标取创建时的当前/最近值；N 是最后一块时 footer 用它；算不出来显示 `--`。
- `renderAsyncNotice` 的标签、格式、20 行截断和 `/show-subagent-result` 过滤见
  [工具与渲染](../requirements/tools-and-rendering.md) 的异步通知部分；不做二次摘要。
- 不显示 `job/settled`；若 profile 未挂 `dsh-tool-jobs`，就没有面向模型的 job 完成通知，不要伪造。

### 6.3 顺序与实时性

- N 在 `user/message` 回调里同步进入 FIFO。
- 异步 `user/message` 位于 `step/start` 之后、该 step 的 `assistant/message` 之前；`step/start` 已经 drain 了更早的 A/B。因此 N 入 FIFO 时 `openBlocks` 为空，N 排在更早产生的所有块之后、后续块之前。
- N 与实时命令仍没有稳定先后；实时命令绕过 FIFO，可能插到待聚合正文前面。
- 唤醒型 N：`turn/start` 先建立临时零间隔，N 在后续 step 写入时 `effectiveSec == 0`，立即 flush。实时性来自临时零间隔，不是 `turn/start` 的激活 flush。
- 运行中的 N 不保证实时性：可能等待 interval timer、用户输入激活 flush、交互开始/结束、下一次 `turn/start`、idle flush 或 `/output-interval`。`step/start` 在生效 >0 时不 flush，不会因 step 边界提前发出 N。
- N 在 idle 之前产生时，要么已作为独立气泡入链，要么在 idle 聚合气泡中、footer 上方；不会排在本次 idle 标记之后。
- N 在下一个 idle 气泡 M2 里时：对 M2 是之前，对上一个 idle 标记 M1 是之后；两条 5.1 推断分别成立。
- 会话切换/主 agent 替换时，未 flush 的 N 随 FIFO 丢弃；已入发送链的 N 不能撤回。

## 7. 实时命令与错误

- `/status`、审批/问卷提示、错误文本等实时输出不进入 FIFO。
- 实时输出直接 `enqueue(text)`；**不带 footer**，不生成指标 footer。
- `sendRealtimeError()` 等价于 `enqueue('[错误] 当前回合失败。')`：不解析 payload，不带 footer。
- 实时输出不 flush FIFO，不改变原因集合/target；可能插到待聚合正文前面。
- 例外：
  - `/output-interval`：`setOutputInterval` 按生效 interval 处理 FIFO（见 5.8），命令回复随后实时入队。
  - 审批/问答：`onInteractionStart`/`onInteractionEnd` 会 flush FIFO（见 5.9）；交互提示本身随后实时入队。
- 状态变更 D 也不进 FIFO，但在 idle 的 flush 之后发送。
- 实时输出没有 footer，因此不构成 idle 标记；idle 标记只来自 idle flush 气泡和 D。
- 以下状态提示也是实时旁路，`enqueue(text)` 直接发送，不带 footer，不参与 FIFO 聚合或顺序判定：
  - `[插话] 已进入当前回合`、`[插话] 未送达...`、`[插话] 未送入...`；
  - `/esc` 确认、审批/问卷之外的状态提示；
  - `[发送失败] 消息未送达。`。
- 错误文本按 turn 去重，只显示一次。实现：

```text
on agent/error:
    if lastError?.turn == turn: return
    sendRealtimeError()
    lastError = { turn }

on turn/end:
    if reason.kind == 'error':
        if lastError?.turn == data.turn: return
        sendRealtimeError()
        lastError = { turn: data.turn }

on resetOutputState:
    lastError = null
```

- 同一个 turn 先到先发；后到忽略；不缓存、不等待 `turn/end`。
- `agent/error` 立即实时发送；没有对应 `turn/end` 也不需要兜底。
- `turn/end` error 只在同 turn 还没有发过错误时发送；`turn/end` 事件没有 `step`，不能按 step 比较。
- 正常路径下 `agent/error` 先于 `turn/end` 发出；`turn/end` error 只作为没有观察到 `agent/error` 时的兜底。
- 实时错误不进入 A 的窗口，不改变 interval 原因。
- `turn/end` 非 error 不发送额外的错误文本。
- `agent/error` payload 为 `{ agent, turn, step, error }`；`turn/end` 的 `reason.kind == 'error'` 带 `reason.error`。两者都只用于按 turn 去重，不读取错误内容。
- 错误统一固定文案 `[错误] 当前回合失败。`：空文本、非 Error 值、缺失字段都不需要分支。
- `turn/end` 只有 `error` 原因发错误气泡；`aborted`、`max-tokens`、`blocked` 不额外发气泡。

## 8. 单消费者发送链

```text
enqueue(text):
    if output.closed: return
    queue.push(text)
    if !pumping: pump()

async pump():
    pumping = true
    while queue.length:
        if output.closed:
            queue.length = 0
            break
        text = queue.shift()
        ok = false
        try: ok = await imi_backend_send(text)
        catch (error): logger.warn('send threw', { error })
        if !ok:
            logger.warn('send failed', { text })
            if !isFailureBubble(text):
                queue.unshift('[发送失败] 消息未送达。')
    pumping = false

isFailureBubble(text):
    return text == '[发送失败] 消息未送达。'
```

- 所有 A/B/C/E/N/K/D、命令回复、错误文本、状态提示都走同一发送链；核心用单消费者串行调用
  `send` 来保证调用顺序。backend 合同允许并发调用，但气泡顺序以调用顺序为准，不能
  依赖 `send` 的完成顺序。
- footer 在入队前已经渲染；发送链只负责顺序和失败日志。
- 失败气泡使用固定文案 `[发送失败] 消息未送达。`，插到当前队首；失败气泡自身失败只
  记日志，不递归重排。
- `imi_backend_send` 不得在同步栈内调用 `imi_core_input`；本发送链依赖这个不变量，
  入站消息由独立事件回调进入核心。
- 核心不对 `send` 计时，不加自己的超时；不重放、不重试。backend 保证有限时间内返回。
- 插件退出/backend stop 时置 `output.closed = true`；之后 `enqueue` 不再入队，pump 丢弃剩余队列，
  只记日志。会话切换的 `resetOutputState` 不置 closed。

## 9. 竞态与顺序

- **多个 B**：每个 B 有独立 blockId；result 按 `rec.owner.blockId` 回找，不能按“当前 B”或 `owner.kind == 'B'` 猜。B1/B2 同时开放时，B1 的结果只关闭 B1；关闭/FIFO 顺序等于创建顺序（依赖 result 模型顺序与单调 deadline）。
- **A 内多个工具**：每个 `tool/call` 建一个 `ToolSegment`；result 按 `callId` 回填到对应 segment，渲染按 call 顺序输出 `call + result` 单元，不能按 result 到达顺序重排。
- **预登记 result vs A**：`owner == null` 的 result 说明 call 从未启动；若 `sourceAId` 的来源 A 仍开放，先 `close(A)` 再入队 C，不能直接入队 C 导致 C 气泡排在 A 前。`sourceAId` 只存 blockId，不存 turn/step 坐标。
- **锚点 vs claim**：claim 只把消息从 `pendingAnchors` 移到 `claimedAnchors`；同一 id 的 `user/message` 才让消息可见。claimed-but-rejected/rewritten 的消息在该 step 的 A 或 `turn/end` 被当作丢失清除，不会永久阻塞目标 A。
- **用户输入失败 vs turnZero**：用户输入被丢弃只结束 `userInputZero`；`turnZero` 仍等本 turn 首条 A。没有其他原因时才恢复配置值。
- **目标 A vs 新触发**：用户输入只推进 `userInputZero.generation`，`turn/start` 只推进 `turnZero.generation`；旧 A 的 `targetGenerations` 不匹配，不能结束新原因。
- **目标 A vs interaction 开始/结束**：interaction 不改变 `userInputZero`/`turnZero` 的 generation；flush 若包含目标 A，按 `targetGenerations` 分别清除；interaction 仍 active 时保持 0。
- **目标 A vs `/output-interval`**：不清除任何原因；如果生效 0，命令 flush 可能发送目标 A；清除后如果还有 interaction 则继续 0，否则用新配置值。
- **目标 A vs idle**：idle 先 resetIntervalReasons，再 drain/flush；目标 A 只拿到 idle footer，不再恢复。
- **目标 A vs 空块**：目标 A 渲染为空时清对应原因的 `targetAId`；turn 尚未结束且用户输入原因仍有 `visibleAnchors` 时等下一 A；若已 `turn/end`（用户输入 `visibleAnchors` 已清、回合开始 `open == false`），对应原因直接结束，不跨 turn 等新 A。
- **idle vs 0.5s timer**：idle 先到则取消 timer 并 drain；timer 先到则块已入 FIFO。两种都只产生一个 idle 提示。
- **提示/K_start vs 开放 A（补充）**：交互提示走实时输出，K_start 是生效 0 下的普通完整块；两者都可能先于仍在 0.5s 窗口里的 A 出现。这是窗口不入 FIFO 的自然结果，不新增约束，也不强制关闭 A。
- **手动压缩 vs idle 标记**：K 块在 idle 状态 flush 时 footer 为 idle，但它是普通块，不构成 idle 标记、不参与 N 推断。
- **show 过滤 vs 状态机**：`/show-*` 只影响 render；call/result 仍创建/关闭块，空块在 pushComplete/close 按 trim 丢弃。call 被 `/show-tools` 过滤时 result 也不可见，不能出现 only-result 气泡。
- **窗口时间源**：`now` = `Date.now()`（处理时）；接受事件循环阻塞带来的 0.x 秒偏差，不做事件时间换算。
- **interval timer vs 原因变化**：interaction 开始/结束、`/output-interval` 先取消 timer，再按新的生效值 flush 或重启 timer；`timerToken` 失效已排队的旧 callback。
- **turn/start vs idle**：`turn/start` 先到说明还有下一 turn，flush running；idle 随后处理当前 FIFO。
- **用户输入 vs turn/start**：两者独立激活，互不覆盖 generation；用户输入锚点保留。一个 A 可以同时命中两个原因，也可以只命中其中一个。
- **turn/start 激活 flush vs 旧目标**：上一 turn 未发送的 A 在本次 `turn/start` 发出时，可结束 `userInputZero`；旧 `turnZero` 目标因 generation 前进失效，本 turn 仍等新的首条 A。
- **interaction 结束 vs 目标 A**：结束清除 interaction；`userInputZero`/`turnZero`/`compactionZero` 仍 active 时继续保持 0，`apply` flush 可能发送目标 A；发送后重算，原因集合为空才恢复配置值。
- **idle 强制恢复**：清除所有原因、pending/claimed 锚点和目标；下一个 `turn/start` 重新开始。
- **reset vs 旧 timer**：reset 标记旧 A/B `closed` 并递增 `timerToken`；旧 callback 不能把旧块塞进新 FIFO，也不能提前 flush 新会话。
- **不要 `await` 后再入队**：所有 close/render/push/flush 在同一同步回调里完成。
- **B 异常开放**：idle 时 running flush + D + warning；不能拿 idle footer。`step/start`/`turn/start` 时仍有开放 B 也告警，按创建顺序关闭，边界 flush 用 running footer。
- **D 最后**：只在本轮 A/B/C/E/N/K 之后；N/K 和后续实时输出可以在 D 之后。
- **N 顺序**：N 在 `step/start` 之后入 FIFO，openBlocks 为空；排在更早块之后。N 在 idle 气泡 footer 上方时对本次 idle 是 before；对上一个 idle 是 after。
- **N 实时性**：唤醒型 N 由 `turn/start` 临时零间隔立即 flush；运行中的 N 可以等。
- **压缩与 K**：`compaction/start` 使压缩期间临时零间隔生效、flush FIFO、K_start 立即 flush；`compaction/summary` 的 K_summary 立即 flush，但不结束压缩零间隔；`compaction/end` 仅在压缩原因 active 时结束并重算 interval，无 active 时忽略；不做 id 配对。
- **K vs N**：K_start/K_summary 与 N 都是普通 FIFO 完整块，按事件顺序入队；压缩块不消耗目标 A，N 也不消耗目标 A。
- **指标时点**：FifoItem 在关闭/创建时快照指标；flush 取最后一块 tps/ttft + 当前 ctx/status，不读更晚 step。
- **错误去重**：同一个 turn 先到先发；后到忽略；不缓存、不等待 `turn/end`；`turn/end` 无 step，不能按 step 比较。
- **会话切换**：resetOutputState 丢弃未入发送链的内容，状态回 idle，指标清空；已入发送链的旧气泡按 FIFO 先发完。
- **旧交互结束 vs 新会话**：reset/idle 已清除 interaction 并让 generation 前进；旧 `onInteractionEnd(token)` 因 token 不匹配被忽略，不能在新会话上重新 apply 或启动 timer。
- **首次创建 vs onUserInput**：首个主 agent 创建时 `mainAgent` 为空，只 pin 不 reset；`/new`/`/resume` 的 reset 必须在 `onUserInput` 之前，避免清掉刚激活的 `userInputZero`。
- **pin 后状态**：pin 必须 seed `status/lastStatus`，因为新 agent 的初始 idle 不发 `agent/status`。

## 10. 不变量

1. A/B/C/E/N/K 的指标 footer 只在 flush 时生成一次；D、实时输出、状态提示/发送失败无 footer。
2. 原因集合为空时 `effectiveSec = configuredSec`（可能为 0）；`userInputZero`、`turnZero`、`interactionZero`、`compactionZero` 任一 active 时为 0。
3. 用户输入目标 A 必须晚于所有待处理输入的可见锚点；回合开始目标 A 必须晚于本 turn 的 `turn/start`。A 通过 `targetGenerations` 分别失效旧目标。
4. 用户输入/`turn/start` 的激活 flush 永不恢复临时零间隔；对应 generation 在 flush 之前推进。
5. 用户输入目标 A 发送后只清 `userInputZero`；回合开始目标 A 发送后只清 `turnZero`；另一个原因仍 active 时继续 0。
6. `/output-interval` 只改 `configuredSec`，不清除 `userInputZero`/`turnZero`/interaction/compaction 的原因、锚点或目标。
7. `running → idle` 强制清除所有 interval 原因、pending/claimed 锚点和目标；恢复配置值。
8. N 与压缩块/D/实时命令不恢复临时零间隔；N 与压缩块不消耗目标 A；它们都是普通 FIFO 完整块，footer 在 flush 时生成。
9. 每个 turn 的第一条 A 在生效 0 下立即 flush；它只结束 `turnZero`，是否同时结束 `userInputZero` 取决于该 A 是否晚于所有用户可见锚点。
10. 所有发送串行；`send` 调用顺序 = 气泡顺序。
11. 查不到 callId 的 result 不产生气泡。
12. 会话切换/主 agent 替换时丢弃未入发送链的输出状态；新会话输出不继承旧临时零间隔、锚点/目标、状态或指标。
13. footer status 由 flush 参数决定；N 没有独立 footer 状态，不在发送时重读。
14. flush 只有三种类型：生效 0 的立即 flush、生效 >0 的 interval timer、idle 的特殊 flush；其他事件只改变原因/FIFO 或绕过 FIFO，不新增类型。
15. 交互原因用 `interactionGeneration`/token 标识；reset/idle 使旧 token 失效，重复 end 幂等。
16. 每个 B 的 result 必须按 `owner.blockId` 绑定；多个 B 同时开放不会串块。A 内 result 必须按 `callId` 回填到对应 `ToolSegment`，不能按到达顺序追加。
17. 用户消息先由 `agent/inbox/claimed` 从 pending 移到 claimed，再由同一 id 的 `user/message` 变为可见；claimed-but-rejected/rewritten 在 A 或 `turn/end` 清理，用户输入失败不会永久阻塞目标 A。
18. FifoItem 的指标是关闭/创建时快照；聚合 footer 用最后一块指标 + 当前 ctx/status。
19. resetOutputState 把 status 置 idle、清空指标；pin 用 `agent.status` seed。
20. 同一个 turn 的错误只发送一条固定气泡；`turn/end` 无 step，去重按 turn。
21. N 在 `step/start` 之后入 FIFO，openBlocks 为空；N 排在更早块之后。
22. N 在 idle 聚合气泡中位于 footer 上方；对本次 idle 是 before，对上一个 idle 是 after。
23. N 必须留在 FIFO；唤醒型 N 依赖 `turn/start` 临时零间隔立即 flush。
24. 无异常开放 B 时，idle 时 FIFO 非空 -> flush idle footer，不发 D；FIFO 为空 -> 发 D。有异常开放 B 时按 5.7：running flush + D。
25. 每个 output timer 创建时捕获 `timerToken`；callback 先校验 token，旧 callback 不得 flush。
26. reset 先标记旧 A/B `closed` 再清空；已排队的 A/B timer 只能 no-op。
27. 用户输入原因和回合开始原因不合并；用户输入失败只结束用户输入原因，不能误伤仍等待首条 A 的回合开始原因。
28. `visibleAnchors` 非空表示仍有已可见输入在等目标 A；任何丢失清理都不能把这类用户输入原因结束。
29. `turn/end` 时若 `turnZero` 已产生未发送目标，标记 `open = false`；该目标之后变空时 `turnZero` 结束，不跨 turn 等新 A。
30. `output.closed = true` 后发送链不再调用 `send`，剩余队列丢弃；失败气泡固定为 `[发送失败] 消息未送达。`，自身失败不递归。
31. 压缩期间临时零间隔是布尔原因：`compaction/start` 置位；`compaction/summary` 只显示 K_summary，不清除原因；`compaction/end` 仅在 active 时清除并重算，无 active 时忽略；下一条 `turn/start`、`running → idle`、reset 强制清空。
32. K_start 来自 `compaction/start`，K_summary 来自 `compaction/summary`；两者都是普通 FIFO 完整块。`compact-checkpoint` user/message 不重复显示。
33. idle 标记只由 `running → idle` 的 idle flush 或 D 产生；手动压缩 K 的 idle footer 不是 idle 标记。
34. `/show-*` 只影响 render；状态机仍处理每个 call/result，空块按 trim 丢弃，不影响目标/窗口/FIFO 入队。call 被 `/show-tools` 过滤时 result 也不可见。
35. A/B 窗口的 `now` = `Date.now()`（处理时）；允许调度造成的少量偏差。
36. `CallRecord` 保存 `callId/name/args/owner/sourceAId`，不保存 turn/step 坐标；A 吸收用 `tool/call` 事件自己的 `turn/step`。
37. 手动压缩由 active `compaction/end`（含空闲 `/esc` 取消后的 end）、下一条 `turn/start` 或 reset 结束；无 active 的 end 忽略。
38. 主 agent 替换优先于压缩：reset 丢弃旧 compaction 状态，不补显示旧 K_summary。
39. 错误统一固定文案 `[错误] 当前回合失败。`；同一个 turn 先到先发，后到忽略；`agent/error` 立即发送，不缓存、不兜底；`turn/end` 无 step。
40. 同一 message 的全部 reasoning 显示为一个思考块；`thinkingMs` 按 dsh-tui 口径累计 reasoning 活跃时间（正文间隔不计，末段到最后一条 reasoning delta）；无法计算省略；只用 `assistant/message` 事件的 `data.stream` 重建，不引入 live stream。
41. `turn/end` 时 claimed 未可见按丢失移除；pending 保留；用户输入原因按剩余锚点/目标结算，不能因 claimed 残留到下一次 A。
42. 预登记但从未启动的 call 的 result，若来源 A 仍开放，必须先关闭来源 A 再入队 C；不能出现 C 排在 A 前。

## 11. 验证

至少覆盖：

- 多个 B 同时开放：B1/B2 的 result 按 callId/blockId 回到各自块，不串块；B1 超时后 C；B 的关闭/FIFO 顺序等于创建顺序。
- 预登记但从未启动的 call 补 `tool/result`：来源 A 仍开放时先关闭 A 再入队 C，FIFO 顺序是 A → C，不能出现 C 在 A 前；来源 A 已关闭时直接入队 C。
- 用户消息在 `imi_core_input` 激活 0；claim 前、`user/message` 前产生的 A 不成为目标；可见后首条 A 发送后只清 `userInputZero`。
- 多个用户消息排队：目标 A 必须晚于所有可见锚点；一个 A 发送后 `userInputZero` 结束。
- 用户消息投递失败（idle 或 running）：只结束 `userInputZero`；若 `turnZero` 仍 active，继续保持 0。
- 一条输入已写成 `user/message`、另一条被丢弃：清掉丢失输入不能结束用户输入原因；下一条 A 仍按可见输入成为目标。
- 可见输入后 A 被过滤为空：清 `targetAId` 但保留 `visibleAnchors`，同一 turn 内下一条 A 继续成为目标。
- `turn/end` 已清 `visibleAnchors` 后目标 A 才关闭为空：用户输入原因结束，不残留到下一次 A。
- `turn/end` 时 `turnZero` 有目标 A，之后该 A 才关闭为空：`turnZero` 结束；下一 turn 由其自己的 `turn/start` 重新建立原因。
- running 中用户消息失败且 `turnZero` 已结束：原因集合为空，恢复配置值，后续 A 不得因失败消息立即 flush。
- claimed 后 pre-step reject/rewrite/取消、没有 `user/message`：在该 step 的 A 或 `turn/end` 清理，不永久卡 0。
- 插话排队/未 claim 期间保持 0；claim 前丢弃时锚点失效并结束用户输入原因。
- `turn/start` 只激活 `turnZero`；用户输入锚点保留，一个 A 可同时结束两个原因。
- `turn/start` 激活 flush 发出上一 turn 的 A：可结束 `userInputZero`，但旧 `turnZero` 目标失效，本 turn 仍等自己的首条 A。
- 普通 `turn/end` 时目标 A 已产生但未发送：不提前结束原因，A 仍按 0 立即发送。
- 异步唤醒的 N 不恢复；新 turn 第一条可发送 A 结束 `turnZero`。
- interaction 开始 flush 并进入 0；结束恢复；结束与目标 A 交错时继续 0 到目标 A，flush 后再按派生规则重算。
- idle 强制恢复，即使目标 A 尚未发送。
- `/output-interval` 在临时零间隔中修改配置不清除原因；结束后使用新配置值。
- 目标 A 为空/丢弃时继续等锚点后的下一条 A。
- 指标快照：FIFO 中最后一块是旧 step 的 C，新 step 的 assistant/message 已更新全局指标，定时 flush 仍用 C 的快照；ctx/status 用当前值。
- 错误去重：同一个 turn 先到先发，后到忽略；`agent/error` 无 `turn/end` 也已立即发送，不需要兜底；`turn/end` 无 step。
- reset：`/new` 在运行中执行后，命令回复不带 footer；下一次 FIFO flush 的 footer 用当前 status、指标为 `--`；新 agent 初始 idle 被 pin seed。
- N 在 `step/start` 之后入 FIFO，排在更早的 A/B 之后。
- N 在 idle 之前进入 FIFO，interval >0：idle flush 产生 N + idle footer 气泡，N 在 footer 上方，不发 D。
- N 在 idle 之前已被 timer/用户输入/turn/start 等 flush：N 气泡在 idle 标记之前。
- N 在 idle 之后（唤醒）：turn/start 临时零间隔使 N 立即 flush，N 气泡在 idle 标记之后。
- N 在下一个 idle 气泡 M2 里：对 M2 是 before，对上一个 idle M1 是 after。
- idle 时 FIFO 非空就聚合 idle footer、不发 D；带异常开放 B 时 running flush 后发 D。
- N 不恢复临时零间隔、不消耗目标 A；N 与 target A 交错时 target 仍按规则清除。
- N 在会话切换时未 flush 被丢弃；已入发送链的 N 先发完。
- 实时命令/审批/问答/错误不带 footer；idle 标记只来自 idle flush 气泡和 D。
- `userInputZero` + `turnZero` + interaction 叠加：清除一个原因后仍为 0，最后一个原因清除才恢复；目标 A 清除原因不启动 timer。
- A/E 在 `/show-thinking off` 且只有 reasoning 时 render 为空，不发送；目标 A 渲染为空时清对应原因的 `targetAId`，下一条 A 成为该原因的目标。
- 慢 `send` 不改变入队顺序；失败气泡不重放。
- 首次创建主 agent 不重置 `onUserInput` 刚激活的 `userInputZero`；`/new`/`/resume` 的 reset 发生在输入之前。
- reset 清空主 agent pin；旧 agent 的 status/session 事件不再进入输出状态机。
- 插件晚加载/`/resume` 只 seed live 主 agent，不重放历史输出。
- 维护（compaction）不产生 `running → idle`，不触发 idle 强制恢复；下一次 `turn/start` 更新目标。
- reset/idle 后旧 interaction token 的 end 被忽略；重复 end 幂等，不重复 flush/timer。
- reset 后旧 output timer 已排队：token 不匹配，不 flush 新 FIFO；旧 A/B timer callback 因 `closed` 不产生气泡。
- `toolSettleDelayMs = 0`：A 立即关；每个 call 的 B 立即关；随后 result 走 C。
- A 内两个 call：`tool/result` 按 callId 回填，渲染顺序是 call1+result1、call2+result2，不是按 result 到达顺序。
- 实时命令/审批/问卷/错误、状态提示、`[发送失败]` 都不带 footer；D 不带 footer；压缩块 K_start/K_summary 是普通完整块，footer 在 flush 时生成。
- `compaction/start` 使压缩期间临时零间隔生效、flush FIFO、K_start 立即 flush；`compaction/summary` 的 K_summary 立即 flush，但不恢复 interval；active `compaction/end` 恢复，无 active 的 end 忽略且不动已有 timer。
- `/show-compact off` 时没有 K_summary，但 K_start 仍显示，压缩期间临时零间隔仍生效并在 `compaction/end` 结束。
- 摘要 render 为空时没有 K_summary，不能只发 `[压缩摘要]` 前缀；`compaction/end` 仍恢复。
- `agent/error` 立即发送；同一个 turn 由 `lastError` 去重；不需要 `turn/start`/idle 兜底；`turn/end` 无 step。
- N 最多 20 行；`/show-subagent-result` off 时 `subagent-settled` 不显示；N 作为普通 FIFO 完整块参与 idle 聚合。
- `output.closed = true` 后 `send` 不再被调用；失败气泡自身失败不递归。
- 一次 flush 只调用一次 `send`；footer 在 flush 时生成。
- `step/start`/`turn/start` 有异常开放 B：warning、按创建顺序关闭、running footer。
- claimed 但未 visible 的输入遇到 `turn/end`：按丢失移除；没有 pending/visible/目标时原因结束。
- 手动 `/compact` 在 idle：K_start/K_summary 带 idle footer 但不是 idle 标记，不发 D；`/esc` 取消后由 active end 清除；缺失 end 时 `turn/start` 或 reset 兜底，不把 0 带进下一 turn。
- `compaction/start` 置位、`compaction/summary` 只产生 K_summary、active `compaction/end` 清除；无 active 的 end 不改 interval 或 FIFO timer；不做 id 配对。
- `/show-tools` 隐藏 call/result：只影响 render；call/result 仍创建/关闭块；call 被隐藏时其 result 也不显示，不能出现 only-result 气泡；render 为空的 A/B/C 按空块丢弃，目标 A 按空目标处理。
- A/B 窗口用处理时 `Date.now()`：事件循环阻塞时 A/B/C 归属允许少量偏差，但仍用同一个 `now` 比较。
- 同一个 turn 两个 `agent/error`：只发一条固定错误气泡；先到 `turn/end` error 也一样；不按 step 比较。
- `assistant/message` 预登记后 `tool/call` 按自身 `turn/step` 被 A 吸收；不依赖 `CallRecord` 坐标。
- `thinkingMs`：reasoning 始终显示一块，时长累计活跃区间（正文间隔不计，末段到最后一条 reasoning delta）；有 reasoning 时显示整数秒，缺记录/算不出省略。
- 主 agent 替换时旧 compaction 状态丢弃；新 agent 的 compaction 必须重新 start。

## 12. 相关文档

- [完整块与输出顺序](../requirements/output-flow.md)：对外行为。
- [状态与底栏](../requirements/status-footer.md)：footer 与指标。
- [工具与渲染](../requirements/tools-and-rendering.md)：工具文本、异步通知标签与截断。
- [命令与配置](../requirements/commands-and-config.md)：`/output-interval`、`/show-*`。
- [输入、插话与 `/esc`](../requirements/input-turn-control.md)：插话成功/未送达、`/esc`。
- [审批与问卷](../requirements/interactions.md)：交互提示、答案、超时、`/esc`。
- [backend 合同](backend-contract.md)：发送并发、backend FIFO、失败语义。
- [事件序列](../research/dsh-agent-event-sequence.md)：核心事件文法。
- [异步消息](../research/dsh-async-events.md)：job/subagent/inbox 事实。
- 块、FIFO、call registry、发送链的数据结构见本文第 2/3 节。
