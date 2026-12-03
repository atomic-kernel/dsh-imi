# 指标与状态

## 底栏

格式：

```text
ctx xxk/xxk(xx%) · running/idle · xx tps · ttft xxs
```

- 普通正文/工具/命令气泡带底栏；`[状态变更]` 气泡不带。
- 合并 FIFO 气泡只在末尾放一个底栏。
- footer 在发送时、持串行锁读取当前 `status` 和 `metrics`。
- 状态变更气泡本身可作为上一条正文的最终底栏。

## tps

dsh-tui 口径（turn 级）：

```text
tps = Σ outputTokens / Σ(decodeMs / 1000)
decodeMs = assistant/message.event.time - firstTokenTime
```

- 只算 output；reasoning 已包含在 output；不算 input/cache。
- 不是滚动平均。
- 每个 step 可单独计算；turn 结束累加。
- 只用 `assistant/message` + `data.stream` 时，结算后才能算最终值；没有流式实时 tps。
- `firstTokenTime`：`data.stream` 展开后首个 token 型 record 的时间（非空 text/reasoning/带 name 的 tool-call）。

## ttft

dsh-tui 的 `/trace` 口径是 step 级：

```text
ttft = firstStreamRecordTime - step/start.time
```

- dsh-tui 用首条 record（通常 `block-start`）；DSH 官方 sessionStats 用首个非空 delta。
- 对 dsh-imi，建议用 `step/start` 作 t0，用首个 token 型 record 作 t1。
- 只在 step 结算后能精确计算；失败 attempt 需要 `assistant/attempt.stream`。

## ctx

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

## 状态事件

- 只关注主 agent：`agent.session.header.origin !== 'subagent'`。
- 单 agent 的 `agent/status` 严格交替；保留 `if (status === last) return` 兜底。
- `agent/created` 重钉主 agent；会话切换/clear/compact 按实际实例更新。
- 状态变更发送：

```text
[状态变更] running
[状态变更] idle
```

- 实时、不进 output-interval FIFO，但仍走串行发送链。

## 事件顺序

正常 turn：

```text
assistant/message -> tool/call -> tool/result -> step/end -> turn/end -> agent/status idle
```

- `turn/end` 恒早于 `agent/status idle`；最终正文发送时 status 可能还是 running。
- 允许：
  - 正文 running footer → `[状态变更] idle`
  - `[状态变更] idle` → 正文 idle footer
- 不允许：
  - `[状态变更] idle` → 正文 running footer
- 单一串行发送链 + 发送时构建 footer 即可保证不会出现第三种。
- 不需要 hold 最后一条输出，也不需要等 idle 才 flush。

## 每个气泡的指标

- `assistant/message` 气泡：使用该 step 的 ttft；tps 用 step 或 turn 当前值（实现前定稿）。
- 工具/命令/结果气泡：使用当前 ctx/status，以及最近 step/turn 的 tps/ttft。
- 合并 FIFO 气泡：一个 footer，使用发送时的 status/metrics。
- 状态变更气泡：无 footer。

## 数据来源

| 指标 | 来源 |
|---|---|
| tps | `assistant/message.data.usage.outputTokens` + stream 时间 |
| ttft | `step/start.event.time` + stream 首个 token record 时间 |
| ctx used | `sessionProjections.contextPressure` 或 usage |
| ctx window | `request/context.data.contextWindow` |
| status | `agent/status` + 主 agent 过滤 |

## 限制

- 只用 assistant/message 时，拿不到流式过程中的实时 tps/ttft；只在结算后计算。
- 失败/中止 attempt 需要 `assistant/attempt` 才能算 ttft/半截内容。
- 压缩后的真实占用依赖投影；只靠 usage 会虚高到下一次请求。
- 重试的等待会算进 ttft（从 step/start 到最终成功 attempt 的首 token）。

详见 [research/metrics](../research/dsh-metrics-status.md) 和 [research/evidence](../research/evidence-index.md)。
