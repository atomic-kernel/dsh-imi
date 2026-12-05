# 输出状态机、FIFO 与发送

> 实现设计；对外行为见 [完整块与输出顺序](../requirements/output-flow.md)。
> 核心事件依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)。
> 异步事件依据见 [DSH 异步消息](../research/dsh-async-events.md)。
> 发送并发、backend FIFO 与失败语义见 [backend 合同](backend-contract.md)。
> 2026-12-05：按临时零间隔、审批/问答、idle 强制恢复、N status-only footer 更新。

## 1. 事件源与触发接口

### 1.1 事件

| 事件 | 用途 |
|---|---|
| `session/event` `assistant/message` | 创建 A；满足条件时标记目标 A |
| `session/event` `assistant/attempt` | 创建 E；从 `stream` 取 reasoning/text |
| `session/event` `tool/call` | 吸收进 A，或创建 B；记录 callId 元数据 |
| `session/event` `tool/result` | 按 callId/`rec.block` 追加到 A/B；已关闭块的结果创建 C |
| `session/event` `step/start` | drain A/B；生效 0 时 flush，>0 时确保 timer；ttft 的 t0 |
| `session/event` `turn/start` | 触发 userZero；drain + flush 上一 turn；清 call registry |
| `session/event` `turn/end` | 不动作；让 idle 或下一个 `turn/start` 处理 |
| `session/event` `request/context` | ctx/window 指标；见 [状态与底栏](../requirements/status-footer.md) |
| `agent/status` `running → idle` | 强制重置 interval 原因；关闭 A/B；flush idle 或发 D |
| `agent/status` `idle → running` | 只更新 status，不发气泡 |
| `session/event` `user/message` source `user` | 若 message id 在 `pendingAnchors`，视为用户消息进入 agent 的锚点；不显示 |
| `session/event` `user/message` 异步 source | 创建 N；status-only footer；直接发送 |
| `session/event` `user/message` 其他 source | 忽略 |
| `session/event` `agent/inbox/spliced` | 不直接显示；诊断/去重；不参与锚点 |
| `agent` `agent/inbox/discarded` | 移除对应 `pendingAnchors`；不显示 |
| `session/event` `job/settled` | log-only；不显示，不创建气泡 |
| `agent` `agent/error` | 实时错误文本；不进入 FIFO |
| `agent` `agent/created` / `agent/disposed` | 主 agent pin、替换/退出时重置输出状态 |

- 只处理当前活动会话和主 agent；子 agent 的 session 不进入这条流水线。
- 插件晚加载时从 `ctx.agents.list()` seed 当前主 agent；只处理 attach 之后的 live 事件，不重放历史。
- `session/event` 和 `agent/status` 都是同步回调链；处理函数里不要 `await` 后再发送。
- `agent/status` 用 `{ prepend: true }`，避免其他 listener 在 idle 回调里重入 `followup()` 导致 idle 气泡晚发送。
- 异步消息可以出现在核心 turn 文法之外，不能套用 `tool/result → idle` 的顺序假设。

### 1.2 Core 触发接口

输出状态机对外暴露以下同步接口：

```text
onUserInput(messageId)           // imi_core_input 判定为非命令用户消息时
onUserAnchorDiscarded(messageId) // 该消息进入 agent 前被丢弃/取消/投递失败
onInteractionStart() -> token    // 审批/问卷提示真正展示、需要用户输入时
onInteractionEnd(token)          // 回答、取消、超时、fail-closed
setOutputInterval(sec)           // /output-interval
resetOutputState()               // /new、/resume、主 agent 替换、插件退出
```

- `onUserInput` 必须在 `agent.followup/steer` **之前**调用，且传入同一条 `UserMessage` 的 id；不能先投递后注册。
- 这里的 `messageId` 是核心自己创建/投递的 DSH `UserMessage` id，不是 IM 平台 message id；核心仍不知道平台 sender、群/私聊和输出点。
- 若现有 core 只传纯文本，需要改成先 `createUserMessage` 拿 id 再 `followup/steer`；否则无法匹配锚点。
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
  deadline, timer, closed,
  targetGeneration?,          // 仅当 A 是目标 A 时设置
}

B = {
  kind: 'tool', callId, name, argsRaw, callTime,
  resultText, resultTime, isError, meta?,
  deadline, timer, closed,
}

C = { kind: 'result', callId, name?, argsRaw?, resultText, resultTime, isError, meta?, closed: false }

E = { kind: 'attempt', turn, step, reasoningText, text, closed: false }

N = { kind: 'async', source, text, footerStatus: 'running' }

D = { kind: 'status', status: 'idle' }

FifoItem = { text, targetGeneration? }

