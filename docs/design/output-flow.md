# 输出状态机、FIFO 与发送

> 核心设计（FIFO/流控）；用户可见行为见 [完整块与输出顺序](../requirements/output-flow.md)。
> 核心事件依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)。
> 异步事件依据见 [DSH 异步消息](../research/dsh-async-events.md)。
> 工具最终文本格式见 [工具与渲染](../requirements/tools-and-rendering.md)。
> 需求定义见 [需求定义记录](../requirements/definitions.md)。

## 1. 事件源

| 事件 | 用途 |
|---|---|
| `session/event` `assistant/message` | 创建 A；reasoning/text 渲染，tool-call block 只做 callId 预登记 |
| `session/event` `assistant/attempt` | 创建 E；从 `stream` 取 reasoning/text |
| `session/event` `tool/call` | 吸收进 A，或创建 B；记录 callId 元数据 |
| `session/event` `tool/result` | 按 callId 追加到 A/B；已关闭块的结果创建 C |
| `session/event` `step/start` | 关闭 A/B 入 FIFO；不 flush；ttft 的 t0 |
| `session/event` `turn/start` | 关闭 A/B 入 FIFO；flush 上一 turn；清 call registry |
| `session/event` `turn/end` | 不动作；让 idle 或下一个 `turn/start` 处理 |
| `session/event` `request/context` | ctx/window 指标；见 [状态与底栏](../requirements/status-footer.md) |
| `agent/status` `running → idle` | 关闭 A/B；特殊处理开放 B；flush idle 或发 D |
| `agent/status` `idle → running` | 只更新 status，不发气泡 |
| `session/event` `user/message` 异步 source | 创建 N；直接发送，不进 FIFO |
| `session/event` `agent/inbox/spliced` | 不直接显示；以 `user/message` 为准，避免重复 |
| `session/event` `job/settled` | log-only；不显示，不创建气泡 |

- 只处理当前活动会话和主 agent；子 agent 的 session 不进入这条流水线。
- `session/event` 和 `agent/status` 都是同步回调链；处理函数里不要 `await` 后再入队。
- 异步消息可以出现在核心 turn 文法之外，不能套用 `tool/result → idle` 的顺序假设。

## 2. 运行时对象

```text
A = {
  kind: 'assistant', turn, step,
  reasoningText, thinkingMs, text,
  toolSegments: ToolSegment[],
  deadline, timer, closed,
}

B = {
  kind: 'tool', callId, name, argsRaw, callTime,
  resultText, resultTime, isError, meta?,
  deadline, timer, closed,
}

C = { kind: 'result', callId, name?, argsRaw?, resultText, resultTime, isError, meta?, closed: false }

E = { kind: 'attempt', turn, step, reasoningText, text, closed: false }

N = { kind: 'async', source, text }

D = { kind: 'status', status: 'idle' }

OutputFifo = {
  items: string[],          // 已渲染、无 footer 的完整块
  flushTimer,               // interval > 0 的一次性定时器
  flushNext: boolean,       // 用户消息后的 one-shot
}

```

- `openBlocks` 只包含 A/B，按创建顺序排列。
- C/E 创建后立即关闭；N/D 直接发送，不进入 `openBlocks`。
- A/B/C/E 都进入 `OutputFifo`；N 和实时命令绕过 FIFO。
- footer 只在 flush 时生成；FIFO 元素不带 footer。

## 3. callId 登记

```text
CallRecord = { callId, name, argsRaw, turn, step, block: A | B | null }
```

- `assistant/message` 到达时，从 content 的 tool-call block 预登记 `callId → name/args`。
- `tool/call` 到达时按 callId 找记录；没有就创建；吸收进 A 或创建 B 时，把
  `rec.block` 指向这个具体块（不能只记 `'A'`/`'B'`）。
- `tool/result` 用 `data.message.source.callId ?? data.message.toolCallId` 查记录，
  再用 `rec.block` 找到具体块；不能拿“当前打开的 A/B”代替，因为多个 B 可以同时开放。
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
- 在 interval 0 下 E 立即 flush；在 >0 下 E 进入 FIFO，可能被聚合。
- E 的块生命周期不变；聚合 footer 仍可能由 idle 触发，但 E 本身不单独承担 idle 折叠。

## 5. OutputFifo 与 flush

```text
pushComplete(text):
    if text empty: return
    fifo.items.push(text)
    if fifo.flushNext:
        fifo.flushNext = false
        flush(status)
    else if outputIntervalSec == 0:
        flush(status)
    else:
        ensureFlushTimer()

flush(flushStatus):
    cancelFlushTimer()
    if fifo.items.empty: return false
    text = fifo.items.splice(0).join('\n\n')
    sendText(text + footer(flushStatus, metrics.latest()))
    return true

ensureFlushTimer():
    if outputIntervalSec <= 0 or fifo.flushTimer or fifo.items.empty: return
    fifo.flushTimer = setTimeout(() => {
        fifo.flushTimer = undefined
        flush('running')
    }, outputIntervalSec * 1000)
```

