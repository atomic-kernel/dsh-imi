# 输出状态机、FIFO 与发送链

> 实现设计；对外行为见 [完整块与输出顺序](../requirements/output-flow.md)、[状态显示与转变时序](../requirements/status-flow.md)。
> 本文只写实现：事件、状态、timer、伪代码、不变量；渲染文案、footer 格式、命令语法引用 requirements 对应文档。
> 核心事件依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)；异步事件依据见 [DSH 异步消息](../research/dsh-async-events.md)；压缩、inbox 与错误依据见 [DSH 压缩、inbox 与错误事件](../research/dsh-compaction-events.md)。
> UB（按原因判定：发送通道失败、未捕获异常、不变量破坏）出现后按 [需求总原则 · 失败提示与未定义行为](../requirements/README.md#失败提示与未定义行为) 处理；本文后续顺序保证不再适用。预期错误文案不是 UB。
> 本设计不做重放、重连、恢复、重试、备份/容灾；可靠性由 DSH 核心与 backend 保证。

本设计采用以下简化：

- 目标 A 只用块 id 指针，没有 generation / `targetGenerations`；
- 没有 RunToken：用户唤醒不发起始标记；非用户唤醒用排除法归因即时发自动标记；唤醒锚点用投递台账；
- 工具调用只有一个 `calls` registry，问卷调用用 `null` 哨兵；
- 投递失败只有一个删除入口；批量丢失只用一个布尔标记，不用 depth；
- 用 `pump()` / `restart()` 取代 `sync(bool)`；
- 所有 `/show-*`、截断、footer 等展示决策收进纯渲染函数，状态机不读显示偏好；
- 所有完整块（A/B 的关闭、C/E/N/K 的创建）都经过同一个 `finalize(block)`；`FifoItem` 不携带 `kind`；
- `calls` 在 `turn/end`、idle 与 reset/close 清理；`turn/end` 后的迟到 result 只告警，idle 清是缺少 turn/end 的防御。

---

## 1. 边界与硬约束

### 1.1 模块划分

```text
DSH session/event + agent 事件
        │ 同步回调
        ▼
输出状态机（本文主体，core 内单实例）
  ├─ delivery 投递台账            （§6）
  ├─ zero 临时零间隔原因/目标 A   （§7）
  ├─ openBlocks + FIFO + timer    （§8/§9）
  ├─ calls 工具调用登记           （§8）
  ├─ metrics 指标                 （§5）
  ├─ 唤醒锚点/自动标记             （§12）
  └─ SendChain 单消费者发送链     （§14.3）
        │
        ├─ finalize(block)         统一出口：render → FifoItem | null
        │    └─ render(block, prefs)  纯函数：块 + 显示偏好 → 文本
        ├─ footer(status, ctx, metrics) 纯函数：footer 文本
        └─ core 的输入分流、交互和会话流程
```

- 状态机拥有：`mainAgent`、`status`、`delivery`、`zero`、目标指针、`openBlocks`、FIFO、flush timer、`calls`、`runAnchor`、指标、发送链、`closed`。
- `render(block, prefs)` 是纯函数：输入块和当前窗口显示偏好快照，输出文本；空文本 = 空块丢弃。它不改变块、原因、目标或 FIFO；更新 `prefs` 由 core 的 `/show-*` 命令负责。
- 状态机只读 `toolSettleDelayMs`、`outputIntervalSec`；三个宽度、`separator`、`markdown` 与 `/show-*` 归渲染器/窗口偏好；`flush` 只从 `prefsSnapshot()` 读分隔与 markdown 来决定块间和 footer 拼接。本版没有交互超时配置。
- core 负责输入分流、创建 `UserMessage`、`agent.steer/followup`、命令、审批/问卷、会话创建/恢复/切换；状态机只做输出流控。
- backend 负责发送队列、分段、输出点和失败语义，见 [backend 合同](backend-contract.md)。

### 1.2 硬约束

1. 事件驱动单状态机；`session/event`、`agent/status`、`agent/inbox/*`、`agent/error` 的 handler 都是同步回调。
2. handler 内不得先 `await` 再改状态或入队。交互 prompt 的 `await` 只用于「发送结果 + active 检查」，不参与 FIFO/原因/目标状态转移。
3. 一个进程 = 一个 backend = 一个 bot = 一个窗口 = 最多一个会话；只处理当前 `mainAgent`/其 session 的 live 事件，不重放历史。
4. 块关闭后不再修改；已进入 FIFO 的文本不再重渲染。
5. 所有输出（A/B/C/E/N/K、D/自动标记、命令、错误、状态提示、审批/问卷提示）走同一个发送链；`send` 调用顺序 = 气泡顺序。
6. 异常路径从简：只保证对应异常提示可见；不补发、不重试、不恢复、不重新武装。
7. `imi_backend_send` 不得在同步栈内调用 `imi_core_input`；入站消息只从 backend 独立回调进入核心。

### 1.3 主流程

```text
session events ──► A/B（窗口，可吸收工具）┐
                 └ C/E/N/K（创建即完整块） ├─► finalize ─► FIFO ──pump/flush──► SendChain ──► backend
agent/status ──► idle 流程 ──► idle footer 或 running footer + D ──► SendChain
实时输出（命令/提示/错误/插话通知/D/自动标记）──────────────────────────► SendChain
```

### 1.4 固定文本与计时

```text
FAIL_TEXT       = '[发送失败] 消息未送达。'   // 仅发送通道失败/UB
DISCARD_TEXT    = '[消息] 已丢弃。'
LOST_TEXT       = '[消息] 未送达。'
BLOCKED_TEXT    = '[消息] 可能未送达。'
ERROR_TEXT      = '[错误] 当前回合失败。'
IDLE_TEXT       = '[状态变更] idle'
AUTO_WAKE_TEXT  = '[状态变更] 模型自动唤醒'
STEER_OK_TEXT   = '[插话] 已进入当前回合'
STEER_FAIL(reason) = `[插话] 未送入：${reason}`
```

- 这些固定文本只用于实时旁路（D/自动标记/丢弃/未送达/blocked/发送失败/错误/插话提示）；完整块与 footer 文案全部由 renderer 按 requirements 生成。
- `FAIL_TEXT` 只用于发送链 false/throw 的补偿；`DISCARD_TEXT` 用于 `/esc`、`/resume`、`/new` 切换等主动丢弃；`LOST_TEXT` 用于投递失败或领取后未进入模型；`BLOCKED_TEXT` 用于 blocked pending。

---

## 2. 事件源与过滤

### 2.1 事件表

| 事件 | 处理 |
|---|---|
| `session/event` `assistant/message` | 展开 stream；非 `interrupted` 记录指标，`interrupted` 取 `latestSnapshot()`；创建 A；`failClaimed()`；`settleUser()`；选目标 A；开放 A 并启动工具窗口 |
| `session/event` `assistant/attempt` | 展开 stream、记录首条流；创建 E；`emit(E)` |
| `session/event` `tool/call` | 问卷工具写 `calls.set(callId, null)`；其它吸收进开放 A 或创建 B |
| `session/event` `tool/result` | 按 `callId` 查 registry 并删除；`null` 静默返回；查不到告警；否则回填 A/B，或创建 C |
| `session/event` `step/start` | 告警异常开放 B；drain A/B；生效 0 时 `flush('running')`，否则 `pump()`；`metrics.beginStep()` |
| `session/event` `turn/start` | 清压缩兜底；替换 `zero.turn`；告警/drain；`flush('running')` |
| `session/event` `turn/end` | 错误去重/兜底；blocked 提示；`failClaimed()`；用户/turn 原因收尾；清 `calls`；**不 flush、不提前关闭 A/B** |
| `session/event` `request/context` | 更新 `ctxWindow` |
| `agent/status` `idle → running` | `status = 'running'`；排除法归因：非用户 → `enqueue(AUTO_WAKE_TEXT)`；用户 → 记录 `runAnchor`；不发用户气泡 |
| `agent/status` `running → idle` | idle 流程：清 `runAnchor`、清原因、drain、idle footer 或 running footer + D |
| `agent` `agent/inbox/claimed` | 标记 claimed；message id 不是当前 `runAnchor` 时发插话成功（running-only 状态气泡）；anchor 不发 |
| `agent` `agent/inbox/discarded` | 仅已登记条目：删除；批量内记丢失，批量外发一条 `DISCARD_TEXT`；`settleUser()` |
| `session/event` `user/message` source `user` | 删除对应投递条目；删除成功且有 `zero.user` 时置 `hasVisible`；不显示 |
| `session/event` `user/message` 异步白名单 source | 创建 N；普通完整块入 FIFO |
| `session/event` `user/message` source `compact-checkpoint` | 忽略（K_summary 已从 `compaction/summary` 展示） |
| `session/event` `user/message` 其他 source | 忽略 |
| `session/event` `compaction/start` | `zero.compaction = true`；`restart()`；创建 K_start |
| `session/event` `compaction/summary` | 仅压缩 active 时创建 K_summary；**不结束**压缩零间隔 |
| `session/event` `compaction/end` | 仅 `zero.compaction` active 时清除并 `restart()`；否则忽略 |
| `session/event` `compaction/prune` / `job/settled` | 忽略 |
| `session/event` `agent/inbox/spliced` | 不监听 |
| `agent` `agent/error` | 同一 turn 只发一条固定错误；立即实时发送 |
| `agent` `agent/created` | 忽略；由 core 显式 `attachMainAgent` |
| `agent` `agent/disposed` | 仅当前 main 时 `resetOutputState()` |
| 其他 live/session 事件 | 忽略（`step/end`、`agent/assistant-stream`、`system/message` 等） |

### 2.2 过滤与同步

- 主 agent = 当前会话的 agent。`session/event` 只接受 `session === mainAgent.session`；agent 事件只接受 `agent === mainAgent`；只处理 `origin !== 'subagent'` 的 agent。
- `agent/status` 用 `{ prepend: true }`，让 idle 清理（清 `steer`、清 `runAnchor`、发 idle 标记）尽量先于其他 listener 同步触发的 followup；这是正常路径的顺序假设，依赖 Cordis 的 prepend 排序，不是对所有 listener 的绝对保证。实现/测试需确认 dsh-imi 的监听先于可能同步 followup 的监听。
- 插件启动时没有活动 agent；首个会话创建后由 core `attachMainAgent`。只处理 attach 后的 live 事件，不重放。
- `session/event` 与 `agent/status` 不是同一条带统一 seq 的流，但单观察者 + 同步 handler 下合并顺序确定。
- 异步 `user/message` 在其消费 step 的 `step/start` 之后、该 step 的 `assistant/message` 之前写入；N 入 FIFO 时 `openBlocks` 已由 `step/start` 清空。
- `compaction/start.turn = null` = idle 手动压缩：没有 turn 原因；K 的 footer 取当前 status（通常 idle），但不是 idle 标记、不发 D。
- 不监听 `step/end`、`agent/assistant-stream`、`job/*`、`system/message` 等：A/B 的关闭点见 §8；输出只消费结算后的 `assistant/message`/`assistant/attempt`，不做实时流式渲染。
- 问卷工具只认 `name === 'ask_user_question'`；它的 call/result 只维护 `calls` 的 `null` 哨兵，不进入块流水线。

---

## 3. Core 接口

```text
inputBegin(messageId, { steer }) -> boolean
noteDirectWake(messageId)
clearDirectWake(messageId)
inputDeliveryFailed(messageId, reason)

beginInputLossBatch() / endInputLossBatch()

onInteractionStart() -> InteractionToken
isInteractionActive(token) -> boolean
onInteractionEnd(token) -> boolean

currentCtx() -> { used?, window? }
setOutputInterval(sec)
sendRealtime(text) -> Promise<boolean>
attachMainAgent(agent)
resetOutputState()
closeOutput()

wire(ctx) -> () => void
```

- `inputBegin` 必须在实际投递**之前**调用：core 先创建 `UserMessage` 拿到 id，再登记，再 `agent.steer/followup`。`false` = 输出已关闭，core 不应投递。
- `noteDirectWake` / `clearDirectWake`：core 在**可能唤醒空闲 agent** 的 `agent.followup` 或 `agent.steer` 调用前 `noteDirectWake(id)`；`idle → running` 翻转时消费该槽。调用抛错或确认没有发生翻转时 core 调 `clearDirectWake(id)`；`inputDeliveryFailed`、idle、reset、close 也清空。`noteDirectWake` 覆盖直接用户唤醒，不依赖 delivery 首个 pending 猜测。
- `inputDeliveryFailed` 的 `reason` 由 core 提供短中文原因；状态机只插入 `[插话] 未送入：<原因>`，不解析、不翻译。
- `currentCtx()` 返回与 footer 同口径的 `{ used?, window? }`；footer 与 `/status` 共用，算不出时字段省略。
- `wire(ctx)` 注册 §2 的 live 监听（`session/event`、`agent/status`、`agent/inbox/{claimed,discarded}`、`agent/error`、`agent/disposed`）并返回 disposer；core 在创建状态机后调用一次，重复调用 no-op。事件过滤（main agent/main session）和 `agent/status` 的 `{ prepend: true }` 都在状态机内完成；foundation 不重复订阅这些事件。
- idle 手动压缩期间收到的普通消息在收到时调用 `inputBegin`，但不参与唤醒锚点/计数，直到压缩结束后的翻转或领取；压缩结束后按 anchor 规则处理。core 在启动手动压缩（`compactNow`）前不得插入 `await`（`compaction/start` 在首个 await 前同步 append）；不能保证该顺序时，此窄竞态按异常路径处理。
- `steer` 由 core 判定（agent 正在运行、无交互）；状态机只记录条目状态。
- `inputDeliveryFailed` 只用于「可见前」的同步投递失败；条目已不存在时 no-op。
- 批量接口只包住一次同步批量丢弃；core 不得在逐条丢弃之间 `await`，也不得嵌套调用。凡一次同步操作会触发多条 `agent/inbox/discarded`（`/esc` 丢弃排队、`/resume` 中断旧 turn、core 主动执行的同步 `agent.cancel()`），core 都必须用 `beginInputLossBatch`/`endInputLossBatch` 包住。core 主动切换会话（`/new`、`/resume`、主 agent 替换）时，必须在 dispose 旧 agent 前用同一 batch 包住一次同步 `agent.cancel()`：DSH dispose teardown 会在 batch 之外以 `keepInbox:false` 清空 inbox（见 §6.3）；宿主/Cordis 卸载触发的 dispose 行为相同（同样会清空 inbox），但 core 不主导该路径，不能保证在 dispose 前成对 batch；该路径按 close/UB 处理。`/esc` 的确认气泡必须在开始批量丢弃前入队，保证确认先于 `DISCARD_TEXT`。
- 交互提示、审批/问卷重发、问卷指导气泡都用 `sendRealtime` 并 **await**；`await` 后先 `isInteractionActive(token)`，再决定 fail-closed 或继续。回答/取消与提示发送结果竞态以先到者为准。
- `sendRealtime` 就是发送链 `enqueue`：不经过 FIFO、不带 footer、不改变零间隔原因/目标。`/output-interval` 和审批/问答开始/结束时对 FIFO 的处理在 §11。
- `/output-interval` 的命令回复必须在 `setOutputInterval` 之后入队；如果设置导致 FIFO 立即 flush，回复排在已 flush 正文之后。
- `resetOutputState` 不置 `closed`、不清发送链、不改 `configuredSec`。
- `closeOutput` 先 `failAll()` 再置 `closed`，然后清理状态；之后 `enqueue` 一律 resolve false。
- `/show-*` 偏好由 core 的窗口命令维护，交给渲染器；状态机不读、不缓存这些偏好。

---

## 4. 运行时状态

### 4.1 状态机对象

```text
Machine = {
  mainAgent: Agent | null,
  status: 'idle' | 'running',
  runAnchor: MessageId | null,   // 本次 run 的唤醒锚点；自动 run 为 null
  directWake: MessageId | null,  // noteDirectWake 写入；idle→running 消费；失败/reset 清

  delivery: Map<MessageId, DeliveryEntry>,
  lossBatch: { lost: boolean } | null,   // null = 不在批量内

  zero: {
    user?:        { targetAId: string | null, hasVisible: boolean },
    turn?:        { targetAId: string | null, open: boolean },
    interaction?: InteractionToken,
    compaction:   boolean,
  },

  openBlocks: (A | B)[],       // 创建顺序
  fifo: FifoItem[],
  flushTimer,
  configuredSec: number,

  calls: Map<CallId, CallRecord | null>,   // null = 问卷隐藏调用
  metrics: MetricsState,
  lastErrorTurn: number,
  closed: boolean,
}
```

### 4.2 块与台账

```text
DeliveryEntry = {
  claimed: boolean,
  steer: boolean,          // 同步拒绝时用插话失败文案；成功由 runAnchor 判定
}

A = {
  id, kind: 'assistant', turn, step,
  reasoningText, thinkingMs,
  text,
  segments: ToolSegment[],          // 按 call 顺序
  metrics: BlockMetrics,
  deadline, timer, closed,
}
B = {
  id, kind: 'tool', name, argsRaw,
  result?: ToolResult,
  metrics: BlockMetrics,
  deadline, timer, closed,
}
C = { id, kind: 'result', name, result: ToolResult, metrics: BlockMetrics }
E = { id, kind: 'attempt', reasoningText, text, metrics: BlockMetrics }
N = { id, kind: 'async', source, text, metrics: BlockMetrics }
K = { id, kind: 'compact', phase: 'start' | 'summary', summaryText?: string, metrics: BlockMetrics }

ToolSegment = { callId, name, argsRaw, result?: ToolResult }
ToolResult   = { text, isError, error?: { name, code, reason? }, meta? }
FifoItem     = { id, text, metrics: BlockMetrics }
BlockMetrics = { ttft?, tps? }
CallRecord   = { name, ownerId: string }
InteractionToken = {}      // 对象身份
```

- 所有块的 `id` 由机器内单调计数器生成，全块唯一；`FifoItem.id` 与来源块一致。
- `A.segments` 只由 A 窗口内、同一 turn/step 的非问卷 `tool/call` 创建；每段按 `callId` 回填结果。
- `B` 自带 call 信息；`C` 只需要工具名（`[工具结果] 工具名`，错误另加 `[dsh错误：工具失败]` 标记），因此 `CallRecord` 只存 `name` 与 owner 块 id；`B` 不再重复存 `callId`。
- `calls` 的值：问卷调用为 `null`；其它为 `CallRecord`。`null` 与「查不到」必须区分。
- `FifoItem` 只保留目标匹配需要的 `id`、最终文本和指标快照；不携带块类型或目标标记。footer 只取最后一项的指标，目标只按 id 匹配，idle 标记按 `hadB` 判定，N/idle 顺序按 FIFO 顺序，均不需要 `kind`。
- `effectiveSec() = (zero.user || zero.turn || zero.interaction !== undefined || zero.compaction) ? 0 : configuredSec`。
- 初始：`mainAgent=null`、`status='idle'`、timer 空、`delivery` 空、`lossBatch=null`、`zero={compaction:false}`、open/FIFO 空、`configuredSec` 来自 `outputIntervalSec`、`calls` 空、`lastErrorTurn=-1`、`closed=false`。
- `status` 只在 `agent/status` 变化/pin 时更新；handler 用 `status === next` 防御重复。
- 没有 `run` / `generation` / `targetGenerations` / `steerEligible` / `suppressedCalls` / 批量深度。

---

## 5. 指标

- `MetricsState` 由 machine 持有并更新（`recordFirstStream`/`messageMetrics`/`latestSnapshot`/`currentCtx`）；presentation 只提供纯计算（stream 展开、token 判定、ttft/tps/thinkingMs），不持有状态。

```text
MetricsState = {
  ctxWindow?: number,
  lastUsage?: { inputTokens, cacheReadTokens?, cacheWriteTokens? },
  latest: BlockMetrics | null,
  stepStartAt?: number,
  firstStreamRecordAt?: number,
}
```

### 5.1 流展开与生命周期

每个 `assistant/message` / `assistant/attempt` 只展开一次：

```text
records = expandAssistantStream(event.data.stream)   // [{ time, chunk }]，保留原始顺序与时间
```

- `recordFirstStream(records)`：取 `records` 中最早的 `time`（通常即 `records[0]`，首条流式记录，通常是 block-start），与已有值取 min（first-wins，包含 attempt）。空 stream 不更新。
- `messageMetrics(event, records)`：计算 ttft/tps，更新 `latest` 和 `lastUsage`，返回新的 `BlockMetrics`。
- `assistant/attempt`：`recordFirstStream(records)`，E 的指标取 `latestSnapshot()`；attempt 自身不计/不展示 ttft/tps，但其首条流仍参与 step ttft first-wins。
- `step/start`：drain 之后 `beginStep(event.time ?? Date.now())`，写 `stepStartAt`、清 `firstStreamRecordAt`。
- `request/context`：`ctxWindow = data.contextWindow`；字段缺失时置 `undefined`（不保留旧值）。
- `latestSnapshot()` 返回 `latest` 的副本，无则空 `BlockMetrics`；B/C/E/N/K 创建时取快照。
- `A.metrics` 在创建时确定；`close`/`finalize` 只复制，不重算、不更新 `latest`。
- `metrics.clear()` 清空以上全部；reset/attach 使用。

### 5.2 ttft（step 口径，first-wins）

```text
ttft = firstStreamRecordAt - stepStartAt     // 两者都存在且差值 >= 0 才输出
```

- `firstStreamRecordAt` 由成功结算的 `assistant/message` 与任意 `assistant/attempt`（失败尝试也算）的首条记录时间按 min 累加；`interrupted: true` 的 message 不参与 first-wins。
- 算不出（无记录、无 step 起点、差值为负）时省略，footer 显示 `--`。

### 5.3 tps（step 口径，只在成功结算的 `assistant/message` 上计算）

```text
start = first r in records where isTokenDelta(r.chunk) -> r.time
decodeMs = event.time - start
outputTokens = event.data.usage?.outputTokens
tps = outputTokens / (decodeMs / 1000)
```

```text
messageMetrics(event, records):
  ttft = (firstStreamRecordAt != null && stepStartAt != null
          && firstStreamRecordAt >= stepStartAt)
         ? firstStreamRecordAt - stepStartAt : undefined
  start = firstTokenTime(records)
  decodeMs = start != null ? event.time - start : undefined
  outputTokens = event.data.usage?.outputTokens
  tps = (decodeMs > 0 && Number.isFinite(outputTokens) && outputTokens >= 0)
        ? outputTokens / (decodeMs / 1000) : undefined
  if (event.data.usage) lastUsage = event.data.usage
  latest = { ttft, tps }
  return latest
```

- `firstTokenTime(records)` = 第一条满足 `isTokenDelta(r.chunk)` 的记录的 `r.time`；没有则 undefined。
- `isTokenDelta` 的判定沿用 DSH：非空 text/reasoning、非空 tool-call arguments，或 name-bearing tool-call；block/usage/finish/空 delta 不算。
- 仅在 `start` 存在、`decodeMs > 0`、`outputTokens` 为非负有限数时输出 tps；失败/中止 attempt 不计入；`interrupted: true` 的 `assistant/message` 仍展示 A，但**不调用** `messageMetrics`，不计入 tps/ttft，也不更新 `latest`/`lastUsage`；A 使用 `latestSnapshot()`（无则空）。
- `lastUsage` 只在成功结算且未 interrupted 的 `assistant/message` 中、`event.data.usage` 存在时更新；缺失时保留上一次可用的 usage。`assistant/attempt` 不更新 `lastUsage`；ctx 回退使用最近一次成功值（见 [状态与底栏](../requirements/status-footer.md) §6）。

### 5.4 thinkingMs（A 专用）

用同一份展开记录按“reasoning 活跃段”累加：

```text
computeThinkingMs(records, settledAt):
  total = 0
  activeStart = undefined
  for r of records:
    if (r.chunk.type === 'reasoning-delta' && r.chunk.text !== ''):
      if (activeStart == undefined) activeStart = r.time
    else if (isTokenDelta(r.chunk)):        // 非空 text / 非空 tool-call token
      if (activeStart != undefined):
        total += max(0, r.time - activeStart)
        activeStart = undefined
  if (activeStart != undefined):
    total += max(0, settledAt - activeStart)
  return total > 0 ? total : undefined
```

- 一个 reasoning 活跃段 = 从该段第一个非空 reasoning delta，到其后第一个非空 text/tool-call token；没有后续 token 时用 `assistant/message` 的结算时间。
- `reasoning → text → reasoning` 是两个段：中间 text 的间隔不计入；多段求和；同一 message 只显示一个思考段与一个时长。
- block/usage/finish/空 delta 不结束 reasoning 段；tool-call 的 name 或 arguments 非空才算 token。
- 时间来自 `data.stream` 重建，接受与 dsh-tui 本地 wall clock 的少量偏差。显示口径（整数秒、`>= 1s` 才显示）由 renderer 处理。

### 5.5 currentCtx（flush 时同步读取，不缓存 used）

```text
view = mainAgent
  ? safeRead(() => ctx.sessionProjections.snapshot(mainAgent.session, ['contextPressure']).values.contextPressure)
  : undefined
fb = mainAgent ? safeRead(() => ctx.tokenMeter.contextPressure(mainAgent.session)) : undefined

used = view?.projectedTokens
    ?? view?.pressureTokens
    ?? fb?.pressureTokens
    ?? (lastUsage
          ? lastUsage.inputTokens
            + (lastUsage.cacheReadTokens ?? 0)
            + (lastUsage.cacheWriteTokens ?? 0)
          : undefined)

window = ctxWindow ?? view?.contextWindow ?? fb?.contextWindow
if (!Number.isFinite(used) || used < 0) used = undefined
if (!Number.isFinite(window) || window <= 0) window = undefined
return { used, window }
```

- `safeRead(fn)` 捕获读取异常并返回 `undefined`；读取失败/字段缺失都按 `undefined` 处理。`used` 必须是非负有限数，`window` 必须是正有限数，否则省略（伪代码在 return 前统一过滤）。
- 所有算不出的指标一律省略，footer 显示 `--`；ctx 百分比上限、四舍五入、k 格式见 [状态与底栏](../requirements/status-footer.md)。
- `currentCtx()` 是 footer 与 `/status` 共用的纯读取助手，返回 `{ used?, window? }`；通过状态机 Core 接口暴露，不把 used 缓存在状态机里。

---

## 6. 投递台账与插话成功

### 6.1 生命周期

```text
inputBegin(id, { steer }):
  if (closed) return false
  if (delivery.entries.has(id)) { warn('duplicate message id'); return true }
  rec = {
    claimed: false,
    steer: Boolean(steer) && status === 'running',
  }
  delivery.set(id, rec)

  if (zero.user) zero.user.targetAId = null
  else zero.user = { targetAId: null, hasVisible: false }

  restart()
  return true

claimed(id):
  rec = delivery.get(id)
  if (!rec) return
  if (rec.claimed) return
  rec.claimed = true
  rec.steer = false
  if (id !== runAnchor):
    enqueue(STEER_OK_TEXT)          // running-only 状态气泡兼消息终态

visible(id):
  if (delivery.delete(id) && zero.user) zero.user.hasVisible = true

discarded(id):
  if (!delivery.delete(id)) return
  settleUser()
  if (lossBatch) lossBatch.lost = true
  else enqueue(DISCARD_TEXT)

inputDeliveryFailed(id, reason):
  rec = delivery.get(id)
  if (!rec) return
  delivery.delete(id)
  if (directWake === id) directWake = null
  enqueue(rec.steer ? STEER_FAIL(reason) : LOST_TEXT)
  settleUser()

failClaimed():
  if (dropEntries(rec => rec.claimed)) enqueue(LOST_TEXT)

failAll():
  if (dropEntries(() => true)) enqueue(DISCARD_TEXT)

dropEntries(predicate):
  lost = false
  for (id, rec) of [...delivery]:
    if (predicate(rec)):
      delivery.delete(id)
      lost = true
  return lost

hasPendingDelivery():
  return [...delivery.values()].some(rec => !rec.claimed)

settleUser():
  if (zero.user
      && delivery.size === 0
      && !zero.user.hasVisible
      && zero.user.targetAId == null):
    zero.user = undefined
```

- `discarded` / `inputDeliveryFailed` **必须先确认条目已登记**：`agent/inbox/*` 会包含异步通知、命令内部消息等从未登记的 id，重复/迟到通知也可能出现；未登记一律 no-op，不能发丢弃/未送达提示。
- `visible` 只认已登记 id；命令内部 `source.kind === 'user'` 的 `user/message` 删除不到条目，因此不置 `hasVisible`、不显示、不作为人类证据。
- `failClaimed` 只删 claimed、不删 pending，发 `LOST_TEXT`；`failAll` 删 pending+claimed，发 `DISCARD_TEXT`；两者每次调用最多一条。
- pending 跨 idle 保留；claimed 未可见不跨 turn/idle，按丢失处理。
- `settleUser` 不自行 `pump()`；正常路径下它发生时生效值为 0、FIFO 已为空。这个不变量由 §9 和 §15 共同保证。

### 6.2 `steer` 与成功判定

- 登记时 `steer = core 传入的 steer && status === 'running'`。它只承担“可见前同步失败时用 `STEER_FAIL(reason)` 还是 `LOST_TEXT`”这一件事；成功不再由 `steer` 决定。
- 成功由 `runAnchor` 判定：claim 时 message id 不是当前 run 的 `runAnchor` 就发 `STEER_OK_TEXT`；是 anchor 就不发，等 run 的 idle 标记。成功同时是 running-only 状态气泡（兼消息终态），不额外开 run 格。
- claim 时清 `steer`；idle 时把 `delivery` 中所有剩余条目的 `steer` 清零并清 `runAnchor`。
- 因此：
  - 同一 run（含后续 turn）的非 anchor claim 发成功；
  - idle 之后被新 run claim：若是新 run 的 anchor 不发成功，否则发成功；
  - 同步 steer 拒绝发生在 claim 之前，仍用插话失败文案；
  - followup / 会话创建失败 `steer` 为 false，用 `LOST_TEXT`。
- 不需要单独的 `steerEligible` 或 RunToken。
- claim 之后才出现的丢失走 `LOST_TEXT`（成功状态气泡已经发出）；如果实际是发送通道失败，再按 UB 处理。

### 6.3 `runAnchor` 与批量

- `runAnchor` 是 run 级状态，不是 delivery 字段：直接用户唤醒时取 `followup` 同步栈内那条消息 id；latched/abort re-kick 时取翻转时 pending 的第一条普通用户消息 id；自动唤醒为 null。
- `agent/inbox/claimed` 时查 delivery：若 message id 不是当前 `runAnchor`，发 `STEER_OK_TEXT` 并关闭该消息；若是 anchor，不发成功，等 idle 标记关闭。
- idle/reset/close 清 `runAnchor`；后续 run 重新确定。
- 批量丢失：

```text
beginInputLossBatch():
  lossBatch = { lost: false }

endInputLossBatch():
  if (lossBatch == null) return
  lost = lossBatch.lost
  lossBatch = null
  if (lost) enqueue(DISCARD_TEXT)
```

- 批量内 `discarded` 只置 `lossBatch.lost`；批量外每次 discard 一条。
- 批量不嵌套；reset 把 `lossBatch` 置 `null`，旧 batch 的 end 不会在 reset 后补发。
- `beginInputLossBatch`/`endInputLossBatch` 必须由 core 在一次同步丢弃内成对完成；调用点至少包括 `/esc` 丢弃排队、`/resume` 中断旧 turn、core 主动执行的同步 `agent.cancel()`（见 §3/§13）；core 主动切换会话（`/new`、`/resume`、主 agent 替换）时，必须在 dispose 旧 agent 前用同一 batch 包住一次同步 `agent.cancel()`：已初始化 agent（`ready=true`，core 能拿到 dispose handle 的前提）的 dispose teardown 会以 `keepInbox:false` 清空 inbox；`machine.cancel` 在 teardown 的首个 `await`（`whenIdle`）之前同步执行，因此逐条 `agent/inbox/discarded` 发生在 `dispose()` 调用的同步段内、`agent/disposed` 之前，`resetOutputState` 的 `failAll()` 来不及合并。初始化失败路径（`ready=false`）用 `keepInbox:true`，保留 inbox、不产生 discarded。任何进入 `resetOutputState()` 的路径（reset、attach、dispose、`closeOutput`）都不得发生在 batch 中间。若 core 违反该同步约束，batch 内已删除的条目不保证再发丢弃提示（异常顺序按 UB）。
- 批量只覆盖「一次同步丢弃」；`/esc` 的确认气泡先入发送链，再开始丢弃。

---

## 7. 目标 A 与临时零间隔

### 7.1 原因集合

```text
zero.user        // 输入已登记，等到目标 A 发送（可保留 hasVisible）
zero.turn        // 本次 turn/start 后，等到本 turn 目标 A 发送
zero.interaction // 审批/问卷 active
zero.compaction  // 压缩 active
```

- 同一类原因重复触发只更新自身状态，不增加计数：
  - `inputBegin`：`targetAId = null`，保留 `hasVisible`；
  - `turn/start`：替换整个 `zero.turn = { targetAId: null, open: true }`；
  - 交互：换新 token；
  - 压缩：置 `true`。
- 生效值只由原因集合和 `configuredSec` 决定；`configuredSec` 只由 `/output-interval` 修改。
- 交互开始/结束、压缩开始/结束、`/output-interval` 这类主动的「原因/配置变化」用 `restart()` 处理 FIFO：变为 0 时取消 timer、立即 flush；原因集合仍非空时保持 0；最后一个原因清除后按 `configuredSec` 维护 timer。
- **被动清因**（`settleUser`、`clearEmptyTarget`、`turn/end` 收尾）不单独 `pump()`：正常路径下这些清因发生时生效值为 0、FIFO 已为空；异常/边界情况下由所在边界随后显式 `flush`/`pump`。这是实现不变量，必须在测试中覆盖。

### 7.2 目标选择与清除

```text
adoptTargets(A):
  if (zero.user
      && zero.user.targetAId == null
      && delivery.size === 0
      && zero.user.hasVisible):
    zero.user.targetAId = A.id
  if (zero.turn && zero.turn.targetAId == null):
    zero.turn.targetAId = A.id

clearEmptyTarget(A):
  if (zero.user?.targetAId === A.id):
    zero.user.targetAId = null
    settleUser()
  if (zero.turn?.targetAId === A.id):
    zero.turn.targetAId = null
    if (!zero.turn.open) zero.turn = undefined

clearSentTargets(batch):
  ids = new Set(batch.map(item => item.id))
  if (zero.user?.targetAId != null && ids.has(zero.user.targetAId)):
    zero.user = undefined
  if (zero.turn?.targetAId != null && ids.has(zero.turn.targetAId)):
    zero.turn = undefined
```

- 用户目标必须晚于所有等待输入的可见/移除：`delivery.size === 0`（pending+claimed 都算等待）且至少一条可见（`hasVisible`）。
- 新输入把用户目标指针置空；旧 A 稍后 flush 不匹配，不清新原因。
- `turn/start` 替换 turn 原因；旧 A 不匹配新 turn 指针，不消耗新 turn 目标；若旧 A 仍匹配用户指针，仍清用户原因。
- 空 A 关闭：只清匹配的指针；用户原因按 `settleUser` 继续等下一 A；turn 原因在同 turn 内等下一 A，`open === false`（turn/end 之后）则直接结束。
- flush 清因发生在 `enqueue` 之后；清因只按 id 匹配，不读 A/B/C 的其它字段。
- idle/reset/切换/close 强制清全部原因、指针、交互 token、压缩标志。

### 7.3 原因结束汇总

| 原因 | 正常结束 | 边界结束 |
|---|---|---|
| `user` | 目标 A 所在 flush 进入发送链 | 输入在可见前失败/丢弃/claimed 未可见：删除条目后 `settleUser()`；`turn/end`：`hasVisible = false` 后 `settleUser()`；`running → idle`、reset/切换/close 强制清 |
| `turn` | 目标 A 所在 flush 进入发送链 | `turn/end` 且 `targetAId == null`：清；`targetAId != null`：`open = false`，等发送/变空；idle/reset 强制清 |
| `interaction` | `onInteractionEnd(token)` | idle/reset/切换/close 强制清（旧 token 失效） |
| `compaction` | `compaction/end`（仅 active） | 下一条 `turn/start` 兜底清；idle/reset 强制清 |

- 用户原因在 `turn/end` 后不再为已可见输入选新目标；pending 稍后可见可重新置 `hasVisible` 并参与后续目标选择。
- `turn/end` 时目标 A 已产生但未发送：不结束；之后 flush 命中即结束，或空 A 关闭时结束。
- 配置值本来就是 0 时，临时零间隔没有额外效果；仍按目标规则清因。

---

## 8. 完整块与统一 finalize

公共规则：A/B 有工具窗口（`toolSettleDelayMs`），只有 A 能成为目标 A；C/E/N/K 创建即完整块；块关闭/入 FIFO 后不再修改。问卷工具（`ask_user_question`）的 call/result 不渲染为工具卡、不创建 A 工具段/B/C、不参与目标 A 和异常 B；问卷提示按 [审批与问卷](../requirements/interactions.md) 实时输出。

### 8.1 统一出口

```text
finalize(block) -> FifoItem | null:
  text = render(block, renderer.prefsSnapshot())
  if (!text.trim()):
    if (block.kind === 'assistant') clearEmptyTarget(block)
    return null
  return { id: block.id, text, metrics: copy(block.metrics) }

close(block) -> FifoItem | null:
  if (block.closed) return null
  block.closed = true
  cancel(block.timer)
  remove(openBlocks, block)
  return finalize(block)

pushItem(item):
  if (item == null) return
  fifo.push(item)
  pump()

emit(block):
  pushItem(finalize(block))          // C/E/N/K 等创建即完整块

emitClose(block):
  pushItem(close(block))             // A/B 关闭

drainOpenBlocks():
  for (block of [...openBlocks]):    // 快照；close 会从 openBlocks 删除
    item = close(block)
    if (item != null) fifo.push(item)
  // 不在块之间 pump；由调用边界统一 pump/flush，保证边界一次关闭多个块时只发一个气泡

warnIfOpenB():
  if (openBlocks.some(block => block.kind === 'tool')):
    logger.warn('tool block still open at boundary')
```

- **`finalize` 是所有块进入 FIFO 的唯一出口**：A/B 的关闭、C/E/N/K 的创建都必须调用它；不存在绕过 `render` 直接入队的分支。
- `finalize` 负责：显示过滤（`/show-*`、截断、空摘要等）、空块丢弃、空 A 清目标、指标快照复制。`pushItem` 只负责入队和 `pump`，不再重复判空。
- `close` 只用于 A/B：标记关闭、取消 timer、移出 `openBlocks`，再 `finalize`。`closed` 标志使迟到 timer callback no-op。
- `drainOpenBlocks` 只把关闭块放入 FIFO，不自动 flush；由所在边界统一 `pump`/`flush`，从而保留“边界多个块合并为一次 flush”。
- `render` 是纯函数，输入块和当前显示偏好快照；状态机不理解偏好内容，只依据“render 是否为空”丢弃块。

### 8.2 渲染器合同

```text
Prefs = {
  showTools:        { pattern, maxArgLines },
  showToolsResult:  { pattern, maxResultLines },
  showThinking:     { enabled, maxLines },
  showCompact:      boolean,
  showSubagentResult: boolean,
  argsLineWidth:    number,
  toolResultsLineWidth: number,
  textResultsLineWidth: number,
  separator:        string,
  markdown:         boolean,
}
```

- `renderer.prefsSnapshot() -> Prefs` 是 core 注入的只读快照接口，返回当前窗口的显示偏好；`finalize` 在同步回调里取一次。状态机不读 `/show-*` 配置。
- `render(block, prefs) -> string`：覆盖 A/B/C/E/N/K 的文本、`/show-*` 过滤、行数/宽度截断、bash 状态行与 stdout/stderr 拆分、read/write/edit 信封与 `meta.diffs`、文件名/错误拼装、plain/markdown 形状；具体文案/截断规则见 [工具与渲染](../requirements/tools-and-rendering.md)，本文不复制。
- `render` 不改块、不读状态机、不产生副作用；同一 `(block, prefs)` 必须得到同一文本。
- `/show-*` 只影响 render，不改变块创建、窗口、目标归属或非空块的 FIFO 顺序；块已经进入 FIFO 后不再重渲染。
- 工具调用/结果过滤顺序：先 `/show-tools` 判断 call；call 不可见时整个 `call + result` 段不渲染。call 可见时再用 `/show-tools-result` 判断 result：A/B 结果被过滤时只渲染调用头；C 没有调用头，call 或 result 任一不可见时直接为空。
- 工具专用格式只经 `render.mjs` 的 `toolCall` / `resultSection` 两个 dispatch 点扩展。当前 generic 已能显示 grep/glob 等纯文本工具（参数压一行、结果按行数/宽度预算），不要提前为它们加专用格式；当 3+ 个工具需要不同的 call/result 形状时，再引入纯数据表（name → call/result 函数），不引入 presenter 类或插件系统。C 没有 args，需要 args 才能格式化的结果只能用于 A/B。
- 渲染需要的字段：
  - A：`reasoningText`、`thinkingMs`、`text`、`segments`（`callId/name/argsRaw/result`）。
  - B：`name`、`argsRaw`、`result?`。
  - C：`name`、`result`。
  - E：`reasoningText`、`text`。
  - N：`source`、`text`。
  - K：`phase`、`summaryText?`。
- 空文本 = 空块；`finalize` 用 `trim()` 判断。空 A 才会清目标。
- requirements 已明确多 text block 的正文用 `\n` 连接（与多 reasoning block 的换行一致）；不得为了“贴近另一种渲染器”擅自改变用户可见格式。
- `footer(status, ctx, metrics)` 是独立纯函数；格式见 [状态与底栏](../requirements/status-footer.md)。

### 8.3 A：assistant/message

```text
on assistant/message:
  records = expandAssistantStream(event.data.stream)
  if (event.data.interrupted === true):
    m = metrics.latestSnapshot()       // 中止 step 不更新指标；A 仍展示
  else:
    recordFirstStream(records)
    m = messageMetrics(event, records)
  A = makeAssistant(event, records, m)
  failClaimed()
  settleUser()
  adoptTargets(A)
  openBlocks.push(A)

  if (toolSettleDelayMs === 0):
    emitClose(A)
  else:
    A.deadline = Date.now() + toolSettleDelayMs
    A.timer = setTimeout(() => emitClose(A), toolSettleDelayMs)
```

```text
makeAssistant(event, records, blockMetrics):
  content = event.data.message.content
  reasoningText = joinText(content, 'reasoning')
  text = joinText(content, 'text')
  thinkingMs = computeThinkingMs(records, event.time)
  return { id, kind: 'assistant', turn: event.data.turn, step: event.data.step,
           reasoningText, thinkingMs, text,
           segments: [], metrics: blockMetrics, deadline: 0, timer: undefined, closed: false }

joinText(content, wantedType):
  return join('\n', content 中 block.type === wantedType 的文本块)
```

- 内容取 `assistant/message` 的 reasoning/text；同一 message 多 reasoning 块用换行连接为一个思考段 + 一个时长，多 text 块按顺序用换行合并为正文；展示顺序为思考、正文、吸收的工具段（按 call 顺序）。
- A 创建时启动工具窗口，即使没有 tool-call 也启动；窗口判定用处理时 `Date.now()`，接受事件循环延迟。
- A 在以下任一情况关闭：`running → idle`、下一个 `step/start`、下一个 `turn/start`、窗口超时；`turn/end` 不提前关闭。
- `toolSettleDelayMs = 0` 必须**同步关闭** A（不能用 0ms timer）：随后同 step 的 `tool/call` 才能看到「没有开放 A」而创建 B；A 也不等待。
- 空 A（`finalize` render 后 trim 为空）不入 FIFO，关闭时 `clearEmptyTarget(A)`；是否发生过吸收不影响空判定。
- A 的 metrics 在 `assistant/message` 到达（创建 A）时确定：成功消息计算 step 指标；`interrupted: true` 取 `latestSnapshot()`（不更新 `latest`/`lastUsage`）；`close`/`finalize` 只复制。
- A 的 `turn/step` 只用于吸收判断；`A.deadline` 只用于窗口判断。

### 8.4 tool/call：吸收进 A 或创建 B

```text
on tool/call:
  call = event.data
  if (call.name === 'ask_user_question'):
    calls.set(call.callId, null)
    return

  A = openBlocks.find(block => block.kind === 'assistant')
  if (A
      && call.turn === A.turn
      && call.step === A.step
      && Date.now() < A.deadline):
    segment = { callId: call.callId, name: call.name, argsRaw: call.arguments }
    A.segments.push(segment)
    calls.set(call.callId, { name: call.name, ownerId: A.id })
  else:
    if (A):
      if (Date.now() < A.deadline):
        logger.warn('tool/call outside A turn/step window')
      emitClose(A)
    B = makeTool(call)
    calls.set(call.callId, { name: call.name, ownerId: B.id })
    openBlocks.push(B)
    if (toolSettleDelayMs === 0):
      emitClose(B)
    else:
      B.deadline = Date.now() + toolSettleDelayMs
      B.timer = setTimeout(() => emitClose(B), toolSettleDelayMs)
```

```text
makeTool(call):
  return { id, kind: 'tool', name: call.name,
           argsRaw: call.arguments, result: undefined,
           metrics: metrics.latestSnapshot(),
           deadline: 0, timer: undefined, closed: false }
```

- 吸收条件只用 `tool/call` 自身的 turn/step + A 的 deadline，不依赖 timer 回调。
- `tool/call` 到达时 A 仍开放：A 窗口已过则按 §8.3 正常窗口关闭；仅当 call 的 turn/step 与 A 不一致（窗口未过）时，才视为异常 fallback 先关闭 A 以保证 FIFO 顺序。正常路径下 A 只按 §8.3 的边界/窗口关闭。
- 多个 B 可以同时开放，每个独立；正常路径下关闭/FIFO 顺序等于创建顺序（结果按模型顺序提交、deadline 随创建时间单调）。
- B 创建时取 `latestSnapshot()` 作为 metrics，之后回填结果不重算。
- `step/start` / `turn/start` 时仍有开放 B 属异常：warning，按创建顺序关闭。
- 问卷 call 不创建 B、不关闭 A、不参与窗口；A 仍可因正文/其它工具成为目标。

### 8.5 tool/result 与 C

```text
on tool/result:
  callId = event.data.message.source?.callId
  if (!callId):
    logger.warn('orphan tool/result: missing callId')
    return

  rec = calls.get(callId)
  calls.delete(callId)
  if (rec === undefined):
    logger.warn('orphan tool/result', { callId })
    return
  if (rec === null):
    return                                  // 问卷：静默

  result = makeToolResult(event.data)
  block = openBlocks.find(block => block.id === rec.ownerId)
  if (!block):
    emit(makeResult(rec, result))
    return

  if (block.kind === 'assistant'):
    if (Date.now() >= block.deadline):
      emitClose(block)
      emit(makeResult(rec, result))
      return
    segment = block.segments.find(s => s.callId === callId)
    if (!segment):
      logger.warn('tool result without segment', { callId })
      emit(makeResult(rec, result))
      return
    segment.result = result
    return

  // B
  if (Date.now() < block.deadline):
    block.result = result
    emitClose(block)
  else:
    emitClose(block)
    emit(makeResult(rec, result))
```

```text
makeToolResult(data):
  return {
    text: joinText(data.message.content, 'text'),
    isError: data.error != null || data.message.isError === true,
    error: data.error ? { name, code, reason } : undefined,
    meta: data.meta,
  }

makeResult(rec, result):
  return { id, kind: 'result', name: rec.name, result, metrics: metrics.latestSnapshot() }
```

- C = 「有 call 记录，但没有可接收的开放 A/B」的结果：包括 A/B 已关闭、窗口已过期、owner 已不在 `openBlocks`。C 只在 `turn/end` 前产生；`turn/end` 后到达的 result 按孤立 result 处理。
- 晚到结果按窗口判定，而不是「块是否刚好还开着」：窗口已过就按 C，A/B 只带调用信息关闭。
- A 的 result 在窗口内按 callId 回填，但**不关闭 A**；A 等到边界/窗口。找不到 segment 是异常（正常不会发生），只告警并按 C 发送，不提前关闭 A。
- B 的 result 在窗口内回填并立即关闭；窗口已过则先关闭 B（只带调用信息），再发 C。
- 查不到记录的孤立 result（含恢复路径补的 synthetic result）只告警，不建 C，不影响 A 窗口/目标。
- 问卷结果命中 `null` 哨兵时静默返回，不建 C、不告警。
- 结果文本 trim 为空：按工具渲染规则输出 `(no output)`（write/edit 先看宿主句/diff；B=0 不显示占位）；bash 先剥离末尾状态行；错误按错误规则。C 的可见性先过 `/show-tools` 再过 `/show-tools-result`，由 renderer 处理。
- C 的指标取创建时 `latestSnapshot()`。
- `calls` 在 `turn/end`、idle、reset/close 清理。正常路径下所有 `tool/result` 都早于 `turn/end`（DSH 工具 batch 在 step 结束前 settle），因此清理后到达的结果是孤立 result，不会作为 C 排到 idle 标记之后；窗口过期产生的正常 C 发生在 `turn/end` 之前，不受清理影响。`turn/end` 之后到达的迟到 result 按孤立 result 告警；idle 再清一次是防御缺少 `turn/end` 的异常路径，正常路径无差异。

### 8.6 E：assistant/attempt

```text
on assistant/attempt:
  records = expandAssistantStream(event.data.stream)
  recordFirstStream(records)
  emit(makeAttempt(records))

makeAttempt(records):
  reasoningGroups = []   // 按 chunk.index 首次出现顺序分组
  textGroups = []
  for r in records:
    if (r.chunk.type === 'reasoning-delta') append to reasoningGroups[r.chunk.index]
    if (r.chunk.type === 'text-delta')      append to textGroups[r.chunk.index]
  reasoningText = joinNonEmpty(reasoningGroups, '\n')
  text          = joinNonEmpty(textGroups, '\n')
  return { id, kind: 'attempt', reasoningText, text,
           metrics: metrics.latestSnapshot() }
```

- E 的 reasoning/text 只来自 attempt 的 `stream`；工具调用 delta 不进入 E。
- 同一 attempt 内多个 reasoning/text block（不同 `chunk.index`）各自成组；组内原始顺序、组间用 `\n`，与 A 的多 block 连接一致。
- 无 timer、不进入 `openBlocks`、不吸收工具、不参与目标。
- 空 E 由 `finalize` 丢弃（render trim 为空）；作为普通完整块参与 idle 聚合。
- 生效 0 下立即 flush；>0 下进入 FIFO，可能被聚合。E 没有特殊 idle 规则。

### 8.7 N：异步通知块

```text
on user/message:
  source = event.data.source?.kind
  if (source === 'user'):
    visible(event.data.id)
    return
  if (source === 'compact-checkpoint'):
    return
  if (!N_SOURCES.has(source)):
    return
  emit(makeAsync(event.data, source))

makeAsync(message, source):
  return { id, kind: 'async', source,
           text: joinText(message.content, 'text'),
           metrics: metrics.latestSnapshot() }
```

- `user/message` 的 `event.data` 就是 `UserMessage` 本身（不是 `{ message }` 包装）；`source`、`id`、`content` 直接取自 `event.data`。`user` source 走 `visible()`，异步白名单 source 走 N。

- `N_SOURCES` 见 §14.1。N 只从 `user/message` 渲染，不重复 `agent/inbox/spliced.inserted`。
- `subagent-settled` **总是构造**，是否显示由 renderer 的 `/show-subagent-result` 决定；隐藏 N 不进入 FIFO、不影响自动标记。
- N 不改变原因/目标，不参与目标 A；footer 随 flush 生成，指标取创建时快照。
- N 在 `step/start` 之后入 FIFO；`openBlocks` 已空，所以排在更早的完整块之后。
- N 可以出现在 D 之后（新 run）；idle 前产生的 N 不会排到 idle 标记之后（同步 push + idle 先 drain）。

### 8.8 K：压缩开始块与压缩摘要块

处理入口在 §11.2；本节只定义块构造。

```text
makeCompactStart():
  return { id, kind: 'compact', phase: 'start',
           metrics: metrics.latestSnapshot() }

makeCompactSummary(blocks):
  return { id, kind: 'compact', phase: 'summary',
           summaryText: joinText(blocks, 'text'),
           metrics: metrics.latestSnapshot() }
```

- K_start **总是构造且 renderer 总是返回非空**；正常 active 压缩的 K_summary 总是构造，renderer 在 `/show-compact` 为 on 且 `summaryText` trim 非空时返回文本，否则返回空、由 `finalize` 丢弃。
- K_summary 隐藏不结束压缩零间隔，也不改变 `zero.compaction`；恢复只由 `compaction/end`（或 turn/start/idle/reset 兜底）负责。
- K_summary 从 `compaction/summary.summary` 渲染；随后的 `compact-checkpoint` 不重复显示。
- K_start/K_summary 不创建 timer、不进入 `openBlocks`、不吸收工具、不参与目标 A、不改变零间隔原因。
- `compaction/prune` / `job/settled` 不产生块。
- `compaction/start.turn = null`（idle 手动压缩）没有 turn 目标；K 的 footer 取当前 status（通常 idle），但不是 idle 标记、不发 D。

### 8.9 隐藏块与构造不变式

- 每个由已接受事件产生的 A/B/C/E/N/K 候选块都必须先构造、再 `finalize`；隐藏是 renderer 返回空文本的结果，不存在状态机里的“是否显示”分支。
- 空块丢弃只发生在 `finalize`；隐藏块不会 `pump`、不会 flush、不会影响已排队块顺序。
- 空 A 清目标也只发生在 `finalize`；B 空不参与目标。
- B 被过滤为空时仍按块类型参与 `hadB` 判断（idle 异常路径），与它是否可见无关。
- K_start 的非空是 renderer 的无条件结果，不受 `/show-*` 影响。

---

## 9. OutputFifo 与 flush

`pushItem` 的唯一定义在 §8.1；本节只定义 `pump`/`restart`/`flush` 和 timer。

```text
pump():
  if (effectiveSec() === 0):
    cancelFlushTimer()
    if (fifo.length > 0) flush()
  else if (fifo.length > 0):
    ensureFlushTimer(effectiveSec())

restart():
  cancelFlushTimer()
  pump()

flush(footerStatus = status):
  cancelFlushTimer()
  if (fifo.length === 0) return false
  batch = fifo.splice(0)
  // running footer 不再取消任何唤醒标记
  prefs = prefsSnapshot()
  enqueue(joinSections(batch.map(item => item.text), prefs)
          + footerSeparator(prefs)
          + footer(footerStatus, metrics.currentCtx(), batch[batch.length - 1].metrics))
  clearSentTargets(batch)
  return true

ensureFlushTimer(sec):
  if (flushTimer != null) return
  const t = setTimeout(() => {
    if (flushTimer !== t) return        // 已取消/已替换
    flushTimer = undefined
    flush(status)                       // 取触发时当前 status
  }, sec * 1000)
  flushTimer = t

cancelFlushTimer():
  if (flushTimer != null) clearTimeout(flushTimer)
  flushTimer = undefined
```

- 只有三种 flush：生效 0 的立即 flush、生效 >0 的 interval timer、idle 特殊 flush；`flush('running')` 只是 idle 特殊 flush、`step/start` 边界 flush 与 `turn/start` 的 footer 状态，不是新类型。
- 一次 flush 只入队一条逻辑消息；块之间按 `joinSections` 拼接（plain `\n<separator>\n`，空 separator 为 `\n\n`；markdown `\n\n---\n\n`）；正文与 footer 之间 plain 一个 `\n`、markdown 空行（`footerSeparator`）。footer 在 flush 时生成一次，`tps/ttft` 取 batch 最后一项的 metrics，ctx 取 flush 时当前值、status 取传入的 `footerStatus`（idle 异常开放 B 时为 `running`）。
- 生效 0：每个完整块关闭后立即 flush；边界一次关闭多个块时由调用点先 drain 再 `pump`，合并为一个气泡、一个 footer。
- 生效 >0：FIFO 非空且无 timer 时启动一次性 timer；已有 timer 不因新块重置。到点 flush 当前 FIFO；之后再有新块重新启动 timer。
- `pushItem` 只加块；原因/配置变化用 `restart()`。
- 空 flush 返回 false：不产生 footer、不清目标；只取消可能残留的 flush timer。
- `flush('running')` 的可见 running footer 不清除任何唤醒状态；`runAnchor` 只在 idle/reset/close 清空（见 §6.3）。空 flush 不清目标。
- 清因发生在 `enqueue` 之后；目标以「进入发送链」为准，不等 backend 结果。
- 清因后 FIFO 已空，不启动 interval timer；恢复 `configuredSec` 不改变已经入队的气泡。
- 发送失败补偿气泡是发送链的独立发送，不计入本次 flush。

---

## 10. 边界处理

### 10.1 step/start

```text
on step/start:
  warnIfOpenB()
  drainOpenBlocks()
  if (effectiveSec() === 0) flush('running')
  else pump()
  metrics.beginStep(event.time ?? Date.now())
```

- 生效 0 时在这里立即 flush 边界块，footer 固定为 `running`；生效 >0 时只入 FIFO/确保 timer，允许跨 step 聚合。
- `metrics.beginStep` 在 drain 之后：上一 A 的指标已在创建时结算，不能误用新 step 的 t0。
- `drainOpenBlocks` 不 pump；这里统一 flush/pump 保证边界一次关闭多个块时只发一个气泡。

### 10.2 turn/start

```text
on turn/start:
  zero.compaction = false                 // 缺失 compaction/end 的兜底
  zero.turn = { targetAId: null, open: true }
  warnIfOpenB()
  drainOpenBlocks()
  flush('running')
```

- 每个主 agent 的 `turn/start` 替换 `zero.turn`，不触碰 `zero.user`；两者独立叠加。
- 激活 flush 立即发送上一 turn 未发送的输出，footer 固定 `running`；空 FIFO 时 no-op（并取消旧 timer）。
- 上一 turn 的 A 若仍匹配用户目标指针，仍清用户原因；它不匹配新 turn 指针，不消耗本次 turn 目标。
- 本 turn 第一条非空 A 是新目标；空目标在同 turn 内只清指针，等下一 A。
- `zero.compaction = false` 与 `zero.turn` 赋值之间不调用 `pump`，不会产生瞬时生效值变化。

### 10.3 turn/end

```text
on turn/end:
  reportErrorOnce(event.data.turn, event.data.reason)

  if (event.data.reason.kind === 'blocked' && hasPendingDelivery()):
    enqueue(BLOCKED_TEXT)

  failClaimed()

  if (zero.user):
    zero.user.hasVisible = false
    settleUser()

  if (zero.turn):
    if (zero.turn.targetAId == null) zero.turn = undefined
    else zero.turn.open = false

  calls.clear()
```

- 不 flush、不关闭 A、不提前发正文；后续由 `turn/start`（drain+flush）或 idle（折 footer）处理。
- `failClaimed()` 只删 claimed 未可见，发一条 `LOST_TEXT`；pending 保留到后续 turn/唤醒。
- `hasVisible = false` 后不再为旧可见输入选目标；pending 稍后可见时可以重新置 true。
- `blocked` 提示条件必须是「存在 `!claimed` 的条目」；提示不清 pending、不改原因/目标；claimed 的 `LOST_TEXT` 由 `failClaimed()` 另发。
- 错误去重：`agent/error` 与 `turn/end` 的 `error` 共用同一 turn 高水位；先到先发，后到忽略；`aborted`、`max-tokens`、`blocked` 不发 `[错误]` 气泡。
- `calls.clear()` 放在 turn/end：DSH 工具 batch 保证一个 turn 的所有 `tool/result` 都在 `step/end`/`turn/end` 之前提交，因此不会误丢本 turn 结果；之后到达的旧结果成为孤立 result，不会作为 C 排到 idle 之后。
- idle 也清 `calls`：正常路径上 turn/end 已清空；这是缺少 turn/end 异常路径的简单防御，避免 idle 后产生 C。

### 10.4 idle

```text
on running -> idle:
  if (status === 'idle') return
  status = 'idle'
  runAnchor = null

  zero.user = undefined
  zero.turn = undefined
  zero.interaction = undefined
  zero.compaction = false

  for (rec of delivery.values()): rec.steer = false
  failClaimed()

  hadB = openBlocks.some(block => block.kind === 'tool')
  if (hadB) logger.warn('tool block still open at idle')
  drainOpenBlocks()
  calls.clear()

  if (hadB):
    flush('running')                      // 空 FIFO 时 no-op
    enqueue(IDLE_TEXT)
  else if (!flush('idle')):
    enqueue(IDLE_TEXT)
```

- `runAnchor` 在 idle 时清空，idle 标记关闭计数格。
- 强制恢复不等待目标 A 是否已发送；idle flush 含目标 A 也不恢复原因（原因已清）。
- pending 跨 idle 保留；claimed 未可见由 `failClaimed()` 发 `LOST_TEXT` 并删除。下一 run 首次 `preStep` 会 claim 全部 `next-step` 和一条 `next-turn`，`user/message` 在该 step 的 `assistant/message` 之前写入；因此跨 idle 的 pending 总在消费 turn 的首条 A 之前可见，由新 run 的 `turn/start` 原因覆盖，不需要在 idle 后重建 user 原因。
- 无开放 B 且 idle flush 非空时，该聚合气泡就是本 run 的 idle 标记；hadB 或空 FIFO 时 D 是 idle 标记。手动压缩 K 的 idle footer 不是 idle 标记。
- `hadB` 按块类型判断，与 B 是否可见无关；drain 后无可见块时 running flush 是 no-op，仍发 D。
- `hadB` 只看 `openBlocks`，不按 deadline 重新判断；deadline 已过但 timer 回调未执行的 B 仍按异常 B 处理（running footer + D），不改判为正常 idle 关闭，避免这个 deadline 已过但未关闭的异常 B 被折进 idle 聚合；正常聚合里已关闭的 B 仍可按 status-footer §3.2 取 idle footer。
- 工具窗口与 idle 的竞争：timer 先到则块已入 FIFO；idle 先到则 drain；两种都只产生一个 idle 标记。
- 手动压缩不经过本节；K 的 idle footer 不是 idle 标记，不发 D。
- idle 清 `calls`：正常 `tool/result` 早于 `turn/end`，turn/end 已经清过；正常窗口过期产生的 C 也发生在 turn/end 之前。若异常开放 A/B 跨到 idle 且缺少 turn/end，idle 清 `calls` 可避免迟到结果在 idle 后成为 C；这是简单防御，不额外恢复旧结果。

---

## 11. 交互、压缩与输出间隔

### 11.1 审批/问卷

```text
onInteractionStart():
  token = {}
  zero.interaction = token
  restart()
  return token

isInteractionActive(token):
  return zero.interaction === token

onInteractionEnd(token):
  if (zero.interaction !== token) return false
  zero.interaction = undefined
  restart()
  return true
```

- 只在审批/用户提问真正需要用户输入时开始；自动允许不进入。
- 同一时间只允许一个 active interaction；旧 token 的 end 返回 false，重复 end 幂等。
- 提示、重发题目、指导气泡都走 `sendRealtime` 并 await；await 后先 `isInteractionActive(token)`：
  - 已失效：忽略晚到结果，不 fail-closed；
  - 仍 active 且 false/throw/closed：`onInteractionEnd(token)` 并按 fail-closed 结束（审批 `cancelled`；问卷整批 reject `ASK_CANCELLED`，signal/reset 用 `ASK_ABORTED`；不得用 `selected:[]` 伪造用户跳过）；这是发送通道失败（UB），用户可能看到发送链的通用 `[发送失败]`；fail-closed 动作仍执行，但 UB 后不保证后续可见文案/顺序；
  - 仍 active 且成功：进入答案等待；指导气泡成功不改变页码/答案。
- 回答、取消、fail-closed 结束交互后只清 interaction 原因并 `restart()`；若还有其它零间隔原因，继续保持 0；否则恢复 `configuredSec` 并维护 timer。若 end 触发的 flush 命中目标 A，按 §7.2 清因，后续输出使用最终生效值。
- 回答本身不触发用户输入原因，不调用 `inputBegin`。
- idle/reset/close 清 token，旧 end 返回 false。

### 11.2 压缩

```text
on compaction/start:
  zero.compaction = true
  restart()                 // 先 flush 旧 FIFO，避免 K_start 混入旧聚合
  emit(makeCompactStart())

on compaction/summary:
  if (!zero.compaction) return            // 迟到/无 active 的摘要忽略
  emit(makeCompactSummary(event.data.summary))   // 不结束压缩零间隔

on compaction/end:
  if (!zero.compaction) return
  zero.compaction = false
  restart()
```

- K_start 总是产生；K_summary 是否可见由 renderer 的 `/show-compact` + 摘要非空决定；两者都不结束压缩零间隔。
- `compaction/end` 是正常完成、失败、`/esc` 取消的统一恢复点；无 active 的迟到 end 忽略，不改变生效值、不影响已在等待的 flush。
- 无 active 的迟到 summary 同样忽略，避免旧 run 的 K 排到 idle 标记之后。
- `compaction/start` 不强制关闭仍在工具窗口里的 A/B；K_start 可能先于它们出现，这是工具窗口 + 生效 0 的自然结果。
- 压缩期间不设置目标 A；手动 `/compact` 可在 idle 运行：没有 turn 原因，K 块按普通完整块 flush，footer 取当前 status（通常 idle），但不是 idle 标记、不发 D。
- 缺失 end 的兜底：下一条 `turn/start`、`running → idle`、reset/close；idle 手动压缩没有 `running → idle`，靠 `turn/start`/reset。
- `compaction/prune` 是 log-only，不产生 K，也不进入压缩期间临时零间隔。

### 11.3 `/output-interval`

```text
setOutputInterval(sec):
  configuredSec = sec
  restart()
```

- `sec` 由 core 校验为 0..86400（24H）；配置越界在加载时失败，命令越界按参数错误。状态机假定传入值合法。
- 只改配置值，**不清除**任何原因、锚点或目标；设置后按当前生效 interval 处理 FIFO：
  - 生效 0：取消 timer、flush 当前 FIFO（flush 若命中目标 A，仍按 §7.2 清对应原因）；不强制关闭窗口中的 A/B；
  - 生效 >0：取消旧 timer，不立即 flush；FIFO 非空时按新值启动 timer。
- 即使 `sec` 与当前 `configuredSec` 相同，也不短路，仍按上面的 `restart()` 处理；生效 >0 且 FIFO 非空时按完整间隔重新计时。
- 命令回复走实时旁路，在 `setOutputInterval` 之后入队；如果设置导致 FIFO 被立即 flush，回复排在已 flush 正文之后。
- 只影响当前窗口，不持久化。

---

## 12. 唤醒归因、自动标记与唤醒锚点

### 12.1 归因与自动标记

```text
on idle -> running:
  if (status === 'running') return
  status = 'running'

  // 用户唤醒：翻转发生在 core 普通用户输入投递路径
  // （noteDirectWake 覆盖的 followup/steer）调用栈内，
  // 或翻转时 delivery 中有 pending 的 core 普通消息。
  if (isUserWake()) {
    runAnchor = directUserMessageId ?? firstPendingOrdinaryMessageId
    // 不发用户起始气泡
  } else {
    runAnchor = null
    enqueue(AUTO_WAKE_TEXT)          // '[状态变更] 模型自动唤醒'
  }
```

- **辅助量**：`directUserMessageId` = core 在调用可能唤醒的 `agent.followup`/`agent.steer` 前通过 `noteDirectWake(id)` 写入、status 翻转时消费的当前消息 id；`firstPendingOrdinaryMessageId` = delivery 中按到达顺序最早未 claimed 的 core 普通消息 id；`isUserWake` = 二者任一非空。
- **直接用户唤醒**：core 在 `followup`/`steer` 调用栈内观察到翻转，`noteDirectWake` 槽被消费并记下该 message id；未翻转时 core 用 `clearDirectWake` 清掉，避免误归因给后续自动唤醒。
- **latched / abort re-kick**：翻转发生在 core 栈外；此时取 delivery 中 pending 中按到达顺序最早的一条普通用户消息（next-turn FIFO 首个；登记序 = 到达序）作为 `runAnchor`，不发标记。
- **自动唤醒**：没有 core 用户消息参与；`runAnchor = null`，立即发 `AUTO_WAKE_TEXT`。命令内部/宿主内部唤醒（`/goal`、goal round、`source.kind=user` 内部消息等）不经过 `noteDirectWake`；无 core 台账 pending 时走此分支，有 pending 时按合并唤醒用户优先（下一条）。
- 合并 pending（用户 + 异步）取用户优先：有 core 普通消息 pending 时按用户唤醒处理，自动标记可能漏打；这是文档化限制，不影响用户侧计数状态。
- 未知/未来 source 在没有 core pending 时同自动分支；有 pending 时按合并用户优先。不依赖 `source.kind` 白名单，也不枚举 source。
- 自动标记即时、无条件、每 run 至多一条；不等待、不被可见 footer/N/`[插话]` 成功/`/show-*` 取消，不撤回。没有 timer、没有 arm/cancel。

### 12.2 唤醒锚点与广义成功

```text
on agent/inbox/claimed({ message }):
  rec = delivery.get(message.id)
  if (!rec) return
  rec.claimed = true
  rec.steer = false                        // claim 后不再用插话失败文案
  if (message.id === runAnchor) return     // anchor 不发成功；close = 该 run 的 idle 标记
  enqueue(STEER_OK_TEXT)                   // '[插话] 已进入当前回合'；running-only 状态气泡兼消息终态
```

- 覆盖 steer、压缩/维护 latch 的第 2 条起、parked steer、跨 idle 被新 run 领取的非 anchor 消息。
- `runAnchor` 在 idle/reset/close 清空；同一 run 的后续 turn 仍用同一 anchor。
- anchor 被丢弃/未送达属异常路径；根据需求总原则不保证计数；正常路径 anchor 会被 claim/可见，close 是 idle 标记。
- success 先于 run 的 idle 标记：claim 在 turn 结束前，发送链 FIFO 保序。
- success 同时是 running-only 状态气泡（见 requirements status-flow §1.1），但不是 run 起始标记，不额外开 run 格；它只关闭该消息自己的格。正常路径下 opener 格（anchor +1/自动标记 +1）仍未结，因此回扫 running 与 count>0 一致。
- `STEER_FAIL` 只用于同步 steer 拒绝；`steer` 字段仍保留，用于区分失败文案。
- 没有旧的 timer/eligibility 状态；`RunToken` 仍不需要。

### 12.3 用户侧计数规则（非 core 状态机）

core 不维护用户侧 count；需求文本只要求用户按事件计数：

```text
+1  普通用户消息
+1  [状态变更] 模型自动唤醒
-1  idle 标记（idle footer 聚合气泡或 D）
-1  消息首个终态（[插话] 成功 / [插话] 未送入 /
      [消息] 已丢弃 / [消息] 未送达 /
      普通消息投递前 skill/命令失败的 [错误]）
-1  批量 [消息] 已丢弃/未送达：每个该批未结算普通消息各 -1（一条提示关闭全部；锚点格除外）
count > 0 ⇒ running
count = 0 ⇒ 没有未结算消息/自动标记，按最后一条状态气泡回扫
            （正常单 agent、无切换路径下为 idle；切换/reset 后不保证）
```

- 每条消息在发送时开格；若在成为 anchor 前被丢弃/未送达，该终态关格；成为 anchor 后 close 是 run 的 idle 标记，anchor 的丢弃/未送达属异常、不重复扣。非 anchor 的终态是成功/丢弃/未送达；一条消息只关一次，后到的未送达只是纠正通知。
- `[插话]` 成功是 running-only 状态气泡兼消息终态：关闭该消息自己的格，不额外开 run 格；正常路径 opener 格仍未结，回扫 running 与 count>0 一致。异常/切换路径不保证。
- 停泊/未结算 pending 例外：idle 后仍有 pending 时，idle 标记只结束当前 run；不承诺仅凭气泡/count 推断 running/idle，以 `/status` 或下一次 run 为准；不新增停泊格/补发/额外状态气泡。
- 批量提示（`/esc`、`/resume`、切换、claimed 批量未可见）的一条 `[消息]` 关闭该批全部未结算普通消息（锚点格除外）；`/<skill名>` **投递前**失败的错误也关闭该消息；run 内 skill 失败不在此列，由 run 的 idle 标记关 anchor；核心命令错误不开格，`[错误] 当前回合失败` 是 turn error、绝不作为消息终态。
- 压缩可见期间不开关计数格；K 块不是 idle 标记；压缩结束后按 anchor/claim 归属开关。
- scope = 当前可见窗口；多用户 DM/输出点串的不可见 idle 标记可能造成负计数，按单窗口取舍不保证。
- 这是需求/用户规则，不是输出状态机的状态；状态机只负责发自动标记、维护 `runAnchor`、发广义成功和 idle 标记。

---

## 13. 会话切换、reset 与 close

```text
resetOutputState():
  runAnchor = null

  for (block of [...openBlocks]):
    block.closed = true                     // 已排队 timer callback 只能 no-op
    cancel(block.timer)
  openBlocks = []
  fifo = []
  cancelFlushTimer()

  zero = { compaction: false }              // user/turn/interaction 一并清掉

  failAll()                                 // pending+claimed 合并一条 DISCARD_TEXT
  lossBatch = null

  calls.clear()
  metrics.clear()
  mainAgent = null
  status = 'idle'
  lastErrorTurn = -1
  // configuredSec / SendChain / closed 保留

pin(agent):
  mainAgent = agent
  status = agent.status
  // 不记录自动标记；不清 zero/delivery/metrics

attachMainAgent(agent):
  if (mainAgent != null) resetOutputState()
  pin(agent)

closeOutput():
  if (closed) return
  failAll()                                 // 必须在 closed 置位前，让失败入队
  closed = true
  resetOutputState()                        // 此时 failAll 是 no-op
```

- `resetOutputState` 只用于明确丢弃输出状态；不置 `closed`、不清发送链、不改 `configuredSec`。
- **实际会话切换的顺序（core 合同）**：预检通过且目标不是当前会话后，在同一个同步段内依次执行
  `resetOutputState()` → `beginInputLossBatch()` → 同步 `agent.cancel({ kind: 'user' })` →
  `endInputLossBatch()`；之后再 `await dispose()`、加载目标、`attachMainAgent()`。
  reset 必须早于任何 `await`/dispose/旧 agent 的 `running → idle`：否则旧 idle 会 drain/flush
  旧块并发 D。reset 的 `failAll()` 负责发该批唯一一条 `DISCARD_TEXT`（记录已删，batch 内的
  discarded 都是 no-op）；reset 后 `mainAgent = null`，旧 agent 的迟到事件全部被过滤。
  `/new` 实际切换、`/resume` 实际切换、主 agent 替换都走这个顺序；`/esc` 不 reset。
- 已入发送链/在途的气泡不能撤回；是否等待发送链排空由 core 的切换流程决定，状态机不阻塞、不重排。
- 旧会话的开放块、FIFO、原因、目标、指标全部丢弃；旧 A/B 先标 `closed`，防止已排队 timer 把旧块塞进新 FIFO。
- `failAll()` 自身删除 `delivery` 台账，必须在 `closed` 置位前调用（`closeOutput` 先 `failAll` 再置 `closed`）；`resetOutputState()` 中它与 `openBlocks`/`fifo`/`zero` 的清理顺序无依赖，当前在清 `mainAgent` 之前调用它。在 reset/close、以及 main 非空走 reset 的 attach 路径上，`failAll()` 会把仍留在 `delivery` 台账中的 pending+claimed 合并发一条 `DISCARD_TEXT`；首次 attach（`mainAgent == null`）只 `pin`、不清台账，故不发提示。`/new` 运行中/非法、`/resume` 目标=当前/校验失败不 reset，也不 `failAll`；只有实际切换开始后的 `/new`/`/resume` 和主 agent 替换才进入该路径（当前 main 的 dispose 与 close 同样覆盖）。实际切换开始后加载目标失败不回退，旧交付状态已 reset；adopt 失败不 pin。`failAll()` 不能替代 §6.3 的 batch：core 主动执行的同步 `agent.cancel()`（或等价的 DSH 同步 inbox 清空）产生的逐条 `agent/inbox/discarded` 必须由 core 用 `beginInputLossBatch`/`endInputLossBatch` 包住（`/esc` 排队丢弃、`/resume` 中断旧 turn）；core 主动切换会话时必须在 dispose 旧 agent 前用同一 batch 包住一次同步 `agent.cancel()`，不得依赖 dispose teardown 在 batch 之外清空 inbox（见 §6.3），否则 batch 外每条 discard 都会单独发提示、`failAll` 合并兜底失效。切换前已入发送链的气泡不能撤回，新会话输出排在其后。
- 任何进入 `resetOutputState()` 的路径（reset、attach、dispose、`closeOutput`）都要求 `lossBatch` 已经 end（见 §6.3）；reset 把 `lossBatch` 置 `null` 只是防止旧 batch 在 reset 后补发。
- `pin` 不清 attach 前刚建立的 `zero.user`/`delivery`；首次会话和 `/new` 的下一条输入在 attach 前已 `inputBegin`。但 `agent.steer/followup` 必须在 attach 之后：否则 `turn/start` 等 live 事件在 `mainAgent == null` 时被过滤，输出状态缺失。因此 `/new` 成功路径必须先把旧 main 清掉（dispose/reset），再登记下一条输入；否则 attach 时 `mainAgent != null` 会 reset 掉新输入。
- `/new` 运行中/非法路径不 reset；`/resume` 目标=当前/校验失败不 reset；实际切换开始后加载失败不回退，旧状态已 reset，且不 `pin` 新 agent。只有 adopt 成功才 `attachMainAgent`（main 非空 reset+pin，main 为空只 pin）。
- `agent/created` 不自动 pin；`agent/disposed` 仅当前 main 时 reset；旧 agent 的 disposed 忽略。reset/dispose 双调用幂等（delivery 为空时 `failAll` 是 no-op）。
- `closeOutput` 后不再 send，剩余发送队列 resolve false；失败气泡自身不递归/重试。
- 交互 token 随 `zero` 清除，旧 `onInteractionEnd` 返回 false；core 在 prompt await 后先 active 检查，再决定 fail-closed。

---

## 14. 异步 N、错误与发送链

### 14.1 N 来源与顺序

```text
N_SOURCES = {
  'tool-jobs',
  'subagent-settled',
  'agent-message',
  'team-message',
  'webhook',
  'schedule',
}
```

- `user`：走投递可见性，不显示；
- `compact-checkpoint`：K_summary 已覆盖，避免重复；
- `user-approval`：审批策略提示，不显示；
- `agent-instructions`、`runtime-context`、`time-context`、`skill-catalog` 等内部上下文：忽略；
- `job/settled`：log-only，后台完成看 `tool-jobs`；
- `agent/inbox/spliced.inserted`：不重复发送。

- N 是普通完整块：不设目标、不改变零间隔原因、footer 在 flush 时生成；指标取创建时快照。
- N 的标签、20 行截断、`/show-subagent-result` 规则由 renderer 按 [工具与渲染](../requirements/tools-and-rendering.md) 处理；本设计只提供 `source`/`text`。
- N 在 `step/start` 之后入 FIFO；可见 running footer 与 N 都不影响 `runAnchor` 与自动标记。
- N 可以出现在 D 之后（属于新 run）；idle 前产生的 N 不会排到 idle 标记之后（同步 push + idle 先 drain）。
- 不扩展来源、不做 `tool-jobs`/`subagent-settled` 去重；`job/settled`、splice 不触发 N。

### 14.2 错误

```text
reportErrorOnce(turn, reason):
  if (reason.kind !== 'error') return
  if (turn > lastErrorTurn):
    enqueue(ERROR_TEXT)
    lastErrorTurn = turn

on agent/error:
  if (agent !== mainAgent) return
  reportErrorOnce(data.turn, { kind: 'error' })
```

- `agent/error` 与 `turn/end` 的 `error` 共用本函数；先到先发，后到/旧 turn 忽略。
- `agent/error` 立即发送、不缓存；`turn/end` 只有 `error` 会补发，且只作为没有观察到 `agent/error` 时的兜底；`aborted`、`max-tokens`、`blocked` 不额外发 `[错误]` 气泡。
- `blocked` 且仍有 pending 投递时，`turn/end` 另发 `BLOCKED_TEXT`；不清 pending。
- `lastErrorTurn` 记录已处理的最大 turn；reset/切换清为 -1。
- 这里发的是预期 turn error，不是 UB。只有发送通道失败、未捕获异常、不变量破坏才进入 UB；本设计在 UB 后不再承诺后续顺序/状态/恢复。

### 14.3 发送链

```text
SendChain = { queue: { text, resolve, failure? }[], pumping: boolean }

enqueue(text):
  if (closed):
    logger.warn('enqueue after close')
    return Promise.resolve(false)
  return new Promise(resolve => {
    queue.push({ text, resolve })
    if (!pumping) void pump()
  })

async pump():
  pumping = true
  while (queue.length > 0):
    if (closed):
      for (item of queue) item.resolve(false)
      queue.length = 0
      break
    item = queue.shift()
    ok = false
    try { ok = await imi_backend_send(item.text) }
    catch (error) { logger.warn('send threw', { error }) }
    item.resolve(ok)
    if (!ok):
      logger.warn('send failed')
      if (!item.failure):
        queue.unshift({ text: FAIL_TEXT, resolve: () => {}, failure: true })
  pumping = false
```

- 所有输出走同一发送链；单消费者串行调用 `send`，调用顺序 = 气泡顺序；不重试/不重放/不依赖完成顺序。
- `enqueue` 返回本条逻辑消息最终结果；交互提示/指导气泡必须 await，其它输出忽略返回值。
- 失败补偿气泡插到队首（失败消息之后的下一条发送）；自身失败只记日志，不递归。
- `closeOutput` 后不再 send，队列 resolve false；`resetOutputState` 不清发送链。
- 实时旁路（命令、审批/问卷提示与指导、`[插话]` 成功、`/esc` 确认、`[消息]` 丢弃/未送达/可能未送达、错误、`[发送失败]`、D、自动标记）一律 `enqueue`：不进 FIFO、不带 footer、不 flush 待聚合 FIFO、不改变原因/目标。例外只有 `/output-interval`（§11.3）和审批/问答开始/结束（§11.1）对 FIFO 的处理。

---

## 15. 不变量

1. **块只读与单 finalize**：已关闭/入 FIFO 的块不再修改；A/B 关闭、C/E/N/K 创建都只经 `finalize` 进入 FIFO；fallback 不存在第二条入队路径。
2. **A/B/C 归属与问卷**：B 的 result 按 `rec.ownerId` 找块；A 内工具段按 call 顺序；A 吸收条件用 call 自身 turn/step + 处理时 `Date.now()`；窗口过期/owner 已关闭走 C；孤立 result 只告警；问卷 call/result 不建 A 段/B/C，`calls` 用 `null` 哨兵。
3. **单目标指针**：只有 A 能成为目标；目标只按块 id 匹配；没有 generation / RunToken / `targetGenerations` / `steerRun`。
4. **用户目标时序**：目标 A 必须晚于所有等待输入可见/移除（`delivery.size === 0`）且至少一条可见；新输入只清用户指针；旧 A 晚发/变空不影响新原因。
5. **turn 目标时序**：`turn/start` 替换 turn 原因并在激活 flush 中先发旧输出；旧 A 不消耗新 turn 目标；`turn/end` 时未发送目标置 `open=false`，等发送/变空。
6. **空目标、idle 与 N**：空 A 只清匹配指针；同 turn 内等下一 A，turn/end 后（`open=false`）结束；idle 先强制清全部原因再 drain/flush；正常发送成功时每个 run 恰好一个 idle 标记（idle footer 或 D）；N 同步入 FIFO，idle 先 drain 再 flush/D，N 在 idle 标记之前或 idle 气泡 footer 上方，D 之后属新 run；`[插话]` 成功是 running-only 状态气泡，必须在本 run idle 标记之前，idle 之后的成功属于新 run；手动 K 的 idle footer 不是 idle 标记。
7. **hadB 三分支**：有开放 B 时先以 running footer flush（空则 no-op）再发 D；无开放 B 时 idle footer，FIFO 空才发 D；B 全被过滤也一样按块类型走分支；手动压缩 K 的 idle footer 不是 idle 标记。
8. **生效 0 原子性**：原因 active 时 `pushItem` 立即 flush；边界 drain 后统一 pump/flush，多个块合并成一个气泡。被动清因不单独 pump；正常路径下 FIFO 已空，边界清因由所在边界随后 flush/pump。
9. **timer 与自动标记**：flush timer 用 handle 身份校验，取消/替换后旧 callback 只能 no-op；自动唤醒标记没有 timer、没有 arm/cancel/可见 footer 竞争，只在非用户 `idle→running` 时发一条；用户唤醒不发用户起始标记；`[插话]` 成功不取消自动标记，两者可并存。
10. **delivery/steer/runAnchor/batch**：pending 跨 idle；claimed 未可见在 A 创建/turn/end/idle 被 `failClaimed()` 清掉并发 `LOST_TEXT`；reset/切换/close 用 `failAll()` 发 `DISCARD_TEXT`；未登记 id 一律 no-op；steer 登记时按 steer+status 置位、claim 消费、idle 清零；`runAnchor` 是 run 级状态，idle/reset/close 清空；claim 时非 anchor 发成功，anchor 不发；`[插话]` 成功是 running-only 状态气泡兼消息终态，只关闭该消息自己的格，不额外开 run 格；同步 batch 只发一条 `DISCARD_TEXT`、不嵌套、reset 清状态。只有发送链 false/throw 的补偿用 `FAIL_TEXT`（UB）。
11. **调用记录清理**：`calls` 在 `turn/end`、idle、reset/close 清；turn/end 后的迟到 result 只告警，不会成为 C 排到 idle 之后；idle 清是缺少 turn/end 时的简单防御。
12. **指标与 order**：FifoItem 指标在块关闭/创建时快照；flush 取最后一块 tps/ttft + 当前 ctx 与传入 `footerStatus`；算不出显示 `--`，不输出 `NaN`/`Infinity`/负值；FifoItem 无 kind；所有 close/render/push/flush/pump 在同一同步回调完成。
13. **closed、reset/attach 与主 agent 边界**：close 后 enqueue 一律 resolve false，pump 不再 send；reset 不置 closed、不清 send chain、不改 configuredSec；只处理 main agent/main session 的 live 事件；`agent/created` 不 pin；旧 agent 的 disposed/status/error 忽略；只有 adopt 成功才 attach；main 非空 reset+pin，main 为空只 pin；attach 前 zero/delivery 保留；`/new` 先清旧 main 再登记下一条输入。

---

## 16. 验证清单

- **finalize/render**：不存在跳过 `render` 直接入 FIFO 的路径；A/B/C/E/N/K 隐藏时丢弃且不 pump；空 A 清目标；K_start 总非空；C 先 call 后 result 过滤；A/B 工具段截断与过滤生效。
- **块构造**：C 保存 name/result/metrics；E 从 attempt stream 取 reasoning/text；N 保存 source/raw text；K 保存 phase/raw summary；renderer 所需字段齐全；空块丢弃不 panic。
- **文本拼接**：同一 message 多 text 块按顺序用 `\n` 连接，多 reasoning 块同样；空块与截断判定不受影响。
- **A/B/C 归属与窗口**：多个 B 的 result 按 callId/ownerId 回到各自块；A 内多 call 按 call 顺序；`toolSettleDelayMs = 0` 时 A/B 立即关、后续 result 走 C；窗口过期 result 走 C；孤立 result 只告警；turn/end 清 calls 后旧 result 不变 C。
- **用户目标 A 与 turn 目标**：输入到目标 A 保持 0；未 claim/未可见不恢复；多条输入全部可见/移除后才选目标；新输入使旧 A 失效；旧 A 晚发/变空不影响新原因；空目标同 turn 等下一 A，turn/end 后变空结束；激活 flush 发上一 turn A 但不消耗新 turn 目标。
- **输入丢失与 steer/批量**：可见前 discard/同步失败只清该输入；claimed 未可见在 A 创建或 turn/end 清理并发 `LOST_TEXT`；未登记 discarded 不发提示；已可见输入不报未送达；blocked pending 用 `BLOCKED_TEXT` 与 claimed 的 `LOST_TEXT` 分开；failClaimed/failAll/批量各最多一条，单条提示关闭该批全部未结算消息（锚点格除外）；同一 run（含后续 turn）claim 发成功；idle 后 claim：若是新 run 的唤醒锚点 → 不发，否则发成功；同步 steer 拒绝发插话失败并关闭该消息计数格；followup/会话创建失败发 `LOST_TEXT`；`/<skill名>` 投递前失败发 `[错误]` 并关闭该消息；`/esc`/`/resume` 批量丢弃发 `DISCARD_TEXT`；切换/dispose 前用 batch 包住一次同步 `agent.cancel()`（`/new`/`/resume`/主 agent 替换在 dispose 旧 agent 前 `beginInputLossBatch`→同步 cancel→`endInputLossBatch`），batch 外不产生逐条提示（宿主/Cordis 卸载按 close/UB 处理）。只有发送链 false/throw 的补偿用 `FAIL_TEXT`（UB）。
- **turn/start 与 turn/end**：turn/start 激活 flush 及时发出上一 turn 输出；turn/end 不 flush、不提前关 A；claimed 未可见发 `LOST_TEXT`；`hasVisible=false`；目标已产生未发送保留；pending 保留；blocked 提示只对 `!claimed`；错误按 turn 去重；aborted/max-tokens/blocked 不发错误；calls 清理。
- **idle**：强制清全部原因/指针；FIFO 非空折 idle footer 不发 D；空 FIFO 发 D；开放 B → running footer + D（即使 B 被过滤/还有 A/N）；无可见块只发 D；timer 与 idle 先后只产生一个 idle 标记；pending 跨 idle；claimed 未可见发 `LOST_TEXT`；手动压缩 K 不发 D；idle 清 calls（防御）；idle footer 发送失败不改发 D（只走通用失败气泡，该 run 无可见 idle 标记）；idle 后仍有 pending 时状态推断按停泊例外，不保证。
- **`/output-interval` 与交互**：只改配置，不清原因/目标；0 时 flush 但不强制关窗口 A/B；恢复后使用新配置值；同值设置也重新处理（生效 >0 时取消旧 timer、FIFO 非空按新值重新计时；生效 0 时立即 flush；临时零间隔仍按 0）；参数只接受 0..86400，越界回用法；回复在 FIFO 处理后入队；交互开始 flush 并进入 0；结束只清 interaction；与目标 A 交错时保持 0 到目标发送；旧 token/重复 end 幂等；prompt/指导气泡失败 fail-closed；指导气泡不改变页码/答案；回答不触发用户原因。
- **压缩**：start 进 0 且 K_start 总显示；summary 可见时展示且不结束 0；隐藏/空摘要不影响 0；active end 才恢复；无 active end/summary 忽略且不动 timer；idle 手动压缩 K 取 idle footer 但不是 idle 标记、不发 D；缺失 end 由 turn-start/idle/reset 兜底；prune/compact-checkpoint 忽略。
- **N**：step/start 后入 FIFO；>0 时可在 idle 聚合气泡 footer 上方；唤醒型在 idle 之后；不恢复原因/不消耗目标；切换时未 flush 丢弃；不重复 splice/job-settled；可见/隐藏 N 都不清 `runAnchor`、不撤回自动标记；不改变已排队块顺序。
- **自动唤醒标记/唤醒锚点/广义成功**：非用户 `idle→running` 即时发一条 `[状态变更] 模型自动唤醒`，每 run 至多一条；无 footer、无指标、不进 FIFO、不被 `/show-*`/可见 footer/N/`[插话]` 成功取消；用户唤醒不发用户起始标记，`runAnchor` 记录锚点；非 anchor 的 claim 发 `[插话] 已进入当前回合`，anchor 不发；该成功同时是 running-only 状态气泡，但不额外开 run 格，只关闭该消息自己的格；压缩结束后的翻转/领取按 anchor 归属；跨 idle 被新 run 领取时按新 run 的 anchor 判断；成功先于 idle；结局去重；异常路径（投递失败/被拒绝/被丢弃、`send` 失败、reset/会话切换/agent dispose、交互 fail-closed 等）不保证计数，只要对应提示可见即可。
- **用户侧计数**：core 不实现用户侧 count；只保证自动标记/`runAnchor`/广义成功/idle 标记事件；`[插话]` 成功是 running 状态气泡兼消息终态，不额外开 run 格；count=0 时按最后状态气泡回扫（正常路径 idle，切换/reset 不保证）；停泊 pending 例外不承诺状态推断。用户侧计数与状态判定验收见 [状态显示与转变时序](../requirements/status-flow.md) §7。
- **发送链与指标**：慢 send 不改顺序；失败气泡插队首且不递归；空 flush 不清目标；一次 flush 一条逻辑消息；footer 只取最后一块 tps/ttft + 当前 ctx 与传入 `footerStatus`；ttft first-wins（含 attempt/block-start）；tps 首 token 过滤与守卫；ctx 投影回退与有限性守卫；thinkingMs 活跃区间（text 间隔不计、多段求和）；interrupted 的 A 仍展示但不更新 `latest`/`lastUsage`、使用上一成功 step 指标或 `--`；0 模式边界合并取 batch 最后一项；算不出显示 `--`。
- **reset/切换/close**：`/new` 运行中/非法路径不 reset；`/resume` 目标=当前/校验失败不 reset；实际切换开始后加载失败不回退，旧状态已 reset；adopt 成功才 attach；attach 前登记的输入保留；旧 timer/token/interaction 不污染；close 先 failAll 再 closed；closed 后 enqueue resolve false、pump 不再 send；reset 不置 closed/不清 configured/SendChain；reset/dispose 双调用幂等；`/new` 先清旧 main 再登记下一条输入。
- **问卷与顺序集成**：问卷 call/result 不产生 A 段/B/C；只有问卷调用的 A 按空块丢弃；提示/指导不受 `/show-*` 影响；idle 标记之后到下一 run 前没有旧 run 的 running 状态气泡（含 `[插话]` 成功）；`[插话]` 只在当前 run idle 前，作为 running 状态气泡但不额外开 run 格；N 在 idle footer 上方、D 之后属新 run；手动 K 的 idle footer 不是 idle 标记。
- **状态监听顺序**：测试确认 dsh-imi 的 `agent/status` 监听先于可能同步 `followup` 的其它监听；正常路径 `agent/inbox/claimed` 只发生在 running run 的 preStep 内，claim 必在 `agent/status running` 之后；idle 时 claim 按异常/UB（可选 warn），不得当旧 run 成功。其它 listener 在 idle 回调里同步 followup 造成的嵌套 running/idle 反序按异常路径处理（不保证 idle 标记/自动标记顺序）。

---

## 17. 相关文档

- [完整块与输出顺序](../requirements/output-flow.md)：完整块、FIFO、临时零间隔、目标 A、旁路。
- [状态显示与转变时序](../requirements/status-flow.md)：状态计数、idle 标记、自动唤醒标记、N/idle 顺序。
- [状态与底栏](../requirements/status-footer.md)：footer 格式与 tps/ttft/ctx。
- [工具与渲染](../requirements/tools-and-rendering.md)：工具/思考/异步/压缩文本、截断、`/show-*` 渲染效果。
- [输入、插话与 `/esc`](../requirements/input-turn-control.md)：插话成功/未送达、`/esc`、批量丢弃。
- [审批与问卷](../requirements/interactions.md)：交互模态、提示、答案、fail-closed。
- [命令与配置](../requirements/commands-and-config.md)：`/output-interval`、`/show-*`、配置默认值。
- [backend 合同](backend-contract.md)：发送并发、backend FIFO、失败语义。
- [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)：核心事件文法。
- [DSH 异步消息](../research/dsh-async-events.md)、[DSH 压缩、inbox 与错误事件](../research/dsh-compaction-events.md)：异步/压缩/inbox 事实。
- [DSH 输出通道](../research/dsh-output-channels.md)、[DSH 思考计时](../research/dsh-tui-thinking.md)、[DSH 指标与状态](../research/dsh-metrics-status.md)：A/E/思考/指标依据。

---

## 18. 已评估备选

默认是 B-lite（见 [状态显示与转变时序](../requirements/status-flow.md)）：用户唤醒零气泡，非用户唤醒即时自动标记，用户侧用未结算消息计数判断状态。以下方案只作为已评估备选，不进入默认路径：

- **CS（条件静默）**：稳态用户唤醒零气泡；非 clean 的用户唤醒发条件 `[状态变更] running`。需要 clean 谓词、settle 窗口 T、条件标记；适合“允许秒回/竞态窗口噪声”的产品口径。
- **ZB（run id）**：用户唤醒零气泡；idle footer/D 带单调 `#n`，用户比较编号。需要改 footer/D 文本；适合“全场景零气泡且愿意读编号”。
- **C（每 run 起始标记）**：每个 run 开始都发一条起始标记，用户/自动分文案。实现最简，但稳态用户唤醒也发气泡，不满足“无并发零噪声”。

B-lite 与 CS/ZB 共用：排除法归因、广义成功 + 唤醒锚点、claim 时插话、close = idle 标记、压缩 A、结局去重、multi-DM/δ caveat。差异只在用户唤醒分支是否发标记以及配对方式。
