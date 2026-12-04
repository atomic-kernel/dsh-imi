# 状态与底栏

> 本文同时包含对外行为和内部实现约束，不再拆成 requirements/design 两份。
> 完整块/FIFO 见 [output-flow](output-flow.md)。

## 1. 底栏格式

普通正文/工具/命令气泡带底栏：

```text
ctx xxk/xxk(xx%) · running/idle · xx tps · ttft xxs
```

- 合并 FIFO 气泡只在末尾放一个底栏。
- `[状态变更] running/idle` 气泡不带底栏。
- 底栏在发送时、持串行锁读取当前 status 和 metrics。
- `[状态变更] idle` 本身可以作为上一条正文的最终底栏。

## 2. 状态语义

- 只关注主 agent：`agent.session.header.origin !== 'subagent'`。
- 单 agent 的 `agent/status` 严格交替；保留 `if (status === last) return` 兜底。
- `agent/created` 重新钉主 agent 实例；clear/compact 等按实际实例更新。
- 每次真实状态变化发送：

```text
[状态变更] running
[状态变更] idle
```

- 状态变更实时、不进 output-interval FIFO，但仍走串行发送链。

## 3. 状态与正文的顺序

允许：

```text
正文 footer: running
[状态变更] idle
```

或：

```text
[状态变更] idle
正文 footer: idle
```

不允许：

```text
[状态变更] idle
正文 footer: running
```

保证方式：所有正文和状态变更走同一个串行发送链；footer 在持锁发送前读取 status。这样只可能落在前两种顺序。

不需要 hold 最后一条输出，也不需要等 idle 才 flush。

## 4. 事件顺序

正常 turn：

```text
assistant/message -> tool/call -> tool/result -> step/end -> turn/end -> agent/status idle
```

- `turn/end` 恒早于 `agent/status idle`；最终正文发送时 status 可能还是 running。
- 这是“正文 running footer -> idle 状态气泡”的正常来源。
- `turn/end` 的 FIFO flush 可以立即执行；随后 idle 状态气泡作为最终底栏。

## 5. tps

```text
tps = Σ outputTokens / Σ(decodeMs / 1000)
decodeMs = assistant/message.event.time - firstTokenTime
```

- 只算 output；reasoning 已包含在 output；不算 input/cache。
- 不是滚动平均。
- 每个 step 可单独算；turn 结束累加。
- 只用 assistant/message + data.stream 时，结算后才能算最终值；没有流式实时 tps。
- `firstTokenTime`：`data.stream` 展开后首个 token 型 record 的时间。

## 6. ttft

dsh-tui 的 `/trace` 口径是 step 级：

```text
ttft = firstStreamRecordTime - step/start.time
```

- dsh-tui 用首条 record（通常 `block-start`）；DSH 官方 sessionStats 用首个非空 delta。
- dsh-imi 建议用 `step/start` 作 t0，首个 token 型 record 作 t1。
- 只在 step 结算后可精确计算；失败 attempt 需要 `assistant/attempt.stream`。

## 7. ctx

```text
ctx = used / contextWindow
used = contextPressure.projectedTokens ?? contextPressure.pressureTokens
       ?? (usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens)
contextWindow = request/context.contextWindow
percent = min(999, used / window * 100)
```

- 优先 `sessionProjections` 的 `contextPressure`；压缩后能立刻下降。
- 回退到最近一次请求的 usage；压缩后会虚高到下一次请求。
- 格式：非 compact `13k/64k (19.5%)`，与 `ctx xxk/xxk(xx%)` 一致。
- 分母来自最新路由的 contextWindow，不是 output 上限。

## 8. 每个气泡的指标

- `assistant/message` 气泡：使用该 step 的 ttft；tps 用 step 或 turn 当前值（实现前定稿）。
- 工具/命令/结果气泡：使用当前 ctx/status，以及最近 step/turn 的 tps/ttft。
- 合并 FIFO 气泡：一个 footer，使用发送时的 status/metrics。
- 状态变更气泡：无 footer。

## 9. 数据来源

| 指标 | 来源 |
|---|---|
| tps | `assistant/message.data.usage.outputTokens` + stream 时间 |
| ttft | `step/start.event.time` + stream 首个 token record 时间 |
| ctx used | `sessionProjections.contextPressure` 或 usage |
| ctx window | `request/context.data.contextWindow` |
| status | `agent/status` + 主 agent 过滤 |

## 10. 限制

- 只用 assistant/message 时，拿不到流式过程中的实时 tps/ttft；只在结算后计算。
- 失败/中止 attempt 需要 `assistant/attempt` 才能算 ttft/半截内容。
- 压缩后的真实占用依赖投影；只靠 usage 会虚高到下一次请求。
- 重试的等待会算进 ttft（从 step/start 到最终成功 attempt 的首 token）。

研究细节见 [research/metrics](../research/dsh-metrics-status.md) 和 [research/evidence](../research/evidence-index.md)。