OutputFifo = {
  items: FifoItem[],          // 已渲染；A/B/C/E 的指标 footer 在 flush 时生成
  flushTimer,                 // 生效 interval > 0 的一次性定时器
}

IntervalState = {
  configuredSec,              // /output-interval 设置值
  generationCounter,          // 单调递增，用于目标 A 失效
  userZero: {
    active,
    generation,
    pendingAnchors: Set<MessageId>,
    targetAId: string | null,
  } | null,
  interactionZero: boolean,   // 审批/问卷原因
  interactionGeneration,      // 交互 token；reset/idle 后旧 token 失效
  // effectiveSec 派生，不单独存储
}

OutputState = { closed }      // 插件退出后不再发送
```

- `effectiveSec() = (userZero?.active || interactionZero) ? 0 : configuredSec`。
- `openBlocks` 只包含 A/B，按创建顺序排列。
- C/E 创建后立即关闭；N/D 直接发送，不进入 `openBlocks`。
- A/B/C/E 都进入 `OutputFifo`；N、实时命令、状态提示绕过 FIFO。
- A/B/C/E 的指标 footer 在 flush 时生成；N 的 status-only footer 在 N 生成时确定；D 无 footer。
- 不再使用 `flushNext`。

## 3. callId 登记

```text
CallRecord = { callId, name, argsRaw, turn, step, block: A | B | null }
```

- `assistant/message` 到达时，从 content 的 tool-call block 预登记 `callId → name/args`。
- `tool/call` 到达时按 callId 找记录；没有就创建；吸收进 A 或创建 B 时，把 `rec.block` 指向这个具体块（不能只记 `'A'`/`'B'`）。
- `tool/result` 用 `data.message.source.callId ?? data.message.toolCallId` 查记录，再用 `rec.block` 找具体块；不能拿“当前打开的 A/B”代替，因为多个 B 可以同时开放。
- A 的结果还要求 `rec.turn/step` 与 A 的 turn/step 匹配，避免跨 step 串结果。
- 记录保留到本轮结束（idle 或 `turn/start`），用于识别晚到结果；之后清理。
- 没有 callId 或查不到记录：孤立 result，只 `logger.warn`，不产生气泡。
- 孤立 result 不影响 A 的窗口，也不触发 A 提前关闭。

## 4. 完整块处理

### 4.1 A：assistant/message

```text
A = createAssistantBlock(message)
预登记 content 里的 tool-call callId
openBlocks.push(A)

if interval.userZero?.active
   && interval.userZero.pendingAnchors.size === 0
   && interval.userZero.targetAId == null:
    A.targetGeneration = interval.userZero.generation
    interval.userZero.targetAId = A.id

if toolSettleDelayMs == 0:
    pushComplete(close(A))
else:
    A.deadline = now + toolSettleDelayMs
    A.timer = setTimeout(() => pushComplete(close(A)), toolSettleDelayMs)
```

- A 的内容只取 reasoning/text；多个 reasoning 合并为一个思考段 + `thinkingMs`；多个 text 按顺序合并。
- 渲染顺序固定为：思考段、正文、按发生顺序追加的 tool segments。
- 即使 message 没有 tool-call，也创建 A 并启动窗口；它会被 idle、step/start、turn/start 或超时关闭。
- A 没有 reasoning/text，也没有吸收到工具段时，关闭阶段丢弃。
- 目标 A 只在 `pendingAnchors` 为空且当前 userZero 还没有目标时选出；`targetGeneration` 是失效令牌。
- 关闭目标 A 时如果渲染为空：清掉 `targetAId`，让锚点后的下一条 A 成为目标；不恢复 interval。
- 目标 A 被新触发失效后仍然可能发送，但 `targetGeneration` 不匹配当前 generation，flush 不会因此恢复 interval。

### 4.2 tool/call

```text
rec = registry.get(callId) ?? createRecord(...)
if A 开放 && rec.turn/step == A.turn/step && now < A.deadline:
    rec.block = A
    A.toolSegments.push({ kind: 'call', rec })
else:
    if A 开放 && now >= A.deadline: pushComplete(close(A))
    B = createToolBlock(rec)
    rec.block = B
    openBlocks.push(B)
    if toolSettleDelayMs == 0:
        pushComplete(close(B))
    else:
        B.deadline = now + toolSettleDelayMs
        B.timer = setTimeout(() => pushComplete(close(B)), toolSettleDelayMs)
```

- 吸收判断用 A 的 deadline，不依赖 timer 回调先后。
- 窗口内多个 call 都吸收；窗口外每个 call 独立成 B。
- 串行/独占工具的后一个 `tool/call` 晚于 A 窗口，是 B 的正常来源。
- `toolSettleDelayMs` 不受 interval 原因影响。

### 4.3 tool/result

```text
rec = registry.get(callId)
if rec == null:
    logger.warn('orphan tool/result', { callId, turn, step })
    return