- `status` 是当前 agent 状态；普通完整块关闭时为 running。
- `flushNext` 只由用户非命令消息设置；下一个完整块立即 flush，然后清除。
- `outputIntervalSec = 0` 没有 interval 定时器；`pushComplete` 立即 flush。
- `>0` 时用一次性定时器；flush 后如果又入队新块，再重新启动。
- FIFO 合并按顺序用空行连接；一次 flush 只生成一个 footer。
- footer 状态由 flush 参数决定；N/D 不走这个函数。

关闭和 drain：

```text
close(block):
    if block.closed: return null
    block.closed = true
    cancel(block.timer)
    remove from openBlocks
    return render(block) or null（空块）

drainOpenBlocks():
    for block in openBlocks (creation order):
        text = close(block)
        if text: fifo.items.push(text)
```

- `drainOpenBlocks` 只入 FIFO，不触发自动 flush；由调用方决定 `flush('running'|'idle')`，或在 0 模式下立即 flush。
- 正常块关闭（A/B 的 timer/result、C/E）走 `pushComplete`，按 interval/flushNext 自动 flush。

### 5.1 用户消息

```text
on non-command user input:
    flush(status)
    fifo.flushNext = true
```

- 立即 flush 当前 FIFO（footer 取当时 status）。
- 下一个完整块通过 `flushNext` 立即 flush，之后恢复 interval。
- 不永久修改 `outputIntervalSec`。
- 不关闭 A/B；它们稍后关闭时再走 `pushComplete`。

### 5.2 `turn/start`

```text
on turn/start:
    warnIfOpenB()
    drainOpenBlocks()          // 关闭 A/B 入 FIFO，不自动 flush
    const flushed = flush('running')   // flush 上一 turn
    if flushed: fifo.flushNext = false
    clearCallRegistry()
```

- 让上一 turn 的输出在下一 turn 开始前发出。
- 如果 `flushNext` 被这次 flush 消耗，要清掉；FIFO 为空时保留给新 turn 的第一个块。
- `turn/end` 不 flush；最后一个 turn 留给 idle 折 footer。

### 5.3 `step/start`

```text
on step/start:
    warnIfOpenB()
    drainOpenBlocks()          // 只入 FIFO，不自动 flush
    if fifo.flushNext and !fifo.items.empty:
        fifo.flushNext = false
        flush('running')       // 用户消息 one-shot 命中了边界块
    else if outputIntervalSec == 0 and !fifo.items.empty:
        flush('running')       // 0 模式不允许跨 step 聚合
    else if !fifo.items.empty:
        ensureFlushTimer()     // >0：drain 不经过 pushComplete，必须补启动定时器
```

- `>0` 且没有 `flushNext` 时允许一个 turn 内跨 step 聚合；drain 入队后要确保
  interval timer 已启动，否则 FIFO 可能一直等到下一次 `pushComplete`/`turn/start`/idle。
- `=0` 时边界块也必须立即 flush，不能等到下一个 step。
- A/B 的 timer 取消，块按创建顺序进入 FIFO。

### 5.4 `turn/end`

- 不关闭 A，不 flush，不发气泡。
- 如果后面是 `turn/start`，由它 drain + flush。
- 如果后面是 idle，由 idle 折 footer。
- `turn/end` 错误文本走实时输出，不进入 A 的窗口。

### 5.5 idle

```text
on running -> idle:
    status = 'idle'
    cancelOutputTimers()       // A/B 的 0.5s，不动审批/问卷
    hadB = openBlocks.some(b => b.kind == 'tool')
    if hadB: logger.warn('tool block still open at idle', ...)
    drainOpenBlocks()          // 关闭 A/B 入 FIFO，不自动 flush
    cancelFlushTimer()
    fifo.flushNext = false

    if hadB:
        flush('running')       // B 异常：不能拿 idle footer
        sendText(D)
    else:
        if !flush('idle'):
            sendText(D)

    clearCallRegistry()
```

- 正常 idle 时没有开放 B；`hadB` 是异常防御。
- 如果只有 A 开放：A 入 FIFO，flush idle；FIFO 非空，不发 D。
- 如果 FIFO 已有完整块：flush idle，不发 D。
- 如果关闭后 FIFO 为空：发 D。
- 如果 A+B 都开放（异常）：全部 running 入 FIFO，flush running，再发 D。
- D 只保证是本轮 turn 输出最后；异步 N 可以出现在 D 之后。
- 每个 run 恰好一个 idle 提示：`flush('idle')` 成功或 D。

### 5.6 `/output-interval` 切换

```text
setOutputInterval(sec):
    outputIntervalSec = sec
    cancelFlushTimer()
    if sec <= 0:
        fifo.flushNext = false
        flush(status)          // 切到 0 时立即清空当前 FIFO
    else if !fifo.items.empty:
        ensureFlushTimer()
```

