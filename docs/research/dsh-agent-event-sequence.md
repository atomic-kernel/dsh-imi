# DSH 单 Agent 事件序列：文法、稳定打印与源码证明

> 适用范围：DSH `dsh-v0.4.0-alpha.1`（源码 checkout，`DSH/` = /tmp/dsh-tag），session format v4，标准 `dsh-agent-loop` + `dsh-tools` 执行器。
>
> **核验**：2026-12-24 按 dsh-v0.4.0-alpha.1 源码 checkout（DSH=/tmp/dsh-tag）全文复核。核心文法与第 0-7 节
> 结论全部成立；相对旧版基线的语义变化（`agent/request-finish` 更名、代码搬家）记入文末
> [§8 版本沿革](#8-版本沿革)。文中行号对应 tag checkout 的 TS 源码（`DSH/packages/<组>/<包>/src/…`）。
>
> 本文只讨论**一个 Agent 实例**的**核心事件**：`agent/status`、`turn/*`、`step/*`、`assistant/attempt`、`assistant/message`、`tool/call`、`tool/result`。插件自有事件、`agent/inbox/*`、`agent/assistant-stream`、`agent/error`、`agent/turn-stopping` 等不在核心文法内；inbox/异步事件见 [异步消息](dsh-async-events.md)，流式通道见 [assistant 输出通道](dsh-output-channels.md)。

---

## 0. 结论摘要

1. **能得到稳定序列，但要先定义“稳定”**：
   - 同一进程、同一 Agent 实例、单个观察者、同步打印时，可以拿到确定的全序；
   - 不保证每次运行的事件序列相同（step 数、tool 数、重试、取消取决于模型与工具）；
   - `agent/status` 不持久化，重启后不能重放状态序列。
2. **状态交替性在 emitter 层成立**：`setPhase()` 只在状态变化时发 `agent/status`，同一 Agent 实例不会连续发两个 `running` 或两个 `idle`。
3. **`running` 是 driver 级状态，不是 turn 边界**：一个 `running` 可以包含 0..N 个 turn；`idle` 在最后一个 `turn/end` 之后才发。
4. **一个 step 最多一条成功的 `assistant/message`**；可以包含多个 reasoning/text/tool-call 块；但**不能**在同一个 step 内“等工具结果再继续思考”，下一次思考一定是下一个 step。
5. **工具 batch 阻塞 step**：所有已启动 tool call settle 之前，不会 `step/end`、`turn/end`、`idle`。但 Job 不是工具未返回：bash 超时转后台后 `tool/result` 已返回，Job 继续由 jobs 服务拥有。
6. **`tool/result` 可能没有对应的 `tool/call`**：恢复路径会给“从未 started”的 model tool call 直接补 `TOOL_NOT_STARTED` 结果。

---

## 1. 核心模型

```text
step  = 一次模型请求 + 它请求的工具批次（成功时最多一条 assistant/message）
turn  = 0..N 个 step
run   = 一次 running 区间 = 0..N 个 turn
```

| 概念 | 是否持久化 | 是否有 seq | 粒度 |
|---|---:|---:|---|
| `turn/start` / `turn/end` | 是 | 是 | 一个 ReAct 外层回合 |
| `step/start` / `step/end` | 是 | 是 | 一次模型请求 + 工具 |
| `assistant/message` | 是 | 是 | 一次成功模型输出 |
| `assistant/attempt` | 是 | 是 | 失败/重试的模型 attempt |
| `tool/call` / `tool/result` | 是 | 是 | 单次工具调用 |
| `agent/status` (`idle`/`running`) | **否** | **否** | driver 生命周期状态 |

`agent/status` 是 live 状态通知；`session/event` 是持久日志广播。两者不是同一条带统一 seq 的流，但在单线程内可以由一个同步观察者合并成一条确定顺序。

---

## 2. 修正后的核心文法

只打印白名单事件时，一个 Agent 实例的完整序列可以写成：

```text
RUN     := STATUS(running) TURN* STATUS(idle)
TURN    := turn/start STEP* turn/end
STEP    := step/start ATTEMPT* (assistant/message TOOL*)? step/end
ATTEMPT := assistant/attempt
TOOL    := tool/call | tool/result
```

> `user/message` 不在这张白名单文法里。来自 inbox 的用户/异步消息由 `step()` 在 `step/start` 之后、该 step 的 `assistant/message` 之前 append；异步来源的精确位置见 [异步消息](dsh-async-events.md)。

### 2.1 约束与例外

- `TURN*` 可以是 0。
  - 从 idle 被 `followup()` 唤醒时，`running` 后至少有一个 `turn/start`；
  - 纯 `running → idle` 是边缘路径，只在 `agent/status running` 的同步监听器里立刻 `cancel()`/dispose，或 `turn/start` append 失败时出现。
- `STEP*` 可以是 0。
  - `turn/start → turn/end` 直接相邻合法（blocked、空 batch、取消等）。
- `assistant/message` 可以是 0。
  - 请求失败、stream 在 settlement 前失败/取消，step 可能只有 `assistant/attempt`，甚至什么都没有；
  - 但如果取消/中断时已经积累了部分内容，会 append 一条 `interrupted: true` 的 `assistant/message`，而不是 `assistant/attempt`；
  - 成功 step 最多一条 `assistant/message`；重试产生的是 `assistant/attempt`，不是多条 message。
- `assistant/attempt` 可以是 0..N。
  - 非中断的 stream error、无内容的中断、以及 `finish.kind === 'error' | 'aborted'` 的失败各一条；发生在该 step 的 `assistant/message` 之前；
  - 没有 `message.content`，可见内容只在 `stream` 里。
- 如果有 `assistant/message`，它一定在该 step 的所有 tool 事件之前。
- `tool/call` 是在每个 call 启动时记录的（pre-execute/approval 之前）；因此等审批时 `tool/call` 已出现、`tool/result` 未出现，step 仍不结束。
- `tool/result` 不一定有对应的 `tool/call`。
  - 恢复路径可能给从未 started 的 model tool call 直接补 `TOOL_NOT_STARTED` 结果；
  - 正常执行中，`tool/call` 最终会有 `tool/result`（包括取消/失败时的 synthetic 结果）。
- `tool/result` 的顺序是**模型调用顺序**，不是工具完成顺序。
  - 快的第二个工具要等慢的第一个工具的结果先提交。
- 多个 tool call 不保证并发。
  - 默认 `exclusive`；只有 `isConcurrencySafe(args) === true` 才进入 parallel 组；
  - parallel 组最多 `maxParallelToolCalls` 个并发（默认 10）；
  - exclusive call 是 barrier，单独执行。
- `turn/end` 的 reason 可能是：
  - `completed`、`blocked`、`max-tokens`、`aborted`、`error`；
  - `interrupted`、`forked` 只由崩溃恢复 / fork seed 合成，live loop 不发。
- `step/end` 不携带原因；step 为什么结束要结合后续事件/`turn/end` 推断。
- `assistant/message` 可能是 `interrupted: true`（至少有部分内容时才会产生），也可能内容为空（`max-tokens` 仍记录）。
- 如果某个工具结果带 `concludesTurn`，当前 step 返回 `completed`，turn 可以在这一步之后结束，不再开下一个 step。

### 2.2 正常多 step 示例

```text
running
turn/start 1
  step/start 1 1
    assistant/message 1 1
    tool/call 1 1 read
    tool/result 1 1 read
  step/end 1 1
  step/start 1 2
    assistant/message 1 2
    tool/call 1 2 bash
    tool/result 1 2 bash
  step/end 1 2
  step/start 1 3
    assistant/message 1 3
  step/end 1 3
turn/end 1 completed
idle
```

### 2.3 空 turn / 空 step 示例

```text
running
turn/start 2
turn/end 2 blocked          # 空 turn：pre-step reject / 首个 batch 为空

turn/start 3
  step/start 3 1
  step/end 3 1              # 空 step：模型请求在 settlement 前失败
turn/end 3 error
idle
```

### 2.4 为什么一个 step 内不能“工具结果后再思考”

模型 API 是一次请求一次生成；工具结果只能作为新消息进入**下一次**请求。所以：

```text
assistant/message（含 tool-call A/B）
  → tool/call A/B
  → tool/result A/B
  → step/end
  → step/start
  → 下一次模型请求（历史里带 A/B 结果）
```

一个 turn 里可以有多条 `assistant/message`，每条对应一个 step；不是一条 message 里塞下多轮工具。

---

## 3. 稳定打印实现

### 3.1 目标

对单个 Agent，把 `agent/status` 与 `session/event` 合并成一行一条、时间戳单调、顺序确定的日志。

### 3.2 关键原则

1. **单观察者**：一个插件、一个 `main` Agent、一个 writer。
2. **同步 handler**：不要在 `session/event` / `agent/status` 回调里 `await` 后再打印；异步会让后续事件插进来。
3. **不重入**：打印 handler 保持纯打印，不要在里面 `followup/steer/cancel`。
4. **时间戳单调**：用 `process.hrtime.bigint()`，不要用 `Date.now()` 做排序；每行再加本地自增 `seq`。
5. **严格一行**：detail 里的换行要转义；不要直接打印 `assistant/message` 全文或 live `Agent`。
6. **一个 writer**：用 `fs.writeSync(1, ...)` 或同步文件写入；不要用异步 UI/RPC 的 `printf` 做顺序日志。

### 3.3 骨架

```ts
import { writeSync } from 'node:fs'
import type { Agent } from '@deepseek-ai/dsh-agent'

let main: Agent | undefined
let last: 'idle' | 'running' | undefined
let seq = 0
let lastMono = 0n

function line(kind: string, detail = ''): void {
  let now = process.hrtime.bigint()
  if (now <= lastMono) now = lastMono + 1n
  lastMono = now
  const safe = detail.replace(/[\r\n\t]/g, ' ')
  writeSync(1, `${++seq}\t${now}\t${kind}\t${safe}\n`)
}

function pin(agent: Agent): void {
  main = agent
  last = agent.status
  line('attach', last)
}

// 插件晚加载时补种：agent.status 的初始 idle 不会发 agent/status
const existing = ctx.agents.list().find(a => a.session.header.origin !== 'subagent')
if (existing !== undefined) pin(existing)

ctx.on('agent/created', ({ agent }) => {
  if (agent.session.header.origin === 'subagent') return
  if (main !== undefined && main !== agent) line('agent/replaced')
  pin(agent)
})

ctx.on('agent/disposed', ({ agent }) => {
  if (agent !== main) return
  main = undefined
  last = undefined
  line('disposed')
})

ctx.on('agent/status', ({ agent, status }) => {
  if (agent !== main) return
  if (status === last) return
  last = status
  line(status === 'running' ? 'idle->running' : 'running->idle')
}, { prepend: true })

ctx.on('session/event', (session, event) => {
  if (main === undefined || session !== main.session) return

  switch (event.type) {
    case 'turn/start':
      line('turn/start', `turn=${event.data.turn}`)
      break
    case 'step/start':
      line('step/start', `turn=${event.data.turn} step=${event.data.step}`)
      break
    case 'assistant/attempt':
      line(
        'assistant/attempt',
        `turn=${event.data.turn} step=${event.data.step} chunks=${event.data.stream.length}`,
      )
      break
    case 'assistant/message':
      line(
        'assistant/message',
        `turn=${event.data.turn} step=${event.data.step} blocks=${event.data.message.content.length}`,
      )
      break
    case 'tool/call':
      line(
        'tool/call',
        `turn=${event.data.turn} step=${event.data.step} name=${event.data.name} callId=${event.data.callId}`,
      )
      break
    case 'tool/result':
      line(
        'tool/result',
        `turn=${event.data.turn} step=${event.data.step} callId=${event.data.message.source.callId}`,
      )
      break
    case 'step/end':
      line('step/end', `turn=${event.data.turn} step=${event.data.step}`)
      break
    case 'turn/end':
      line('turn/end', `turn=${event.data.turn} reason=${event.data.reason.kind}`)
      break
  }
})
```

### 3.4 代码注意事项

- `{ prepend: true }` 让状态监听器尽量早运行，降低“后被其它监听器重入”的概率；当前 Cordis 支持该选项，不支持的版本至少保持 handler 纯打印。
- `attach` / `agent/replaced` / `disposed` 是观察者自己的边界行，不属于第 2 节的核心文法。
- `main` 重钉时必须重置 `last = agent.status`，否则可能吞掉新实例的第一次 `running`。
- 如果宿主会替换 Agent 实例（clear/compact），把 `agent/created` 当作显式边界，不要假装是同一个连续流。
- 如果 `printf` 是 TUI/RPC 的异步打印，不保证到达顺序；顺序日志应走同步 sink，UI 渲染另走一条流。
- 不要把 `agent/status` 的 payload 直接 `JSON.stringify`：里面有 live `Agent`，可能循环/巨大。
- `assistant/message` 的 `content` 可能多行；一行一条日志时只打 block 数/类型，不打全文。

---

## 4. 源码证明

> 源码根：`DSH/` = /tmp/dsh-tag（git tag `dsh-v0.4.0-alpha.1` checkout）。
>
> 下文引用一律为仓库 TS 源码位置，格式 `DSH/packages/<组>/<包>/src/文件.ts:行号`。

### 4.1 `agent/status` 只在状态变化时发，所以 emitter 层严格交替

`DSH/packages/core/agent-loop/src/agent.ts:154-166`：

```ts
get status(): AgentStatus {
  return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
}

private setPhase(next: Phase): void {
  const previousStatus = this.status
  this.phase = next
  const status = this.status
  if (status !== previousStatus) {
    this.dispatch.emit('agent/status', { status })
  }
}
```

结论：同一 Agent 实例，`agent/status` 不会连续发两个相同值。维护任务（maintenance）期间公开状态保持 `idle`，不会额外发 `idle`。

### 4.2 `running` 先发，正常路径下 `turn/start` 同步紧随

`DSH/packages/core/agent-loop/src/agent.ts:249-258`：

```ts
this.setPhase({
  kind: 'running',
  abort: new AbortController(),
  turn: this.phase.lastTurn,
  step: 0,
  wakeRequested: false,
})
this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
```

`kick()` 是 async，但同步执行到第一个 `await`；它先调用 `turn()`，而 `turn()` 在第一个 `await` 前就 append `turn/start`：

`DSH/packages/core/agent-loop/src/agent.ts:327-332`：

```ts
const turn = phase.turn + 1
try {
  this.session.append('turn/start', { turn })
} catch (error: unknown) {
  this.throwError(error)
}
```

结论：正常 `followup/steer` 路径下，`running` 先于 `turn/start`，且二者在同一个同步栈内。

### 4.3 `idle` 在最后一个 `turn/end` 之后

`DSH/packages/core/agent-loop/src/agent.ts:276-289`：

```ts
private async kick(): Promise<void> {
  try {
    while (await this.turn()) {}
  } catch (_error) {
    // Reported failures and cancellation are contained at the driver boundary.
  } finally {
    if (this.phase.kind === 'running') {
      const { turn, wakeRequested } = this.phase
      this.setPhase({ kind: 'idle', lastTurn: turn })
      if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
    }
  }
}
```

`turn()` 在 `finally` 中 append `turn/end`：

`DSH/packages/core/agent-loop/src/agent.ts:412-419`：

```ts
} finally {
  try {
    this.session.append('turn/end', { turn, reason: turnEnds! })
  } catch (error: unknown) {
    this.throwError(error)
  }
}
```

结论：`turn/end` 的同步监听器执行时，`agent.status` 仍是 `running`；`idle` 在 `kick` 的 `finally` 才发。若队列还有下一 turn，`turn()` 返回 `true`，不会经过 `idle`。

### 4.4 turn/step 的配对与“空 turn / 空 step”

`turn/start` 与 `turn/end` 由外层 `try/finally` 配对；`step/start` 与 `step/end` 由内层 `try/finally` 配对：

> 严格说，`turn/start` 的 append 发生在 `turn/end` 的 `try` 之前，`step/start` 的 append 也发生在 `step/end` 的 `try/finally` 之前；若它们自身 append 失败，就不会补对应的 end 事件。正常 append 路径下二者成对。

`DSH/packages/core/agent-loop/src/agent.ts:329`（turn/start）
`DSH/packages/core/agent-loop/src/agent.ts:353`（step/start）
`DSH/packages/core/agent-loop/src/agent.ts:378-381`（step/end）
`DSH/packages/core/agent-loop/src/agent.ts:412-419`（turn/end）

空 turn 的来源：

`DSH/packages/core/agent-loop/src/agent.ts:341-351`：

```ts
if (decision.kind === 'reject') {
  turnEnds = { kind: 'blocked' }
  return false
}
// ...
if (phase.step === 0 && decision.messages.length === 0) {
  turnEnds = { kind: 'completed' }
  return false
}
```

空 step 的来源：`step/start` 已经 append 后，`step()` 在 settlement 前抛错/取消，内层 `finally` 仍会 append `step/end`。

### 4.5 一个成功 step 最多一条 `assistant/message`

`step()` 的请求重试循环里：

- `finish.kind === 'error' | 'aborted'`：先 append `assistant/attempt`；失败尝试结束（或任何尝试结束）都会经过 `agent/request-finish` waterfall，监听器返回 `{ kind: 'retry' }` 就 `continue`（未失败的尝试被丢弃时也先记为 `assistant/attempt`），失败尝试且无人 retry 时抛出；
- 成功：append 一次 `assistant/message`，然后进入工具分支或返回。

`DSH/packages/core/agent-loop/src/agent.ts:490-510,555-587`：

```ts
if (finish.kind === 'error' || finish.kind === 'aborted') {
  live.settle('assistant/attempt', () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq)
}
action = await this.dispatch.waterfall(
  'agent/request-finish', { turn, step, ... reason: finish, signal },
  () => Promise.resolve<RequestFinishAction>(undefined),
)
// ...
if (action?.kind === 'retry') {
  if (!live.ended) {
    live.settle('assistant/attempt', () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq)
  }
  continue
}
const finish = live.finish
if (finish.kind === 'error' || finish.kind === 'aborted') throw LlmError.fromFailure(finish.failure)

const message = createAssistantMessage({ ... })
live.settle('assistant/message', () => this.session.append('assistant/message', {
  turn, step, message, ...stream,
}, { surfaceOp: 'append' }).seq)
```

中断还有一条独立分支，位于 `DSH/packages/core/agent-loop/src/agent.ts:512-553`：

- `signal.aborted` 且 `live.interruptedBlocks()` 非空：append 一条 `assistant/message`，带 `interrupted: true`，然后抛出；
- `signal.aborted` 且没有内容：append `assistant/attempt`；
- 非中断的 stream error：append `assistant/attempt`。

上述分支只在 stream 已开始后成立；若 `llm.stream` 在 `started` 前就抛错，step 可能没有任何 assistant 事件。

所以“成功 step 最多一条 message”仍成立，但不要把“中止”一概等同于 `assistant/attempt`。

一个 `assistant/message` 可以包含多个 content block；`DSH/packages/llm/llm/src/assembler.ts:38-208` 按 stream index 组装，允许一个 message 里有多个 `reasoning` / `text` / `tool-call` 块。

### 4.6 `assistant/message` 之后才执行工具，且工具 batch 阻塞 step

`DSH/packages/core/agent-loop/src/agent.ts:590-608`：

```ts
const toolCalls = message.content.filter(block => block.type === 'tool-call')
if (toolCalls.length === 0) return { kind: 'completed' }
const maxParallelToolCalls = this.loopCtx.agentLoop.config.maxParallelToolCalls.get()
try {
  const result = await this.loopCtx.tools.execute({
    calls: toolCalls, signal, agent: this, log: { turn, step },
    maxParallelToolCalls, toolStep: decision.toolStep,
  })
  return result.concluded ? { kind: 'completed' } : null
```

`DSH/packages/core/tools/src/index.ts:539-586`（`ToolsService.execute`）：

```ts
/**
 * Execute a complete batch. ...
 * and the batch never settles while started work is still running.
 * Internal failures reject with ToolBatchExecutionError after draining, ...
 */
async execute(input: ToolBatchInput): Promise<ToolBatchResult>
```

结论：`tools.execute` 不返回，`step()` 不返回，`step/end` / `turn/end` / `idle` 都不会发生。

### 4.7 并发、barrier、结果顺序与取消

`DSH/packages/core/tools/src/pipeline.ts:170-181`：

```ts
executionMode(exec: ToolExecutionInput): ToolExecutionMode {
  try {
    const tool = this.resolveExecution(exec)
    if (!tool?.isConcurrencySafe) return { kind: 'exclusive' }
    const concurrencySafe: unknown = tool.isConcurrencySafe(exec.arguments)
    return concurrencySafe === true ? { kind: 'parallel' } : { kind: 'exclusive' }
  } catch {
    return { kind: 'exclusive' }
  }
}
```

`DSH/packages/core/tools/src/contracts.ts:143-154`：

```ts
/**
 * Pure synchronous classifier for overlap with sibling tool calls. Only
 * `true` opts in; omission, exceptions, non-`true` returns, and invalid
 * `defineTool` arguments are exclusive.
 */
isConcurrencySafe?(args: unknown): boolean
```

`DSH/packages/core/tools/src/batch.ts:19`：

```ts
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10
```

结果按模型顺序提交：

`DSH/packages/core/tools/src/batch.ts:133-144`：

```ts
// `committed` advances only across contiguous model-order slots.
const commitReady = async (): Promise<void> => {
  while (committed < group.length) {
    const slot = slots[committed]
    if (slot === undefined) break
    const result = await pipeline.complete(slot.exec, slot)
    settlement.commit(call!.block, result, callSeqs[committed])
    committed++
  }
}
```

取消时停止补位、drain 已启动的 call、给未启动的 call 补 synthetic 结果：

`DSH/packages/core/tools/src/batch.ts:214-225`：

```ts
} catch (error: unknown) {
  schedulerFailure ??= { error }
  await Promise.allSettled(inFlight.values())
  throw schedulerFailure.error
}

if (aborted) {
  for (const call of group.slice(started)) settlement.skip(call.block)
  return { consumed: group.length, aborted: true, concluded }
}
```

`DSH/packages/core/tools/src/batch.ts:238-275`（`BatchSettlement.start` / `commit` / `skip`）：`skip()` 会先 `start()`（append `tool/call`），再 `commit()`（append `tool/result`）。

### 4.8 `tool/result` 可能没有对应的 `tool/call`

`DSH/packages/core/session/src/repair.ts:157-197` 的 `ToolCallRecovery.results()`（agent loop 在每个 step 注册该观察者并在 step 失败时补结果，`DSH/packages/core/agent-loop/src/agent.ts:355-377`）：

```ts
const started = callSeq !== undefined
// ...
results.push({
  type: 'tool/result',
  seq: SessionSeq(seq++),
  time,
  data: {
    turn,
    step,
    message,
    error: started
      ? { name: 'ToolOutcomeUnknownError', code: TOOL_OUTCOME_UNKNOWN }
      : { name: 'ToolNotStartedError', code: TOOL_NOT_STARTED },
  },
  surfaceOp: 'append',
  ...started ? { sourceEventSeqs: [callSeq] } : {},
})
```

结论：未 started 的 model tool call 只补 `tool/result`，没有 `tool/call`；解析时不要假设 result 一定有前置 call。

### 4.9 `session/event` 是同步、按 seq 的有序广播；`agent/status` 是 emit、无 seq

`DSH/packages/core/session/src/index.ts:62-75`：

```ts
/**
 * Post-commit, fire-and-forget append feed. The listener snapshot resolves
 * before the log push, but callbacks run after it; observer failures are
 * logged and contained without making the committed append fail.
 * ...
 * @mode emit
 */
'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void
```

`DSH/packages/core/session-store/src/index.ts:481-505`：`commit()` 先解析监听器快照，再 `log.push(event)`、`data.append([event])`，然后同步调用监听器；`DSH/packages/core/session-store/src/index.ts:461-474` 的重入保护：

```ts
if (entry?.appending) {
  throw new Error('session append cannot reenter while another append is being published')
}
```

`DSH/packages/core/agent/src/dispatch.ts:104-121`：

```ts
emit(name, payload) {
  const args: unknown[] = [carrier, name, fused(payload)]
  const callbacks = ctx.events.dispatch('emit', args)
  for (const callback of callbacks) {
    try {
      const returned: unknown = callback(...args)
      void Promise.resolve(returned).catch(...)
    } catch (error: unknown) {
      ctx.logger.warn(...)
    }
  }
}
```

结论：

- `session/event` 有 seq，回调顺序 = seq 顺序；异步监听器不被 await，完成顺序不保证；
- `agent/status` 没有 seq，异常被隔离，返回值不被等待；
- 两条流没有统一的 seq；合并时用本地单调计数器/本地 seq，而不是 `Date.now()`。

### 4.10 Job 不是“工具还在跑”

`DSH/packages/shell/tool-bash/src/index.ts:1-7,42-48`：

```ts
/**
 * Runs Bash on the selected execution host with the approved sandbox policy. A local foreground timeout
 * returns the running job ID when a registry exists and kills the command otherwise. ...
 */
/**
 * Keep a foreground command that reaches its timeout running as a
 * background job instead of killing it (default true). ...
 */
```

结论：bash 超时转后台后，`tool/result` 已返回，step 可以结束；Job 继续由 `ctx.jobs` 拥有。后续 `job_output` 是另一个 tool call、另一个 step。

### 4.11 源码证明汇总表

| 结论 | 源码 |
|---|---|
| 状态只在变化时发，同实例交替 | `DSH/packages/core/agent-loop/src/agent.ts:154-166` |
| `running` 先发，正常路径 `turn/start` 同步紧随 | `DSH/packages/core/agent-loop/src/agent.ts:249-258`、`:327-332` |
| `idle` 在最后一个 `turn/end` 后 | `DSH/packages/core/agent-loop/src/agent.ts:276-289`、`:412-419` |
| turn/step 成对，支持空 turn/空 step | `DSH/packages/core/agent-loop/src/agent.ts:329`、`:341-351`、`:353`、`:378-381` |
| 成功 step 最多一条 `assistant/message` | `DSH/packages/core/agent-loop/src/agent.ts:490-510,555-587`；中断分支 `:512-553` |
| `assistant/message` 后才执行工具 | `DSH/packages/core/agent-loop/src/agent.ts:590-608` |
| 工具 batch 未 settle 则 step 不结束 | `DSH/packages/core/tools/src/index.ts:539-586` |
| 默认 exclusive，只有 true 才 parallel | `DSH/packages/core/tools/src/pipeline.ts:170-181`、`DSH/packages/core/tools/src/contracts.ts:143-154` |
| parallel 默认上限 10 | `DSH/packages/core/tools/src/batch.ts:19` |
| 结果按模型顺序提交 | `DSH/packages/core/tools/src/batch.ts:133-144` |
| 取消 drain started + 补 synthetic 结果 | `DSH/packages/core/tools/src/batch.ts:214-225`、`:238-275` |
| `tool/result` 可无 `tool/call` | `DSH/packages/core/session/src/repair.ts:157-197`；调用点 `DSH/packages/core/agent-loop/src/agent.ts:355-377` |
| `session/event` 同步、post-commit、按 seq | `DSH/packages/core/session/src/index.ts:62-75`、`DSH/packages/core/session-store/src/index.ts:481-505` |
| `session/event` 禁止重入 append | `DSH/packages/core/session-store/src/index.ts:461-474` |
| `agent/status` 是 emit、无 seq | `DSH/packages/core/agent/src/dispatch.ts:104-121`、`DSH/packages/core/agent/src/runtime-types.ts:344-353` |
| Job 返回值不等于进程结束 | `DSH/packages/shell/tool-bash/src/index.ts:1-7,42-48` |
| 一个 assistant message 可多 block | `DSH/packages/llm/llm/src/assembler.ts:38-208` |

---

## 5. 实测验证

从本机 `~/.dsh/sessions/**/session.v4.jsonl.zstd` 解码最近 15 个 v4 会话日志，做了只读统计：

> 统计时点在 2026-12-04 之前；日志会被轮转/清理，之后不能保证复现这些数字。复核时本机只剩 7 个 v4 日志（16 turn / 564 step / 1 个 `assistant/attempt`），未发现 turn/step 配对违例。

- 229 个 turn；
- 1999 个 step；
- 未发现 turn/step 配对或嵌套违例；
- 8 个 `assistant/attempt`；
- 抽样到一个真实片段（`seq 210` 未打印，因为它不在白名单）：

```text
seq 201  tool/call      turn=1 step=20
seq 202  tool/call      turn=1 step=20
seq 203  tool/result    turn=1 step=20
seq 204  tool/result    turn=1 step=20
seq 205  step/end       turn=1 step=20
seq 206  step/start     turn=1 step=21
seq 207  assistant/attempt turn=1 step=21
seq 208  step/end       turn=1 step=21
seq 209  turn/end       turn=1 reason=aborted
seq 211  turn/start     turn=2
```

这个片段验证了两点：

1. 一个 step 可以只有 `assistant/attempt`，没有 `assistant/message`；
2. `turn/end` 可以直接跟在 `step/end` 后，随后同一进程内开下一个 `turn/start`，不必经过 `idle`。

---

## 6. 已知边界

1. **不同 run 之间不保证相同序列**：step/tool 数量取决于模型、工具耗时、重试、取消。
2. **崩溃/被杀**：可能没有 `turn/end`、没有 `running->idle`；`agent/status` 不持久化，无法从 session log 重放。
3. **空 running**：正常 `followup` 不会；只在 `agent/status running` 的同步监听器里立刻 `cancel()`/dispose，或 `turn/start` append 失败时出现。保留该分支可以，但不要期待它常出现。
4. **工具永不 settle**：step 一直卡住，status 一直 `running`；executor 不能硬杀同进程代码。
5. **插件直接 `tools.execute`**：可以造出不属于核心 turn 的 `tool/call`/`tool/result`，破坏“assistant/message 后才有 tool”的文法。
6. **Agent 实例替换（clear/compact）**：按 `main` 过滤时要重置 `last`，并把替换当显式边界；否则可能吞掉新实例第一次 `running`，或看起来像连续 `running`。
7. **异步 handler**：在 `session/event` 里 `await` 后再打印，后续事件可能已经插进来，顺序不再是到达顺序。
8. **`agent/status` 监听器重入**：`agent/status` 是 emit，没有重入保护；如果前序监听器在 `idle` 回调里同步 `followup()`，会嵌套发 `running`，晚注册的观察者可能先看到 `running` 再看到外层的 `idle`。保持 handler 纯打印；需要严格顺序时用 `{ prepend: true }`，或把 status 与 session 事件分成两条流。
9. **时间戳**：`Date.now()` 可能回拨；用 `process.hrtime.bigint()` + 本地 `seq`。`hrtime` 也不保证严格递增（可能相等），所以需要 `if (now <= lastMono) now = lastMono + 1n`。
10. **持久化状态**：如果要把状态写进 session log，需追加插件自有事件；不要在 `session/event` 回调里同步 append（重入会抛错），要 `queueMicrotask` 或从非 append 的时机写。

---

## 7. 一句话总结

> **turn 是多轮 ReAct；step 是其中一轮；`assistant/message` 是这一轮的模型输出；`tool/result` 是这一轮的工具结果；下一次思考一定是下一个 `step/start`。单个 Agent 实例的 `agent/status` 在 emitter 层严格交替；用“白名单事件 + 单观察者 + 同步打印 + 单调时间戳 + 本地 seq”，就能得到一条稳定的单 Agent 日志序列。**

---

## 8. 版本沿革

> 本节只记自 dsh-v0.2.2-rc.5 至 dsh-v0.4.0-alpha.1 的语义变化与搬家；行号对应 tag checkout。

### 8.1 自 dsh-v0.3.0-rc.2：搬家与增删

- `dsh-tools` 的 `src/executor.ts` 删除，`execute` 移入 `ToolsService`（`DSH/packages/core/tools/src/index.ts:539-586`）。
  JSDoc 原句保留（"the batch never settles while started work is still running"）；新增：内部失败在 drain 后以 `ToolBatchExecutionError` reject。
- `DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10` 定义移到 `DSH/packages/core/tools/src/batch.ts:19`（值仍 10）；
  `DSH/packages/core/agent-loop/src/constants.ts:6` 只剩转发；agent loop 经配置读取（默认即该常量，
  `DSH/packages/core/agent-loop/src/index.ts:163`），行为不变。
- `Session` 实现迁 `dsh-session-store`：`commit()`（`DSH/packages/core/session-store/src/index.ts:481-505`）与重入保护（`:461-474`）；
  重入报错文案一字不差；仍是"监听器快照 → `log.push` → 同步回调"，中间多一步 `this.data.append([event])`。
- `executionMode` 的 `resolveExecution()` 也进了 `try`：lookup 抛错 → `exclusive`（更 fail-closed，`DSH/packages/core/tools/src/pipeline.ts:170-181`）。
- agent loop 的工具入参 `toolSet: decision.toolSet` → `toolStep: decision.toolStep`（`DSH/packages/core/agent-loop/src/agent.ts:596`）；
  `tools.execute` 结果里的 `additionalContexts` 会 `inbox.splice('next-step', …)`；catch `ToolBatchExecutionError` 后回填 `partial.additionalContexts` 再 `throw error.cause`（`:598-607`）。
- `dsh-subagent` 等包源码按模块拆分（打包产物单文件 → `src/manager.ts` 等源码模块），行为不变；`dsh-tool-bash` 文件头改写（"every call" → "every local call"，Job 语义不变）。

### 8.2 自 dsh-v0.4.0-alpha.1：`agent/request-finish` 取代 `agent/request-error`

- `agent/request-error` 移除，`agent/request-finish` 取代（`DSH/packages/core/agent/src/runtime-types.ts:443-459`）：每次模型请求尝试结束
  （不论成败）都交给监听器裁决，retry 动作可带 `beforeResend`。git tag 佐证：dsh-v0.3.0-rc.5 及更早的 tag 均无该事件；
  upgrade-guide 以 v0.3.0-rc.4 条目归档（`DSH/docs/upgrade-guide/v0.3.0-rc.4/agent-request-finish-event/guide.zh.md`）。
  "成功 step 最多一条 message"不变（被 retry 丢弃的未失败尝试记为 `assistant/attempt`）。
- `agent/request` hook 仍在但已 `@deprecated`（`DSH/packages/core/agent/src/runtime-types.ts:424-439`）。
- Cordis：`dispatch.emit` 仍逐监听器隔离、不等待返回值，注释明说**故意不跟** Cordis `ctx.emit()` 的 AggregateError 变更
  （`DSH/packages/core/agent/src/dispatch.ts:104-121`）；`session/event` 观察者同样自行隔离（`DSH/packages/core/session-store/src/index.ts:62-80`）。
  仓库 vendor 的 cordis（4.2.2-alpha.3）：一次 dispatch 中被前序监听器注销的监听器不再执行
  （`DSH/vendor/cordis/src/events.ts:207-216`）；`ctx.on(..., { prepend: true })` 仍支持（`:122-126`）。