block = rec.block
if block is A && block 开放 && rec.turn == block.turn && rec.step == block.step:
    if now < block.deadline: block.toolSegments.push({ kind: 'result', rec })
    else:
        pushComplete(close(block))
        pushComplete(createC(rec))       // C 立即进 FIFO/flush
else if block is B && block 开放:
    if now < block.deadline:
        block.result = result
        pushComplete(close(block))
    else:
        pushComplete(close(block))
        pushComplete(createC(rec))
else:
    pushComplete(createC(rec))
```

- A 的 result 在窗口内追加；A 已关闭、窗口已过或不属于该 A 的 turn/step 则走 C。
- B 的 result 到达即关闭 B；B 已关闭或窗口已过则走 C。
- `rec.block == null`（预登记但 call 从未启动）按 C 发送，使用预登记元数据。
- 查不到 callId 的孤立 result 不发送，只告警。
- C 的文本为空时渲染 `（无输出）`。

### 4.4 assistant/attempt

```text
E = renderAttempt(attempt.stream)
if E 有 reasoning/text: pushComplete(E)
else: skip
```

- E 不创建 timer，不进入 `openBlocks`，不吸收工具，不单独折 idle。
- E 不参与目标 A，也不改变 interval 原因。
- 生效 interval 0 下 E 立即 flush；>0 下 E 进入 FIFO，可能被聚合。
- E 的块生命周期不变；聚合 footer 仍可能由 idle 触发，但 E 本身不单独承担 idle 折叠。

## 5. Interval 状态机与 OutputFifo

### 5.1 原因、生效值与目标 A

```text
effectiveSec():
    return (interval.userZero?.active || interval.interactionZero) ? 0 : interval.configuredSec
```

- 原因可以叠加，只要有一个为 0，生效 interval 就是 0。
- `configuredSec` 只由 `/output-interval` 修改；`onUserInput`、`turn/start`、交互开始/结束、idle 都不改配置值。

```text
activateUserZero(opts):
    u = interval.userZero
    if u?.active:
        u.generation = ++interval.generationCounter
        u.targetAId = null
    else:
        interval.userZero = {
            active: true,
            generation: ++interval.generationCounter,
            pendingAnchors: new Set(),
            targetAId: null,
        }
        u = interval.userZero
    if opts?.pendingAnchor:
        u.pendingAnchors.add(opts.pendingAnchor)
    cancelFlushTimer()
```

- 每次用户输入或 `turn/start` 都让 generation 前进，使旧目标 A 失效。
- `pendingAnchors` 在 active 状态下保留；新触发不会丢掉尚未进入 agent 的用户消息。
- `clearUserZero()`：把 `userZero` 置空；interaction 原因不受影响。
- `resetIntervalReasons()`：`userZero = null`、`interactionZero = false`、`interactionGeneration++`（旧交互 token 失效）、取消 output timer；不改 `configuredSec`。

```text
applyEffectiveInterval(status):
    cancelFlushTimer()
    if effectiveSec() == 0:
        flush(status)
        // flush 可能发送目标 A，使 userZero 清空
        if effectiveSec() > 0 && fifo.items.length > 0:
            ensureFlushTimer()
    else if fifo.items.length > 0:
        ensureFlushTimer()
```

- `applyEffectiveInterval` 用于交互开始/结束、`/output-interval` 设置后和用户输入激活；`turn/start` 先 drain 再 flush，见 5.4/5.5。
- flush 后要重新读 `effectiveSec()`：目标 A 可能刚刚清除 userZero，interaction 可能仍使生效值为 0。

### 5.2 OutputFifo、pushComplete 与 flush

```text
pushComplete(item):
    if item == null || item.text empty: return
    fifo.items.push(item)
    if effectiveSec() == 0:
        flush(status)
    else:
        ensureFlushTimer()

flush(flushStatus):
    cancelFlushTimer()
    if fifo.items.empty: return false
    batch = fifo.items.splice(0)
    text = batch.map(item => item.text).join('\n\n')
    sendText(text + footer(flushStatus, metrics.latest()))

    if interval.userZero?.active:
        targetSent = batch.some(item =>
            item.targetGeneration === interval.userZero.generation)
        if targetSent:
            clearUserZero()
            // interaction 仍 active 时为 0；否则恢复配置值。
            if effectiveSec() > 0 && fifo.items.length > 0:
                ensureFlushTimer()
    return true

ensureFlushTimer():
    sec = effectiveSec()
    if sec <= 0 or fifo.flushTimer or fifo.items.empty: return
    fifo.flushTimer = setTimeout(() => {
        fifo.flushTimer = undefined
        flush('running')
    }, sec * 1000)