- `/output-interval 0`：立即 flush 当前 FIFO，不再启动 interval timer。
- `/output-interval >0`：如果 FIFO 非空，按新间隔重新启动一次性 timer。
- 该命令本身走实时输出，不进入 FIFO。
- **例外**：`/output-interval 0` 会清掉 `flushNext`。这是切换输出模式的状态命令，
  不是普通实时命令；普通实时命令仍不消耗 `flushNext`。

## 6. 异步消息 N

### 6.1 来源与过滤

- 监听 `session/event` `user/message`，按 `source.kind` 过滤：
  - 显示：`tool-jobs`、`agent-message`、`team-message`、`webhook`、`schedule`；
    `subagent-settled` 仅在 `/show-subagent-result` 为 on（默认 on）时显示
  - 忽略：`user`、`user-approval`、`agent-instructions`、`runtime-context`、`time-context`、`skill-catalog`、`model-selection`、`plan-mode` 等
- `job/settled` 是 log-only，不显示；后台任务完成用 `tool-jobs` 通知。
- 不处理 `agent/inbox/spliced.inserted` 的展示；以 `user/message` 为准，避免同一条消息发两次。
- `spliced` 可用于诊断/去重，不参与 A/B/C/E/D。

### 6.2 输出

```text
on async user/message:
    if source not in whitelist: return
    text = renderAsyncNotice(message)
    if text empty: return
    sendText(text)              // 不带 footer，不进 FIFO
```

- N 立即调用 `sendText`；不经过 `pushComplete`/`flush`。
- N 不改变 `flushNext`、不改 FIFO、不取消 output timer。
- N 可以插到待聚合正文前面，也可以在 D 之后。
- N 不带 footer，因为它的 ctx/status/tps/ttft 没有对应的模型 step。
- 子 agent/agent 的 closing message 最多 20 行，超出追加 `…`；不做摘要。
- 不显示 `job/settled`；若 profile 未挂 `dsh-tool-jobs`，就没有面向模型的 job 完成通知，不要伪造。

## 7. 实时命令与错误

- `/status`、审批/问卷提示、错误文本等实时输出不进入 FIFO。
- 插话成功提示、`/esc` 确认、压缩摘要等状态提示也走实时旁路：不进入 FIFO、不带 footer。
- 实时命令/审批/问卷/错误直接 `sendText(text + footer(status, metrics.latest()))`；
  插话成功、`/esc` 确认等状态提示 `sendText(text)`，不加 footer。
- 实时输出不 flush FIFO，不消耗 `flushNext`；可能插到待聚合正文前面。
- 状态变更 D 也不进 FIFO，但在 idle 的 flush 之后发送。

## 8. 发送

```text
sendText(text):
    if closed: return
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
    if closed: return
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

## 9. 竞态与顺序

- **idle vs 0.5s timer**：idle 先到则取消 timer 并 drain；timer 先到则块已入 FIFO。两种都只产生一个 idle 提示。
- **interval timer vs idle**：idle 先到则取消 timer 并 flush idle；timer 先到则 flush running，之后 idle 发 D。
- **turn/start vs idle**：`turn/start` 先到说明还有下一 turn，flush running；idle 随后处理当前 FIFO。
- **不要 `await` 后再发送**：所有 close/render/push/flush 在同一同步回调里完成。
- **B 异常开放**：idle 时 running flush + D + warning；不能拿 idle footer。
- **D 最后**：只在本轮 A/B/C/E 之后；N 和后续实时输出可以在 D 之后。
- **异步 N**：只告警/过滤，不影响 A/B/C/D/E 的判定；不保证与 turn 输出的稳定先后。
- **孤立 result**：只告警，不发气泡。

## 10. 不变量

1. 完整块进入 FIFO 时不带 footer；footer 只在 flush 时生成一次。
2. interval 0 每个完整块立即 flush；>0 每个定时窗口合并一次。
3. 每个 run 恰好一个 idle 提示：聚合 footer = idle 或 D，二选一。
4. 正常 idle 时没有开放 B；异常 B 以 running 刷出，再发 D。
5. D 是本轮 turn 输出最后；异步 N 可以之后出现。
6. N 不进 FIFO、不带 footer、不影响 `flushNext`/idle 折叠。
7. 实时命令不进 FIFO、带自己的 footer、可能插队。
8. footer status 由 flush 参数决定，不在发送时重读。
9. 所有输出直接调用 `send`；`send` 调用顺序 = 气泡顺序，物理顺序由 backend 队列保证。
10. 查不到 callId 的 result 不产生气泡。

## 11. 相关文档

- [完整块与输出顺序](../requirements/output-flow.md)：对外行为。
- [状态与底栏](../requirements/status-footer.md)：footer 与指标。
- [工具与渲染](../requirements/tools-and-rendering.md)：工具文本格式。
- [需求定义记录](../requirements/definitions.md)：本轮定义、明确不做、审核重点。
- [事件序列](../research/dsh-agent-event-sequence.md)：核心事件文法。
- [异步消息](../research/dsh-async-events.md)：job/subagent/inbox 事实。
- [dsh-tui 输入/会话](../research/dsh-tui-input-sessions.md)：steer、Esc、`/new`、`/resume` 的证据。