```

- 目标 A 在 `sendText` 之后才算“发送”；清除目标原因发生在 `sendText` 调用之后。
- 只有 generation 匹配的 `targetGeneration` 才恢复；旧目标在 FIFO 里也不会误恢复。
- 清除 userZero 时通常 FIFO 已空；若仍有剩余项且生效值 >0，启动 timer（防御性，和 `applyEffectiveInterval` 的规则一致）。
- `flush` 不负责启动 timer；需要的地方由 `applyEffectiveInterval`/`pushComplete`/`step/start` 调用 `ensureFlushTimer`。
- 指标 footer 只为 A/B/C/E 生成；N 不走这里。

### 5.3 close、drain 与 step/start

```text
close(block):
    if block.closed: return null
    block.closed = true
    cancel(block.timer)
    remove from openBlocks
    rendered = render(block)
    if rendered empty:
        if block.kind == 'assistant' && block.id == interval.userZero?.targetAId:
            interval.userZero.targetAId = null   // 空目标 A 跳过，等下一 A
        return null
    item = { text: rendered }
    if block.kind == 'assistant' && block.targetGeneration != null:
        item.targetGeneration = block.targetGeneration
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

- `step/start` 在生效 >0 时也必须确保 FIFO 有 timer；旧设计只 drain，FIFO 原本为空时没有 timer，drain 进来的块会一直等。
- 生效 0 时边界块立即 flush，不允许跨 step 聚合。
- 目标 A 可能在 drain 批次中；flush 时按 `targetGeneration` 判定。
- A/B 的 timer 取消，块按创建顺序进入 FIFO。
- `drainOpenBlocks` 遍历 `openBlocks` 快照；`close` 会从 `openBlocks` 删除，不能边遍历边删。

### 5.4 用户输入

```text
onUserInput(messageId):
    activateUserZero({ pendingAnchor: messageId })
    applyEffectiveInterval(status)   // 激活 flush，不恢复临时零间隔
```

- 临时零间隔从 `imi_core_input()` 判定为非命令消息时开始，不是从消息真正进入 agent 开始。
- 目标 A 的锚点是该消息被写成 `user/message` 的事件；在它进入 agent 前产生/发送的 A 不算目标。
- 激活时先让旧目标失效（generation 前进），再 flush FIFO；即使 FIFO 里有旧 A，也不恢复。
- 不关闭 A/B；它们稍后关闭时再走 `pushComplete`。
- 用户消息的 id 由 core 在 `agent.followup/steer` 前传入；不能在投递后补注册。

锚点满足：

```text
on session/event user/message:
    if source.kind == 'user'
       && interval.userZero?.active
       && interval.userZero.pendingAnchors.delete(message.id):
        // 锚点已满足；不立即选目标，等该 step 的 A 创建时选
```

- 目标 A 只在 `pendingAnchors.size === 0` 时选；多个用户消息时，等所有仍等待的消息锚点都满足。
- 消息在进入 agent 前被 pre-step reject、claim 后丢弃、投递失败时，core 调 `onUserAnchorDiscarded(messageId)`；`agent/inbox/discarded` 也可移除。
- 消息锚点被丢弃后，不追溯已经产生的 A；之后的第一个 A 重新成为目标。
- 如果消息永远没有进入 agent，idle/reset 会强制清除等待。
- 会话创建/投递失败时，core 调 `onUserAnchorDiscarded`；若失败后没有 agent 可供后续 `assistant/message`，core 在失败处理里调 `resetOutputState`，避免临时零间隔残留。

### 5.5 `turn/start`

```text
on session/event turn/start:
    activateUserZero()
    warnIfOpenB()
    drainOpenBlocks()
    flush('running')          // 激活 flush，不恢复临时零间隔
    clearCallRegistry()
```

- 每个主 agent 的 `turn/start` 都是新触发：generation 前进，旧目标失效。
- 用户消息的 `pendingAnchors` 保留；目标 A 必须晚于这些锚点。
- 激活 flush 不恢复：旧目标 A 的 `targetGeneration` 已不匹配。
- 新 turn 的第一条 A 在无 pending 锚点时成为目标；有 pending 锚点时，等锚点进入后的第一条 A。
- 异步消息唤醒产生 `turn/start` 时，N 不恢复；新 turn 的目标 A 恢复。
- `turn/end` 不 flush；最后一个 turn 留给 idle 折 footer。

### 5.6 `turn/end`

- 不关闭 A，不 flush，不发气泡。
- 如果后面是 `turn/start`，由它 drain + flush。
- 如果后面是 idle，由 idle 折 footer。
- `turn/end` 错误文本走实时输出，不进入 A 的窗口。

### 5.7 idle

```text
on running -> idle:
    status = 'idle'
    resetIntervalReasons()     // 清除 userZero/anchors/target、interaction；取消 output timer
    cancelOutputTimers()       // A/B 的 0.5s，不动审批/问卷
    hadB = openBlocks.some(b => b.kind == 'tool')
    if hadB: logger.warn('tool block still open at idle', ...)
    drainOpenBlocks()          // 关闭 A/B 入 FIFO，不自动 flush
    cancelFlushTimer()

    if hadB:
        flush('running')       // B 异常：不能拿 idle footer
        sendText(D)
    else:
        if !flush('idle'):
            sendText(D)

    clearCallRegistry()
```

- idle 强制恢复：无论目标 A 是否已经发送、flush 是否包含目标 A，都在 idle 时清除所有临时零间隔原因。
- idle 先 reset 再 drain/flush；目标 A 的 tag 仍在 FIFO 项里也不会恢复（userZero 已空）。
- 正常 idle 时没有开放 B；`hadB` 是异常防御。
- 如果只有 A 开放：A 入 FIFO，flush idle；FIFO 非空，不发 D。
- 如果 FIFO 已有完整块：flush idle，不发 D。
- 如果关闭后 FIFO 为空：发 D。
- 如果 A+B 都开放（异常）：全部 running 入 FIFO，flush running，再发 D。
- D 只保证是本轮 turn 输出最后；异步 N 可以出现在 D 之后。
- 每个 run 恰好一个 idle 提示：`flush('idle')` 成功或 D。
- 维护（compaction）期间 public status 保持 idle，但不发 `running → idle`；因此本状态机不在维护开始时强制恢复，临时零间隔保持到下一次 `turn/start` 或目标 A。

### 5.8 `/output-interval`

```text
setOutputInterval(sec):
    configuredSec = sec
    applyEffectiveInterval(status)
```

- 只改配置值，**不清除** userZero/target/anchors 或 interactionZero。
- 设置后按当前生效 interval 处理 FIFO：
  - 生效 0：取消 timer，flush 当前 FIFO；仍在 0.5s 窗口的 A/B 不强制关闭。
  - 生效 >0：取消旧 timer；不立即 flush；FIFO 非空时按新间隔启动 timer。
- 如果生效 0 的 flush 恰好发送了目标 A，按 target 规则清除 userZero；如果 interaction 仍 active，继续保持 0；否则使用新的配置值。
- 命令回复本身走实时输出，进入发送序列；不进入 FIFO。命令回复在 `setOutputInterval` 之后发送。

### 5.9 审批/问卷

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

- 审批/问卷提示真正展示、需要用户输入时开始；自动允许的审批不经过这里。
- 开始时不设置目标 A，也不改 userZero；如果 flush 发送了已有目标 A，按 target 规则清除 userZero，interaction 仍保持 0。
- 结束条件：回答、取消、超时、fail-closed。
- 结束时清除 interaction；如果 userZero 仍 active，继续保持 0，`apply` 会 flush FIFO（可能发送目标 A）；否则恢复配置值，FIFO 非空则启动 timer。
- 结束 flush 如果发送了目标 A，目标原因清除后要再次重算生效值。
- 回答本身不触发 `onUserInput`；它是交互答案，不是新的模型用户消息。
- 多个原因可叠加：只要 userZero 或 interaction 有一个为 0，生效值就是 0。
- 交互提示本身走实时输出；`onInteractionStart` 的 flush 是显式例外，不是提示在 flush。
- 会话切换、agent 替换或 idle 强制恢复会清除 interaction 并让 `interactionGeneration` 前进；core 必须先 settle/cancel 当前交互，reset/idle 后不得再为旧交互调用 `onInteractionStart`/`onInteractionEnd`。旧 end 因 token 不匹配被忽略；旧 start 不是 token 能区分的，必须由 core 过滤。
- `onInteractionEnd` 幂等：token 匹配但 `interactionZero` 已清除时直接返回，避免重复 flush/timer。
- 交互提示、排队、超时与 `/esc` 见 [审批与问卷](../requirements/interactions.md)。

### 5.10 会话切换与主 agent 替换

```text
resetOutputState():
    cancel A/B timers
    openBlocks = []
    fifo.items = []
    cancelFlushTimer()
    interval.userZero = null
    interval.interactionZero = false
    interval.interactionGeneration++
    callRegistry.clear()
    mainAgent = null
    // configuredSec 保留；发送序列不改
```

- `/new`、`/resume`、主 agent 替换、插件退出时调用。
- 旧会话的开放块、FIFO、锚点、目标 A、交互原因全部丢弃，不混进新会话。
- 已经调用 `send` 的旧气泡不能撤回；backend 会按调用顺序先发完，新会话输出排在后面。严格“切换前先排空发送”属于 core 的切换流程，不在输出状态机内。
- `agent/created`：如果已有不同的主 agent，先 `resetOutputState()` 再 pin；`mainAgent` 为空时只 pin，不 reset（首次创建或 `/new`/`/resume` 已由 core reset，避免清掉 `onUserInput` 刚激活的 userZero）。
- `agent/disposed`：只有 disposed 是当前主 agent 时才 reset/unpin；旧 agent 的 disposed 忽略。
- `resetOutputState` 让 `interactionGeneration` 前进并使当前 interaction token/原因失效；旧交互 end 因 token 不匹配被忽略。
- `resetOutputState` 同时清空主 agent pin；新 `agent/created` 重新 pin；旧 agent 的 status/session 事件不再匹配。
- `/new`/`/resume` 的 reset 必须在 `onUserInput` 之前；不要依赖 `agent/created` 在输入之后 reset。
- `/resume` 的历史回放不经过输出状态机；reset 后只处理 attach 之后的 live `session/event`。
- 插件退出/backend stop 时设置 `output.closed = true`；之后 `sendText` 只记日志。`resetOutputState` 本身不置 closed（会话切换后仍要发送新会话）。
- 新会话的第一条 `turn/start` 会重新触发 userZero。

## 6. 异步消息 N

### 6.1 来源与过滤

- 监听 `session/event` `user/message`，按 `source.kind` 过滤：
  - 显示：`tool-jobs`、`agent-message`、`team-message`、`webhook`、`schedule`；
    `subagent-settled` 仅在 `/show-subagent-result` 为 on（默认 on）时显示
  - 忽略：`user`、`user-approval`、`agent-instructions`、`runtime-context`、`time-context`、`skill-catalog`、`model-selection`、`plan-mode` 等
- `source.kind === 'user'` 且 id 在 `pendingAnchors` 时，只处理锚点，不显示。
- `job/settled` 是 log-only，不显示；后台任务完成用 `tool-jobs` 通知。
- 不处理 `agent/inbox/spliced.inserted` 的展示；以 `user/message` 为准，避免同一条消息发两次。
- `spliced` 可用于诊断/去重，不参与 A/B/C/E/D，也不参与锚点。

### 6.2 输出

```text
on async user/message:
    if source not in whitelist: return
    text = renderAsyncNotice(message)   // 最多 20 行，超出追加 …
    if text empty: return
    sendText(text + statusSuffix('running'))   // status-only，不进 FIFO
```

- N 立即调用 `sendText`；不经过 `pushComplete`/`flush`。
- N 末尾固定追加 status-only footer `running`（如 `\n\n· running`），不含 ctx/tps/ttft。
- `running` 是 N 生成时的快照，不是投递/阅读时的实时状态；不要在 N 回调里读 live `agent.status`。
- N 文本最多 20 行，超出追加 `…`；文本为空时不发送，也不单独发送 footer。
- N 不改变 interval/FIFO/timer/target；不恢复 userZero/interaction；不消耗目标 A。
- N 可以插到待聚合正文前面，也可以在 D 之后。
- 标签、格式与 `/show-subagent-result` 规则见 [工具与渲染](../requirements/tools-and-rendering.md) 的异步通知部分。
- 不显示 `job/settled`；若 profile 未挂 `dsh-tool-jobs`，就没有面向模型的 job 完成通知，不要伪造。

## 7. 实时命令、状态提示与错误

- `/status`、审批/问卷提示、错误文本等实时输出不进入 FIFO。
- 实时输出直接 `sendText(text + footer(status, metrics.latest()))`。
- 实时输出不 flush FIFO，不改变 userZero/interaction/target；可能插到待聚合正文前面。
- 插话成功、`[插话] 未送达`、`[插话] 未送入`、`/esc` 确认、`[压缩摘要]` 等状态提示：
  - 直接 `sendText(text)`，不带 footer；
  - 不进入 FIFO，不参与 A/B/C/E/D 的聚合或顺序判定；
  - 不改变 interval 原因，也不消耗目标 A。
- 例外：
  - `/output-interval`：`setOutputInterval` 按生效 interval 处理 FIFO（见 5.8），命令回复随后实时发送。
  - 审批/问卷：`onInteractionStart`/`onInteractionEnd` 会 flush FIFO（见 5.9）；交互提示本身随后实时发送。
- `agent/error`、`turn/end` 错误文本走实时输出，不进入 A 的窗口，不改变 interval 原因。
- 审批/问卷提示发送失败：交互按 fail-closed 结束（见 [审批与问卷](../requirements/interactions.md)），不等到超时；该结束仍按 5.9 清除交互原因。
- `turn/end` 只有 `error` 原因发一条带 footer 的 `[错误] <文本>`；文本为空时用 `[错误] 当前回合失败。`；`aborted`、`max-tokens`、`blocked` 不额外发气泡。
- 发送失败提示 `[发送失败] 消息未送达。` 不带 footer；可能排在之后已发出的输出后面；自身失败只记日志。
- 状态变更 D 也不进 FIFO，但在 idle 的 flush 之后发送。
- 长文本由 backend 分条；footer 由核心渲染在逻辑消息末尾，backend 负责放在最后一条物理气泡。

## 8. 发送

```text
sendText(text):
    if output.closed: return
    let pending
    try:
        pending = imi_backend_send(text)
    catch (error):
        logger.warn('send threw', { error })
        onSendFailed(text)
        return
    void Promise.resolve(pending)
        .then(ok => { if (!ok) onSendFailed(text) })
        .catch(error => {
            logger.warn('send threw', { error })
            onSendFailed(text)
        })

onSendFailed(text):
    logger.warn('send failed', { text })
    if output.closed: return
    if isFailureBubble(text): return
    sendText('[发送失败] 消息未送达。')
```

- 所有 A/B/C/E/D/N、命令回复、错误文本、插话成功/`/esc` 确认/压缩摘要等状态提示
  都直接调用 `imi_backend_send`；核心不维护发送队列，也不等待上一条 `send`。
- `send` 允许并发；backend 内部 FIFO 保证物理气泡顺序 == `send` 调用顺序。
- footer 在调用 `send` 前已经渲染。
- 失败气泡作为一次新的 `send` 发出，可能排在之后已发出的输出后面；不保证紧邻原消息。
- 失败气泡自身失败只记日志；不递归、不重试、不重放。
- 核心已 closed 时只记日志，不再发失败气泡。
- 核心不对 `send` 计时，不加自己的超时。
- 详细合同见 [backend 合同](backend-contract.md)。

## 9. 竞态与顺序

- **目标 A vs 新触发**：用户输入/`turn/start` 先让 generation 前进、`targetAId = null`，再 drain/flush；旧目标 A 即使被这次 flush 发出，`targetGeneration` 也不匹配，不恢复。
- **目标 A vs interaction 开始/结束**：interaction 不改变 generation；flush 若包含目标 A，按 target 规则清除 userZero；interaction 仍 active 时保持 0。
- **目标 A vs `/output-interval`**：不清除 userZero；如果生效 0，命令 flush 可能发送目标 A；清除后如果还有 interaction 则继续 0，否则用新配置值。
- **目标 A vs idle**：idle 先 resetIntervalReasons，再 drain/flush；目标 A 只拿到 idle footer，不再恢复。
- **目标 A vs 空块**：目标 A 渲染为空时清 `targetAId`，等锚点后的下一条 A；不恢复。
- **idle vs 0.5s timer**：idle 先到则取消 timer 并 drain；timer 先到则块已入 FIFO。两种都只产生一个 idle 提示。
- **interval timer vs 原因变化**：interaction 开始/结束、`/output-interval` 先取消 timer，再按新的生效值 flush 或重启 timer。
- **turn/start vs idle**：`turn/start` 先到说明还有下一 turn，flush running；idle 随后处理当前 FIFO。
- **用户输入 vs turn/start**：两者都走 `activateUserZero`；每次 generation 前进，pending 锚点保留；目标 A 必须晚于所有仍等待的锚点。用户输入激活 flush 可能发出旧目标，不恢复。
- **interaction 结束 vs 目标 A**：结束清除 interaction；userZero 仍 active 时继续保持 0，`apply` flush 可能发送目标 A；发送后重算，无其它原因才恢复配置值。
- **idle 强制恢复**：清除所有原因和 pending 锚点；下一个 `turn/start` 重新开始。
- **不要 `await` 后再发送**：所有 close/render/push/flush 在同一同步回调里完成。
- **B 异常开放**：idle 时 running flush + D + warning；不能拿 idle footer。
- **D 最后**：只在本轮 A/B/C/E 之后；N 和后续实时输出可以在 D 之后。
- **异步 N**：只过滤/告警，不改变 interval、FIFO 或目标；N 与 idle 标记的 `send` 调用顺序按事件顺序，物理顺序由 backend 保证。
- **孤立 result**：只告警，不发气泡。
- **会话切换**：resetOutputState 丢弃未发送的 FIFO/开放块；已调用 `send` 的旧气泡按 backend FIFO 先发完。
- **旧交互结束 vs 新会话**：reset/idle 已清除 interaction 并让 generation 前进；旧 `onInteractionEnd(token)` 因 token 不匹配被忽略，不能在新会话上重新 apply 或启动 timer。
- **首次创建 vs onUserInput**：首个主 agent 创建时 `mainAgent` 为空，只 pin 不 reset；`/new`/`/resume` 的 reset 必须在 `onUserInput` 之前，避免清掉刚激活的 userZero。
- **维护（compaction）**：不发 `running → idle`，不触发 idle 强制恢复；下一次 `turn/start` 更新目标。

## 10. 不变量

1. A/B/C/E 的指标 footer 只在 flush 时生成一次；N 的 status-only footer 在 N 生成时确定；D 无 footer。
2. `effectiveSec = 0` 当且仅当 userZero active 或 interactionZero；否则等于 `configuredSec`。
3. 目标 A 是触发后第一条在 `pendingAnchors` 为空时创建的 A；通过 `targetGeneration` 失效旧目标。
4. 用户输入/`turn/start` 的激活 flush 永不恢复临时零间隔；目标失效发生在 flush 之前。
5. 目标 A 发送后清除 userZero；interaction 仍 active 时继续 0；interaction 结束保留仍 active 的 userZero。
6. `/output-interval` 只改 `configuredSec`，不清除 userZero/interaction/target/anchors。
7. `running → idle` 强制清除所有 interval 原因、pending 锚点和目标；恢复配置值。
8. N/D/实时命令/状态提示不恢复临时零间隔；N 不消耗目标 A，不带指标 footer。
9. 每个 turn 的第一条 A 在生效 0 下立即 flush；无 pending 锚点时它成为目标，有 pending 时目标顺延。
10. 所有输出按事件顺序调用 `send`；物理顺序由 backend FIFO 保证。
11. 查不到 callId 的 result 不产生气泡；A 的结果还要匹配 turn/step。
12. 会话切换/主 agent 替换时丢弃未发送的输出状态；新会话输出不继承旧锚点/目标/交互原因。
13. footer status 由 flush 参数或 N 生成时快照决定，不在发送时重读。
14. 不再有 `flushNext`；生效 interval 与 userZero/interaction 是唯一的 flush 时机来源。
15. 交互原因用 `interactionGeneration`/token 标识；reset/idle 使旧 token 失效，重复 end 幂等。

## 11. 验证

至少覆盖：

- 用户消息在 `imi_core_input` 激活 0；锚点到达前产生的 A 不恢复；锚点后第一条 A 发送后恢复。
- 插话排队/未进入 agent 期间保持 0；进入前丢弃时锚点失效。
- `turn/start` 激活 0；异步唤醒的 N 不恢复；新 turn 第一条可发送 A 恢复。
- 用户输入与 `turn/start` 连续发生：generation 前进、pending 保留、旧目标不恢复。
- interaction 开始 flush 并进入 0；结束恢复；结束与目标 A 交错时继续 0 到目标 A，再重算。
- idle 强制恢复，即使目标 A 尚未发送。
- `/output-interval` 在临时零间隔中修改配置不清除原因；结束后使用新配置值。
- 目标 A 为空/丢弃时继续等锚点后的下一条 A。
- N 的 status-only footer；N 不恢复 interval；N 最多 20 行；`/show-subagent-result` off 时 `subagent-settled` 不显示。
- callId 精确绑定：多个 B 同时开放时结果落到正确块；A 的结果跨 turn/step 不串。
- 插话成功、`[压缩摘要]`、`[发送失败]` 走实时旁路，不带 footer。
- 慢 `send` 不改变调用顺序；失败气泡不重放；物理顺序由 backend 保证。
- 会话切换丢弃未发送状态；已调用 `send` 的旧气泡先发完。
- 首次创建主 agent 不重置 `onUserInput` 刚激活的 userZero；`/new`/`/resume` 的 reset 发生在输入之前。
- reset 清空主 agent pin；旧 agent 的 status/session 事件不再进入输出状态机。
- 插件晚加载/`/resume` 只 seed live 主 agent，不重放历史输出。
- reset/idle 后旧 interaction token 的 end 被忽略；重复 end 幂等，不重复 flush/timer。
- 维护（compaction）不产生 `running → idle`，不触发 idle 强制恢复；下一次 `turn/start` 更新目标。

## 12. 相关文档

- [完整块与输出顺序](../requirements/output-flow.md)：对外行为。
- [状态与底栏](../requirements/status-footer.md)：footer 与指标。
- [工具与渲染](../requirements/tools-and-rendering.md)：工具文本、异步通知标签与截断。
- [命令与配置](../requirements/commands-and-config.md)：`/output-interval`、`/show-*`。
- [输入、插话与 `/esc`](../requirements/input-turn-control.md)：插话成功/未送达、`/esc`。
- [审批与问卷](../requirements/interactions.md)：交互提示、答案、超时、`/esc`。
- [backend 合同](backend-contract.md)：发送并发、backend FIFO、失败语义。
- [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)：核心事件文法。
- [DSH 异步消息](../research/dsh-async-events.md)：job/subagent/inbox 事实。
